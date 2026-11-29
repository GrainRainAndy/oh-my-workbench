const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const {join,dirname,basename}=require('node:path');
const {pipeline}=require('node:stream/promises');
const semver=require('semver');
const {limits}=require('../../../sdk/plugin-format.cjs');
const {resolveDependencies}=require('../runtime/dependencies.cjs');
const {readPluginPackage,verifyInstalled}=require('./package.cjs');
const {parseAssetUrl,copyLimiter,downloadAsset}=require('./download.cjs');
const {createReleaseUpdates,githubReleaseLocation}=require('./releases.cjs');
const {syncTree,syncPath,makeDurableDirectory}=require('./durability.cjs');
const {prepareData,databaseVersion}=require('./plugin-data.cjs');

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const activePhases=new Set(['receiving','validating','awaitingConfirmation','committing']);
const idPattern=/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const updateOfferLifetime=5*60_000;
const sameSource=(a,b)=>a?.repo===b?.repo&&a?.prefix===b?.prefix;

function assertWorkspaces(workspaces,manifest){
  const types=new Map(manifest.views.map(view=>[view.type,view]));
  for(const workspace of workspaces()){
    for(const instance of Object.values(workspace.views)){
      if(instance.pluginId!==manifest.id)continue;
      const view=types.get(instance.viewType);
      if(!view||instance.configVersion!==(view.configVersion??1)||instance.stateVersion!==(view.stateVersion??1))
        throw Error('工作区「'+workspace.name+'」的视图「'+instance.viewType+'」与目标版本不兼容');
    }
  }
}

function openInstaller({profile,platform=process.platform+'/'+process.arch,bundled=()=>[],workspaces=()=>[],dataDirectory=id=>join(profile,'plugin-data',id),
  enabled=()=>true,backupCodes=()=>[],migrate=()=>{throw Error('当前无法运行数据库迁移');},changed=()=>{},checkpoint=()=>{},
  officialSources={},updates=createReleaseUpdates({platform}),transferAsset=downloadAsset}){
  const root=join(profile,'plugin-store');
  const staging=join(root,'staging'),packages=join(root,'packages'),dataRoot=join(root,'data');
  for(const path of [staging,packages,dataRoot])makeDurableDirectory(path);
  const db=new DatabaseSync(join(root,'registry.sqlite'));
  try{
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS installer_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO installer_meta VALUES (1,0);
      CREATE TABLE IF NOT EXISTS installed_plugins (id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plugin_packages (id TEXT NOT NULL, version TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS install_operations (id TEXT PRIMARY KEY, request_id TEXT UNIQUE, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS installer_restore (singleton INTEGER PRIMARY KEY CHECK(singleton=1),record TEXT NOT NULL);`);
    syncPath(root);
  }catch(error){db.close();throw error;}
  const getRow=db.prepare('SELECT state FROM installed_plugins WHERE id=?');
  const putRow=db.prepare('INSERT INTO installed_plugins VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state');
  const getPackage=db.prepare('SELECT record FROM plugin_packages WHERE id=? AND version=?');
  const getOperation=db.prepare('SELECT record FROM install_operations WHERE id=?');
  const putOperation=db.prepare('UPDATE install_operations SET record=? WHERE id=?');
  const parse=row=>row?JSON.parse(row.record):null;
  const rows=()=>db.prepare('SELECT state FROM installed_plugins ORDER BY id').all().map(row=>JSON.parse(row.state));
  const revision=()=>db.prepare('SELECT revision FROM installer_meta WHERE singleton=1').get().revision;
  const operation=id=>typeof id==='string'&&uuid.test(id)?parse(getOperation.get(id)):null;
  const rowFor=id=>{const stored=getRow.get(id);return stored?JSON.parse(stored.state):{id,active:null,pending:null,previous:null,data:null};};
  const packageDirectory=record=>join(packages,record.id,record.version,record.digest);
  const active=new Map(),running=new Map(),staged=new Map(),progress=new Map();
  const checkingUpdates=new Map(),updateOffers=new Map();
  const updateLifetime=new AbortController();
  let closed=false;
  function transaction(write){
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=write();
      db.prepare('UPDATE installer_meta SET revision=revision+1 WHERE singleton=1').run();
      db.exec('COMMIT');
      return result;
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  function saveRow(row){putRow.run(row.id,JSON.stringify(row));}
  function saveOperation(op,fields){
    const updated={...op,...fields};
    putOperation.run(JSON.stringify(updated),op.id);
    return updated;
  }
  function report(){if(!closed)changed();}
  function removeStage(id){fs.rmSync(join(staging,id),{force:true,recursive:true});}
  function recordFor(ref){
    if(!ref)return null;
    const record=parse(getPackage.get(ref.id,ref.version));
    return record?.digest===ref.digest?record:null;
  }
  function refFor(pack){
    return {id:pack.manifest.id,version:pack.manifest.version,digest:pack.digest};
  }
  function officialSource(id){
    return Object.hasOwn(officialSources,id)?officialSources[id]:null;
  }
  function currentVersion(id,row=rowFor(id)){
    if(row.active)return {version:row.active.version,digest:row.active.digest,source:recordFor(row.active)?.updateSource??null};
    const bundledPlugin=bundled().find(plugin=>plugin.id===id);
    if(bundledPlugin?.independentPackage&&semver.valid(bundledPlugin.version))
      return {version:bundledPlugin.version,digest:null,source:officialSource(id)};
    return null;
  }
  function sameVersion(a,b){
    return !!a&&!!b&&a.version===b.version&&a.digest===b.digest&&sameSource(a.source,b.source);
  }
  function sourceChange(op,row){
    const current=currentVersion(op.plugin.id,row);
    const previousUpdateSource=current?.source??null;
    return {previousUpdateSource,updateSourceChanged:!!current&&!sameSource(previousUpdateSource,op.updateSource)};
  }
  function checkOperationPack(op,pack){
    if(op.updateBase&&!sameVersion(op.updateBase,currentVersion(pack.manifest.id)))
      throw Error('插件版本或更新源已变化，请重新检查');
    return checkPack(pack,op.kind==='rollback');
  }
  function workspaceCount(id){
    return workspaces().reduce((sum,workspace)=>sum+Object.values(workspace.views).filter(view=>view.pluginId===id).length,0);
  }
  function target(overrides=new Map()){
    const manifests=new Map(bundled().map(plugin=>[plugin.id,plugin]));
    for(const row of rows()){
      const ref=row.pending?.kind==='remove'?null:row.pending?.ref??row.active;
      const record=recordFor(ref);
      if(record)manifests.set(row.id,{...record.manifest,enabled:enabled(row.id)});
    }
    for(const [id,manifest] of overrides){
      if(manifest)manifests.set(id,{...manifest,enabled:enabled(id)});
      else manifests.delete(id);
    }
    return resolveDependencies([...manifests.values()]);
  }
  function checkIdentity(manifest){
    const baseline=bundled().find(item=>item.id===manifest.id);
    if((baseline||manifest.id.startsWith('workbench.'))&&baseline?.independentPackage!==true)
      throw Error('此插件标识保留给随包插件');
    if(manifest.requestedCapabilities?.includes('launcher.desktop')&&baseline?.desktopLauncher!==1)
      throw Error('此插件不能使用桌面快捷入口能力');
    if(baseline?.backupDatabase&&manifest.backupDatabase!==baseline.backupDatabase)
      throw Error('独立版本须沿用随包插件的数据库文件');
    return baseline;
  }
  function checkFallback(row){
    const baseline=bundled().find(item=>item.id===row.id);
    if(!baseline)return null;
    assertWorkspaces(workspaces,baseline);
    if(baseline.backupDatabase){
      const version=databaseVersion(currentData(row),baseline.backupDatabase);
      if(version!==null&&version>baseline.databaseVersion)throw Error('数据版本高于随包版本，请先恢复兼容备份');
    }
    return baseline;
  }
  function checkPack(pack,rollback=false){
    const {manifest,digest}=pack;
    checkIdentity(manifest);
    assertWorkspaces(workspaces,manifest);
    const row=rowFor(manifest.id);
    const existing=parse(getPackage.get(manifest.id,manifest.version));
    if(existing&&existing.digest!==digest)throw Error('同一版本的包摘要不同，请发布新版本');
    if(row.pending?.kind==='install'&&row.pending.ref.digest===digest)return {row,already:true};
    if(row.pending)throw Error('请先取消当前待重启操作');
    const repairing=row.active?.digest===digest;
    if(repairing&&active.has(manifest.id))return {row,already:true};
    if(row.active&&!repairing&&!rollback&&!semver.gt(manifest.version,row.active.version))throw Error('请选择更高版本或使用回退操作');
    if(rollback&&manifest.backupDatabase){
      const version=databaseVersion(currentData(row),manifest.backupDatabase);
      if(version!==null&&version!==manifest.databaseVersion)throw Error('当前数据库与回退版本不兼容，请先恢复兼容的历史数据');
    }
    const graph=target(new Map([[manifest.id,manifest]]));
    const own=graph.resolutions.get(manifest.id);
    const baseline=target().resolutions;
    for(const [id,result] of graph.resolutions){
      if(['cycle','conflict'].includes(result?.code)&&(id===manifest.id||baseline.get(id)?.reason!==result.reason))throw Error(result.reason);
    }
    return {row,blocker:own?.reason??null};
  }
  function currentData(row){return row.data?join(dataRoot,row.id,row.data):dataDirectory(row.id);}
  function inspect(id){
    const op=operation(id);
    if(!op)throw Error('安装操作不存在');
    const info={...op,...progress.get(id)};
    delete info.requestId;
    delete info.updateBase;
    delete info.updateToken;
    if(op.phase==='pendingRestart'&&op.kind!=='remove'){
      const row=rowFor(op.plugin.id);
      if(row.pending?.operationId!==op.id){
        const related=op.duplicateOf??(row.pending?.ref?.digest===op.digest?row.pending.operationId:null);
        const original=related?operation(related):null;
        info.duplicate=true;
        info.phase=original?.phase??(row.active?.digest===op.digest?'active':'unknown');
        if(original?.reason)info.reason=original.reason;
      }
    }
    if(op.phase==='awaitingConfirmation'){
      info.revision=revision();
      try{
        const pack=staged.get(id);
        if(!pack)throw Error('暂存包不可用，请重新选择安装包');
        const plan=checkOperationPack(op,pack);
        const previous=recordFor(plan.row.active??plan.row.retained)?.manifest;
        const baseline=bundled().find(plugin=>plugin.id===pack.manifest.id);
        info.previousVersion=currentVersion(pack.manifest.id,plan.row)?.version??null;
        info.previousDatabaseVersion=previous?.databaseVersion??baseline?.databaseVersion??null;
        info.addedCapabilities=(pack.manifest.requestedCapabilities??[]).filter(cap=>!previous?.requestedCapabilities?.includes(cap));
        info.blocker=plan.blocker;
        Object.assign(info,sourceChange(op,plan.row));
      }catch(error){info.blocker=error.message;info.cannotConfirm=true;}
    }
    return info;
  }
  function list(){
    const graph=target();
    const installed=rows().filter(row=>row.active||row.pending||row.retained).map(row=>{
      const record=recordFor(row.active??row.pending?.ref??row.retained);
      const pending=recordFor(row.pending?.ref);
      return {id:row.id,name:record?.manifest.name??row.id,activeVersion:row.active?.version??null,
        previousVersion:row.previous?.version??null,pendingVersion:row.pending?.ref?.version??null,
        pendingKind:row.pending?.kind??null,operationId:row.pending?.operationId??null,
        pendingName:pending?.manifest.name??null,source:record?.source,verified:active.has(row.id),
        issue:row.issue??(row.startupFailed?'后台启动失败，请停用后重新启用':null),blocker:row.pending?.kind==='install'?graph.resolutions.get(row.id)?.reason??null:null};
    });
    const recent=db.prepare('SELECT record FROM install_operations ORDER BY rowid DESC LIMIT 30').all().map(parse);
    const pendingIds=installed.flatMap(record=>record.operationId?[record.operationId]:[]);
    const operationIds=new Set([...running.keys(),...staged.keys(),...pendingIds,...recent.map(op=>op.id)]);
    const operations=[...operationIds].map(inspect);
    const updateSources=[];
    for(const id of new Set([...Object.keys(officialSources),...installed.map(item=>item.id)])){
      const source=currentVersion(id)?.source;
      if(source)updateSources.push({id,source});
    }
    return {revision:revision(),installed,operations,updateSources};
  }
  function receive({source,kind='install',requestId=null,transfer,ref,location,updateBase,expectedPluginId,updateToken}){
    if(requestId!==null){
      const previous=parse(db.prepare('SELECT record FROM install_operations WHERE request_id=?').get(requestId));
      if(previous){
        if(previous.expectedPluginId!==expectedPluginId||previous.updateToken!==updateToken)throw Error('下载请求已用于其他操作');
        return {id:previous.id};
      }
    }
    if(running.size>=4||staged.size>=8)throw Error('已有多个安装操作，请先完成或取消');
    const id=randomUUID();
    const op={id,source,kind,phase:'receiving',createdAt:Date.now(),...(updateBase?{onlineUpdate:true,updateBase,expectedPluginId,updateToken}:{})};
    db.prepare('INSERT INTO install_operations VALUES(?,?,?)').run(id,requestId,JSON.stringify(op));
    const controller=new AbortController();
    const task=processPackage(op,controller.signal,transfer,ref,location).finally(()=>{
      running.delete(id);
      progress.delete(id);
      report();
    });
    running.set(id,{controller,task});
    report();
    return {id};
  }
  function matchesPublication(pack,publication){
    return publication?.id===pack.manifest.id&&publication.version===pack.manifest.version&&publication.digest===pack.digest;
  }
  async function inspectUpdateSource(pack,op,ref,location,publication,signal){
    if(ref)return recordFor(ref)?.updateSource??null;
    if(publication){
      if(!matchesPublication(pack,publication))throw Error('插件包的标识、版本或摘要与发布记录不符');
      return location.source;
    }
    const {id,version}=pack.manifest;
    const binding=location?.source??(op.source.type==='local'?(currentVersion(id)?.source??officialSource(id)):null);
    if(!binding||location&&location.version!==version)return null;
    try{
      const record=await updates.release(binding,version,AbortSignal.any([signal,AbortSignal.timeout(4000)]));
      return matchesPublication(pack,record)?binding:null;
    }catch{
      signal.throwIfAborted();
      return null;
    }
  }
  async function processPackage(op,signal,transfer,ref,location){
    const directory=join(staging,op.id);
    let pack;
    try{
      makeDurableDirectory(directory);
      const archive=join(directory,'archive.omwplugin');
      let publication;
      if(!ref){
        publication=await transfer(archive,{signal,progress(bytes,total){
          progress.set(op.id,{bytes,total:total??null});report();
        }});
      }
      signal.throwIfAborted();
      if(closed)return;
      saveOperation(op,{phase:'validating'});
      report();
      pack=ref
        ? await verifyStored(ref,signal)
        : await readPluginPackage(archive,{platform,signal,extractTo:join(directory,'files')});
      signal.throwIfAborted();
      if(closed)return;
      const updateSource=await inspectUpdateSource(pack,op,ref,location,publication,signal);
      signal.throwIfAborted();
      if(closed)return;
      const {row,already}=checkOperationPack(op,pack);
      const info={plugin:pack.manifest,digest:pack.digest,updateSource,
        ...(publication?.releaseNotes?{releaseNotes:publication.releaseNotes}:{})};
      if(already){
        const binding=row.pending&&Object.hasOwn(row.pending,'updateSource')?row.pending.updateSource:
          recordFor(row.pending?.ref??row.active)?.updateSource??null;
        saveOperation(op,{...info,updateSource:binding,phase:row.pending?'pendingRestart':'active',duplicateOf:row.pending?.operationId});
        removeStage(op.id);
      }else{
        staged.set(op.id,pack);
        saveOperation(op,{...info,phase:'awaitingConfirmation'});
      }
    }catch(error){
      removeStage(op.id);
      if(closed)return;
      saveOperation(op,{phase:signal.aborted?'cancelled':'failed',reason:signal.aborted?null:safeError(error)});
    }
  }
  function safeError(error){
    if(error.code==='ENOSPC'||error.errcode===13)return '磁盘空间不足，请释放空间后重试';
    if(error.code||error.name==='TimeoutError')return '操作未完成，请检查文件、连接及可用空间后重试';
    return typeof error.message==='string'?error.message.slice(0,500):'操作未完成';
  }
  async function receiveLocal(path,{wait=true}={}){
    const receipt=receive({source:{type:'local'},transfer:async(target,{signal,progress})=>{
      const file=await fsp.open(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try{
        const stat=await file.stat();
        if(!stat.isFile()||stat.size>limits.archive)throw Error('请选择 100 MiB 以内的插件文件');
        await pipeline(file.createReadStream({autoClose:false}),copyLimiter(progress,stat.size),
          fs.createWriteStream(target,{flags:'wx',mode:0o600}),{signal});
      }finally{await file.close();}
    }});
    if(!wait)return receipt;
    await running.get(receipt.id)?.task;
    return inspect(receipt.id);
  }
  function prepareDownload(url,requestId){
    if(typeof requestId!=='string'||!uuid.test(requestId))throw Error('下载请求标识无效');
    const location=githubReleaseLocation(url);
    const parsed=parseAssetUrl(url,!location||location.asset);
    return receive({source:{type:'https',host:parsed.hostname},requestId,location,
      async transfer(destination,options){
        if(!location||location.asset){
          await transferAsset(parsed.href,destination,location?{...options,githubRelease:true}:options);
          return;
        }
        const record=await updates.release(location.source,location.version,options.signal);
        if(!record)throw Error('该 GitHub Release 缺少有效的插件发布记录或安装包');
        await transferAsset(record.url,destination,{...options,githubRelease:true});
        return record;
      }});
  }
  function checkUpdate(id){
    requireId(id);
    const current=currentVersion(id);
    if(!current?.source)throw Error('此插件未关联更新源');
    if(checkingUpdates.has(id))return checkingUpdates.get(id);
    if(checkingUpdates.size>=4)throw Error('正在检查多个插件，请稍后重试');
    updateOffers.delete(id);
    const check=(async()=>{
      const candidate=await updates.latest(current.source,id,current.version,updateLifetime.signal);
      updateLifetime.signal.throwIfAborted();
      if(!sameVersion(current,currentVersion(id)))throw Error('插件版本或更新源已变化，请重新检查');
      if(!candidate)return {currentVersion:current.version,update:null};
      if(candidate.id!==id||!semver.gt(candidate.version,current.version))throw Error('插件发布记录无效');
      const token=randomUUID();
      updateOffers.set(id,{candidate,current,token,expires:Date.now()+updateOfferLifetime});
      return {currentVersion:current.version,update:{token,version:candidate.version,releaseNotes:candidate.releaseNotes??''}};
    })().finally(()=>checkingUpdates.delete(id));
    checkingUpdates.set(id,check);
    return check;
  }
  function prepareUpdate(id,token,requestId){
    requireId(id);
    if(typeof requestId!=='string'||!uuid.test(requestId))throw Error('下载请求标识无效');
    const existing=parse(db.prepare('SELECT record FROM install_operations WHERE request_id=?').get(requestId));
    if(existing){
      if(existing.expectedPluginId!==id||existing.updateToken!==token)throw Error('下载请求已用于其他操作');
      return {id:existing.id};
    }
    const row=rowFor(id),offer=updateOffers.get(id);
    if(!offer||typeof token!=='string'||offer.token!==token||offer.expires<=Date.now()||!sameVersion(offer.current,currentVersion(id,row)))
      throw Error('更新计划不可用，请重新检查更新');
    if(row.pending)throw Error('请先处理该插件的待生效操作');
    const {candidate,current}=offer;
    const parsed=parseAssetUrl(candidate.url);
    return receive({source:{type:'https',host:parsed.hostname},location:{source:current.source},requestId,
      updateBase:current,expectedPluginId:id,updateToken:token,
      async transfer(destination,options){
        await transferAsset(parsed.href,destination,{...options,githubRelease:true});
        return candidate;
      }});
  }
  function inspectDownloadRequest(requestId){
    if(typeof requestId!=='string'||!uuid.test(requestId))throw Error('下载请求标识无效');
    const row=db.prepare('SELECT id FROM install_operations WHERE request_id=?').get(requestId);
    return row?inspect(row.id):null;
  }
  async function verifyStored(record,signal){
    const directory=packageDirectory(record);
    const files=join(directory,'files');
    const pack=await verifyInstalled(files,join(directory,'archive.omwplugin'),{platform,digest:record.digest,signal});
    if(pack.manifest.id!==record.id||pack.manifest.version!==record.version)
      throw Error('安装记录与插件包不符');
    return {...pack,directory:files};
  }
  async function confirm(id,expectedRevision,{confirmSourceChange=false}={}){
    const op=operation(id);
    if(op&&['pendingRestart','active'].includes(op.phase))return inspect(id);
    const pack=staged.get(id);
    if(!pack||op?.phase!=='awaitingConfirmation')throw Error('安装计划不可用');
    if(expectedRevision!==revision())throw Error('安装计划已更新，请检查后重新确认');
    const {row,already}=checkOperationPack(op,pack);
    if(already)throw Error('已有同一安装计划，请刷新');
    if(sourceChange(op,row).updateSourceChanged&&!confirmSourceChange)throw Error('更换更新源需要单独确认');
    const ref=refFor(pack);
    const remembered=recordFor(ref);
    const stage=join(staging,id);
    const destination=packageDirectory(ref);
    saveOperation(op,{phase:'committing'});
    report();
    try{
      // The archive is checked again after confirmation. Everything written by
      // this operation is private staging with no renderer path input.
      let reusable=false;
      if(fs.existsSync(destination)){
        try{await verifyStored(ref);reusable=true;}catch{/* A newly verified copy can repair this digest. */}
      }
      if(!reusable)await verifyInstalled(join(stage,'files'),join(stage,'archive.omwplugin'),{platform,digest:ref.digest});
      if(closed||expectedRevision!==revision())throw Error('安装计划已更新，请检查后重新确认');
      checkOperationPack(op,pack);
      if(!reusable){
        makeDurableDirectory(dirname(destination));
        syncTree(stage);
        if(fs.existsSync(destination)){
          const quarantine=join(root,'quarantine');
          makeDurableDirectory(quarantine);
          fs.renameSync(destination,join(quarantine,id));
          syncPath(quarantine);
        }
        fs.renameSync(stage,destination);
        syncPath(dirname(destination));syncPath(staging);
        checkpoint('package-renamed');
      }
      if(closed||expectedRevision!==revision())throw Error('安装计划已更新，请检查后重新确认');
      checkOperationPack(op,pack);
      transaction(()=>{
        if(!remembered)db.prepare('INSERT INTO plugin_packages VALUES(?,?,?)').run(ref.id,ref.version,
          JSON.stringify({...ref,manifest:pack.manifest,source:op.source,authorizedAt:Date.now()}));
        saveRow({...row,pending:{kind:'install',ref,operationId:id,rollback:op.kind==='rollback',updateSource:op.updateSource},issue:null});
        saveOperation(op,{phase:'pendingRestart'});
      });
      checkpoint('pending-committed');
      staged.delete(id);
      removeStage(id);
      report();
      return inspect(id);
    }catch(error){
      if(!closed&&operation(id)?.phase==='committing'){
        staged.delete(id);
        saveOperation(op,{phase:'failed',reason:safeError(error)});
        removeStage(id);
        report();
      }
      throw error;
    }
  }
  async function cancelOperation(id){
    const op=operation(id);
    if(!op)throw Error('安装操作不存在');
    const task=running.get(id);
    if(task){
      task.controller.abort();
      await task.task;
    }else if(op.phase==='awaitingConfirmation'){
      staged.delete(id);removeStage(id);saveOperation(op,{phase:'cancelled'});report();
    }
    return inspect(id);
  }
  function requireRevision(expected){
    if(!Number.isSafeInteger(expected)||expected!==revision())throw Error('插件列表已更新，请刷新后重试');
  }
  function requireId(id){if(typeof id!=='string'||id.length>120||!idPattern.test(id))throw Error('插件标识无效');}
  function removalPlan(id,expected){
    requireId(id);requireRevision(expected);
    const row=rowFor(id);
    if(!row.active||row.pending)throw Error('当前无法安排卸载，请先处理待生效操作');
    const before=target().resolutions;
    const fallback=checkFallback(row);
    const after=target(new Map([[id,fallback]])).resolutions;
    const affected=[...after].filter(([consumer,reason])=>consumer!==id&&reason&&!before.get(consumer)).map(([consumer])=>consumer);
    return {id,revision:expected,affected,fallback:Boolean(fallback),instances:workspaceCount(id),name:recordFor(row.active)?.manifest.name??id,version:row.active.version};
  }
  function remove(plan){
    const current=removalPlan(plan.id,plan.revision);
    if(current.instances!==plan.instances||current.affected.join()!==plan.affected.join())
      throw Error('卸载影响已变化，请检查后重新确认');
    const row=rowFor(plan.id),id=randomUUID();
    transaction(()=>{
      const op={id,kind:'remove',phase:'pendingRestart',plugin:{id:row.id,name:current.name,version:current.version},createdAt:Date.now()};
      db.prepare('INSERT INTO install_operations VALUES(?,NULL,?)').run(id,JSON.stringify(op));
      saveRow({...row,pending:{kind:'remove',operationId:id},issue:null});
    });
    report();
    return inspect(id);
  }
  function cancelPending(id,expected){
    requireId(id);requireRevision(expected);
    const row=rowFor(id);
    if(!row.pending)throw Error('没有待生效操作');
    transaction(()=>{
      saveRow({...row,pending:null,issue:null});
      const op=operation(row.pending.operationId);
      if(op)saveOperation(op,{phase:'cancelled'});
    });
    report();
    return list();
  }
  function prepareRollback(id,expected){
    requireId(id);requireRevision(expected);
    const row=rowFor(id);
    const ref=recordFor(row.previous);
    if(!ref||!row.active||row.pending)throw Error('没有可回退的版本');
    return receive({source:{type:'retained'},kind:'rollback',ref});
  }
  function markUnhealthy(id){
    if(!active.has(id))return;
    const row=rowFor(id);
    transaction(()=>saveRow({...row,startupFailed:true,issue:'后台启动失败，可在插件管理停用后重新启用'}));
    report();
  }
  function retryActivation(id){
    const row=rowFor(id);
    if(!row.startupFailed)return;
    transaction(()=>saveRow({...row,startupFailed:false,issue:null}));
    report();
  }
  function displayActive(){return [...active.values()].map(pack=>({...pack,startupIssue:rowFor(pack.manifest.id).startupFailed?'后台启动失败，请停用后重新启用':null}));}
  function stageRestore({id,pluginCode,owners}){
    if(!uuid.test(id)||!Array.isArray(owners))throw Error('恢复计划无效');
    if(pluginCode===undefined&&!owners.some(owner=>rowFor(owner).data))return;
    transaction(()=>db.prepare('INSERT INTO installer_restore VALUES(1,?)').run(JSON.stringify({id,pluginCode,owners})));
  }
  function finishRestore(directory){
    const restore=parse(db.prepare('SELECT record FROM installer_restore WHERE singleton=1').get());
    if(!restore)return false;
    const committed=basename(directory)===restore.id;
    transaction(()=>{
      if(committed){
        const refs=new Map(restore.pluginCode?.map(ref=>[ref.id,ref]));
        const owners=new Set(restore.owners);
        const targets=new Set([...rows().map(row=>row.id),...refs.keys()]);
        for(const id of targets){
          const row=rowFor(id);
          const ref=restore.pluginCode===undefined?row.active:refs.get(id)??null;
          if(restore.pluginCode!==undefined&&row.pending){
            const op=operation(row.pending.operationId);
            if(op)saveOperation(op,{phase:'cancelled',reason:'已恢复历史备份'});
          }
          saveRow({...row,active:ref,data:owners.has(id)?null:row.data,
            retained:ref??row.retained,previous:row.active?.digest===ref?.digest?row.previous:row.active,
            pending:restore.pluginCode===undefined?row.pending:null,startupFailed:row.active?.digest===ref?.digest&&row.startupFailed,issue:null});
        }
      }
      db.exec('DELETE FROM installer_restore WHERE singleton=1');
    });
    return committed;
  }
  async function loadActive(){
    active.clear();
    for(const row of rows()){
      if(row.active)try{
        const record=recordFor(row.active);
        if(!record)throw Error('安装记录缺少包');
        const pack=await verifyStored(record);
        checkIdentity(pack.manifest);
        assertWorkspaces(workspaces,pack.manifest);
        if(pack.manifest.backupDatabase){
          const version=databaseVersion(currentData(row),pack.manifest.backupDatabase);
          if(version!==null&&version!==pack.manifest.databaseVersion)throw Error('当前插件数据版本与代码不兼容');
        }
        active.set(row.id,pack);
      }catch(error){transaction(()=>saveRow({...rowFor(row.id),issue:safeError(error)}));}
    }
  }
  function collectPackages(){
    const refs=rows().flatMap(row=>[row.active,row.pending?.ref,row.previous].filter(Boolean));
    const retained=new Set([...refs,...backupCodes()].map(packageDirectory));
    for(const plugin of fs.readdirSync(packages,{withFileTypes:true})){
      if(!plugin.isDirectory()||!idPattern.test(plugin.name))continue;
      const directory=join(packages,plugin.name);
      for(const version of fs.readdirSync(directory,{withFileTypes:true})){
        if(!version.isDirectory()||!semver.valid(version.name))continue;
        for(const digest of fs.readdirSync(join(directory,version.name),{withFileTypes:true})){
          const path=join(directory,version.name,digest.name);
          if(digest.isDirectory()&&/^[a-f0-9]{64}$/.test(digest.name)&&!retained.has(path))
            fs.rmSync(path,{recursive:true,force:true});
        }
      }
    }
  }
  async function startup({safeMode=false,workspaceDirectory=profile}={}){
    finishRestore(workspaceDirectory);
    for(const op of db.prepare('SELECT record FROM install_operations').all().map(parse)){
      if(activePhases.has(op.phase))saveOperation(op,{phase:'failed',reason:'上次安装未确认完成，请重新选择安装包'});
    }
    for(const entry of fs.readdirSync(staging,{withFileTypes:true}))if(entry.isDirectory()&&uuid.test(entry.name))removeStage(entry.name);
    collectPackages();
    for(const row of rows()){
      if(row.pending?.applying){
        transaction(()=>{
          saveRow({...row,pending:{...row.pending,applying:false,failed:true},issue:'上次切换中断，已保留原代码及数据。请取消后重试。'});
          const op=operation(row.pending.operationId);
          if(op)saveOperation(op,{phase:'failed',reason:'切换中断，请取消后重试'});
        });
      }
    }
    await loadActive();
    if(safeMode)return;
    for(const row of rows().filter(row=>row.pending?.kind==='remove')){
      try{checkFallback(row);}
      catch(error){
        transaction(()=>saveRow({...row,issue:safeError(error)}));
        continue;
      }
      transaction(()=>{
        saveRow({...row,active:null,previous:null,retained:row.active,pending:null,issue:null,startupFailed:false});
        saveOperation(operation(row.pending.operationId),{phase:'removed'});
      });
      active.delete(row.id);
    }
    const planned=target();
    const pending=new Map(rows().filter(row=>row.pending?.kind==='install').map(row=>[row.id,row]));
    const incomplete=new Set(pending.keys());
    const order=new Set([...planned.order,...pending.keys()]);
    function incompleteProvider(id,visited=new Set()){
      if(visited.has(id))return null;
      visited.add(id);
      for(const provider of planned.providersByPlugin.get(id)??[]){
        if(incomplete.has(provider))return provider;
        const ancestor=incompleteProvider(provider,visited);
        if(ancestor)return ancestor;
      }
      return null;
    }
    for(const id of order){
      const row=pending.get(id);
      if(!row||row.pending.failed||planned.resolutions.get(id))continue;
      const blockedBy=incompleteProvider(id);
      if(blockedBy){
        transaction(()=>saveRow({...row,issue:'暂缓切换：'+blockedBy+' 的待安装版本尚未生效'}));
        continue;
      }
      const {ref,operationId,rollback}=row.pending;
      const op=operation(operationId);
      const record=recordFor(ref);
      try{
        const pack=await verifyStored(record);
        const baseline=checkIdentity(pack.manifest);
        const actual=new Map(bundled().map(plugin=>[plugin.id,plugin]));
        for(const installed of active.values()){
          const owner=installed.manifest.id;
          actual.set(owner,{...installed.manifest,enabled:enabled(owner)&&!rowFor(owner).startupFailed});
        }
        actual.set(id,{...pack.manifest,enabled:true});
        const problem=resolveDependencies([...actual.values()]).resolutions.get(id);
        if(problem){
          transaction(()=>saveRow({...row,issue:'暂缓切换：'+problem.reason}));
          continue;
        }
        assertWorkspaces(workspaces,pack.manifest);
        transaction(()=>{
          saveRow({...row,pending:{...row.pending,applying:true}});
          saveOperation(op,{phase:'applying'});
        });
        checkpoint('applying-committed');
        const generation=randomUUID();
        const migrationRoot=join(dataRoot,id,generation);
        const changed=prepareData({pack,previous:recordFor(row.active??row.retained)?.manifest??baseline,from:currentData(row),
          candidate:migrationRoot,snapshot:join(root,'migration-backups',id,generation),migrate,rollback});
        checkpoint('data-synced');
        transaction(()=>{
          if(Object.hasOwn(row.pending,'updateSource')&&!sameSource(record.updateSource,row.pending.updateSource)){
            db.prepare('UPDATE plugin_packages SET record=? WHERE id=? AND version=?').run(
              JSON.stringify({...record,updateSource:row.pending.updateSource}),ref.id,ref.version);
          }
          saveRow({...row,active:ref,pending:null,previous:row.active?.digest===ref.digest?row.previous:row.active??row.previous,retained:ref,
            data:changed?generation:row.data,issue:null,startupFailed:false});
          saveOperation(op,{phase:'active'});
        });
        checkpoint('active-committed');
        active.set(id,pack);
        incomplete.delete(id);
      }catch(error){
        const current=rowFor(id);
        if(current.active?.digest===ref.digest&&current.pending===null)throw error;
        const reason=safeError(error);
        transaction(()=>{
          saveRow({...row,pending:{...row.pending,applying:false,failed:true},issue:reason});
          if(op)saveOperation(op,{phase:'failed',reason});
        });
      }
    }
    collectPackages();
  }
  return {hasPending:()=>rows().some(row=>row.pending),touch(){transaction(()=>{});report();},receiveLocal,prepareDownload,checkUpdate,prepareUpdate,inspectDownloadRequest,inspect,confirm,cancelOperation,list,removalPlan,remove,cancelPending,prepareRollback,
    startup,stageRestore,finishRestore,loadActive,active:displayActive,markUnhealthy,retryActivation,
    dataDirectory:id=>currentData(rowFor(id)),
    dataDeclarations:()=>rows().flatMap(row=>{
      const manifest=recordFor(row.active??row.retained)?.manifest;
      return manifest?.backupDatabase?[{owner:row.id,name:manifest.backupDatabase}]:[];
    }),
    codeReferences:()=>rows().flatMap(row=>row.active?[row.active]:[]),
    close(){closed=true;updateLifetime.abort();for(const {controller} of running.values())controller.abort();db.close();}};
}
module.exports={openInstaller,assertWorkspaces};
