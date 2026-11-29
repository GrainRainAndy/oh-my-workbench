const {app,Notification,BrowserWindow,ipcMain,utilityProcess,Tray,Menu,nativeImage,dialog,shell,globalShortcut,powerMonitor,protocol,net,session}=require('electron');
const {join}=require('node:path');
const {mkdirSync,existsSync}=require('node:fs');
const {DatabaseSync}=require('node:sqlite');
const {spawnSync}=require('node:child_process');
const {writeExport,exportJobResult}=require('./export.cjs');
const {submitNotification}=require('../../packages/host-core/src/platform/notifications.cjs');
const {createReadScope,readSelectedFile}=require('../../packages/host-core/src/platform/selected-file.cjs');
const {openRepository}=require('../../packages/host-core/src/workspace/repository.cjs');
const {rendererUrl,registerWorkbenchScheme,handleWorkbenchProtocol}=require('./plugin-protocol.cjs');
registerWorkbenchScheme(protocol);
const {readLegacySettings}=require('./renderer-settings.cjs');
const {createWebSessions}=require('./web-session.cjs');
const {registerInstaller,installedDescriptors,officialSources}=require('./plugin-installer.cjs');
const {openInstaller}=require('../../packages/host-core/src/installer/registry.cjs');
function migrateDatabase(entry,directory){
  const result=spawnSync(process.execPath,[join(__dirname,'migration-worker.mjs'),entry,directory],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},timeout:15000,killSignal:'SIGKILL',stdio:'ignore'});
  if(result.error||result.status!==0)throw Error('升级失败，原数据及诊断副本已保留');
}
const {openPlugins}=require('../../packages/host-core/src/runtime/plugins.cjs');
const {createServices}=require('../../packages/host-core/src/runtime/services.cjs');
const {resolveDependencies}=require('../../packages/host-core/src/runtime/dependencies.cjs');
const {openJobs}=require('../../packages/host-core/src/jobs/registry.cjs');
const {discardInterruptedCopies,pluginDirectory,createSnapshot,verifySnapshot,activeDirectory,listSnapshots,prepareRestore}=require('../../packages/host-core/src/persistence/backup.cjs');
const {openPreferences}=require('./preferences.cjs');
let desktopPreferences;
let win, repository, plugins, services, jobs, tray, installer;
function expose(channel, handler){
  ipcMain.handle(channel,(event,input)=>{
    if(!win || event.sender!==win.webContents || event.senderFrame!==event.sender.mainFrame || event.senderFrame.url!==rendererUrl) throw Error('来源无效');
    return handler(input);
  });
}
function show(){
  services?.setWindowless(false);
  if(win){if(win.isMinimized())win.restore();win.show();win.focus();return;}
  win=new BrowserWindow({width:1200,height:790,minWidth:660,minHeight:460,titleBarStyle:'hiddenInset',backgroundColor:'#f0f1f4',webPreferences:{preload:join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',e=>e.preventDefault());
  const current=win;
  current.webContents.on('render-process-gone',async (_event,details)=>{
    if(details.reason==='clean-exit'||current.isDestroyed())return;
    const {response}=await dialog.showMessageBox(current,{
      type:'warning',message:'工作台窗口意外停止',
      detail:'重新打开后将恢复已保存的布局和视图配置。后台任务可在任务中心查看。',
      buttons:['恢复窗口','关闭窗口'],defaultId:0,cancelId:1
    });
    if(current.isDestroyed())return;
    if(response===0)current.reload();
    else current.close();
  });
  win.on('closed',()=>{win=null;services?.setWindowless(true);});
  win.loadURL(rendererUrl);
}
function startDesktop(pluginRoot=join(__dirname,'../../plugins')){
  const safeMode=process.argv.includes('--safe-mode');
  let relaunchArgs=null,restoringBackup=false,restoreNeedsRestart=false;
  let webSessions;
  function restartNormally(){
    relaunchArgs=process.argv.slice(1).filter(arg=>arg!=='--safe-mode');
    app.quit();
  }
  function requirePluginExecution(){
    if(safeMode)throw Error('安全模式已暂停插件执行');
    if(restoringBackup)throw Error('备份恢复正在切换数据，请稍候');
    if(restoreNeedsRestart)throw Error('请重启工作台以恢复一致的插件数据');
  }
  function refreshJobViews(){
    if(win&&!win.webContents.isDestroyed())win.webContents.send('jobs:changed');
  }
  if(!app.requestSingleInstanceLock()) app.quit();
  else {
    app.whenReady().then(async()=>{
      const {validateWorkspace,exportLayout,importLayout,layoutFileLimit}=await import('./dist-main/workspace.mjs');
      const profile=app.getPath('userData');
      const renderer=join(__dirname,'dist');
      const legacySettings=await readLegacySettings({BrowserWindow,profile,page:join(renderer,'index.html')});
      handleWorkbenchProtocol(session.defaultSession.protocol,{renderer,legacySettings,getPlugin:id=>{
        if(safeMode||restoringBackup||restoreNeedsRestart||!plugins?.list().some(plugin=>plugin.id===id&&plugin.available))return null;
        return installer?.active().find(pack=>pack.manifest.id===id);
      }});
      function openStores(directory){
        let workspaceStore,pluginStore,jobStore;
        try{
          workspaceStore=openRepository(join(directory,'workspaces.sqlite'),validateWorkspace);
          workspaceStore.list();
          pluginStore=openPlugins(pluginRoot,join(directory,'plugins.sqlite'));
          pluginStore.list();
          jobStore=openJobs(join(directory,'jobs.sqlite'),{
            execute:(owner,definition,input,signal,onProgress,file)=>services.call(owner,{...definition,input},signal,onProgress,file,definition.timeoutMs),
            changed:refreshJobViews
          });
          jobStore.list();
          return [workspaceStore,pluginStore,jobStore];
        }catch(error){workspaceStore?.close();pluginStore?.close();jobStore?.close();throw error;}
      }
      let installerError;
      function syncExternal(){plugins.replaceExternal(installedDescriptors(installer));}
      function disableInstaller(){
        installer?.close();
        installer=null;
        installerError='无法打开插件安装存储，已暂停独立插件。请检查本机存储后重新启动。';
      }
      try{
        installer=openInstaller({profile,officialSources,
          workspaces:()=>repository.list(),bundled:()=>plugins.bundled(),enabled:id=>plugins.isEnabled(id),
          backupCodes:()=>listSnapshots(profile).flatMap(item=>item.pluginCode??[]),
          dataDirectory:id=>pluginDirectory(profile,id),migrate:migrateDatabase,
          changed:()=>{if(win&&!win.webContents.isDestroyed())win.webContents.send('pluginInstaller.v1:changed');}});
      }catch{disableInstaller();}
      try{
        [repository,plugins,jobs]=openStores(activeDirectory(profile));
      }catch{
        let skipped=0;
        const latest=listSnapshots(profile).find(backup=>{
          try{
            if(verifySnapshot(join(profile,'backups',backup.id)).id===backup.id)return true;
          }catch{/* Try the next backup without changing the damaged files. */}
          skipped++;return false;
        });
        const buttons=['退出工作台','在访达中查看数据'];
        if(latest)buttons.push('从已校验备份恢复');
        const {response}=await dialog.showMessageBox({type:'warning',buttons,defaultId:0,cancelId:0,
          message:'无法打开本机工作区',
          detail:'当前数据将保留在原目录。'+(skipped?'已跳过 '+skipped+' 个未通过校验的备份。':'')+(latest?'可从 '+new Date(latest.createdAt).toLocaleString('zh-CN')+' 的备份恢复到独立目录。':'请检查数据目录或从外部备份恢复。')});
        if(response!==2||!latest){
          if(response===1)await shell.openPath(profile);
          app.quit();return;
        }
        let next,candidate;
        try{
          candidate=prepareRestore(profile,latest.id);
          next=openStores(candidate.directory);
          installer?.stageRestore(candidate);
          candidate.commit();
          [repository,plugins,jobs]=next;
        }catch{
          for(const store of next??[])store.close();
          candidate?.discard();
          await dialog.showMessageBox({type:'error',message:'无法恢复此备份',detail:'已保留原始数据与备份。请检查数据目录。'});
          app.quit();return;
        }
      }
      try{
        await installer?.startup({safeMode,workspaceDirectory:activeDirectory(profile)});
        syncExternal();
      }catch{disableInstaller();}
      try{discardInterruptedCopies(profile);}catch{console.warn('未能清理未完成的恢复副本');}
      webSessions=createWebSessions({BrowserWindow,dialog,net,session,scopeOf:id=>{
        if(safeMode||restoringBackup||restoreNeedsRestart)return null;
        const owner=plugins.list().find(plugin=>plugin.id===id&&plugin.available&&plugin.source==='installed');
        return owner?.requestedCapabilities?.includes('webSession.use')?owner.webSession:null;
      }});
      for(const method of ['list','save','remove'])expose('workspace:'+method,input=>{
        if(method!=='list'&&(restoringBackup||restoreNeedsRestart))throw Error('备份恢复尚未完成，请稍后重试');
        return repository[method](input);
      });
      expose('workspace:exportLayout',async ({id,includeConfig})=>{
        if(typeof id!=='string'||typeof includeConfig!=='boolean')throw Error('导出选项无效');
        const workspace=repository.list().find(item=>item.id===id);
        if(!workspace)throw Error('工作区不存在');
        const text=exportLayout(workspace,includeConfig);
        const {canceled,filePath}=await dialog.showSaveDialog(win,{title:'导出布局',message:includeConfig?'包含窗格布局和视图配置。':'仅包含窗格布局和视图类型。',defaultPath:'工作区布局.json',filters:[{name:'工作台布局',extensions:['json']}]});
        if(canceled||!filePath)return false;
        try{await writeExport(filePath,text);}
        catch(error){
          if(error.code==='ENOSPC')throw Error('磁盘空间不足，布局未导出。请释放空间后重试。');
          if(error.code==='EACCES'||error.code==='EPERM')throw Error('无法写入此位置，请选择其他文件夹。');
          throw Error('布局未导出，请检查目标位置后重试。');
        }
        return true;
      });
      expose('workspace:importLayout',async()=>{
        const {canceled,filePaths}=await dialog.showOpenDialog(win,{title:'导入布局',message:'选择 5 MiB 以内的布局 JSON 文件。',properties:['openFile'],filters:[{name:'工作台布局',extensions:['json']}]});
        if(canceled||!filePaths.length)return null;
        let bytes;
        const scope=createReadScope(layoutFileLimit);
        try{bytes=await scope.read(await scope.grant(filePaths[0]));}
        catch(error){
          if(error.code==='EFBIG')throw Error('布局文件超过 5 MiB，请选择较小的布局文件。');
          if(error.code==='ENOENT')throw Error('所选布局文件已移动或删除。');
          if(error.code==='EACCES'||error.code==='EPERM')throw Error('没有权限读取所选布局文件。');
          throw error;
        }finally{scope.close();}
        return repository.save(importLayout(bytes.toString('utf8')));
      });
      const notificationIssues=new Map();
      services=createServices({requestWebSession:(id,input,signal)=>webSessions.request(id,input,signal),showNotification(title,body,id){
        submitNotification(Notification,title,body,outcome=>{
          const plugin=plugins.list().find(item=>item.id===id&&item.available);
          if(!plugin||safeMode)return;
          if(outcome==='shown'){
            if(notificationIssues.delete(id))notifyPluginIssues();
          }else{
            notificationIssues.set(id,{folder:plugin.folder,reason:outcome==='unsupported'
              ?title+'无法使用系统通知。':title+'的通知投递失败。请检查系统通知设置。'});
            notifyPluginIssues();
          }
        });
      },onStartupFailure:id=>{
        webSessions.suspend(id);
        if(!plugins.list().some(plugin=>plugin.id===id&&plugin.source==='installed'))return;
        try{installer.markUnhealthy(id);syncExternal();notifyPluginIssues();}
        catch{console.warn('未能记录独立插件启动失败');}
      },plugins:{list:()=>safeMode?[]:plugins.list()},notify:notice=>{
        if(win&&!win.webContents.isDestroyed())win.webContents.send('services:invalidated',notice);
      },fork:id=>{
        requirePluginExecution();
        const dataDirectory=installer?.dataDirectory(id)??pluginDirectory(profile,id);
        mkdirSync(dataDirectory,{recursive:true,mode:0o700});
        return utilityProcess.fork(join(__dirname,'service-worker.cjs'),[plugins.backend(id),dataDirectory],{serviceName:'Workbench '+id});
      }});
      const startupAttempts=new Map();
      const startupIssues=new Map();
      function notifyPluginIssues(){
        if(win&&!win.webContents.isDestroyed())win.webContents.send('plugins:issuesChanged');
      }
      function clearStartupIssue(id){
        startupAttempts.delete(id);
        const clearedNotice=notificationIssues.delete(id);
        if(startupIssues.delete(id)||clearedNotice)notifyPluginIssues();
      }
      const startingPlugins=new Map();
      function activateStartupPlugins(previouslyAvailable=new Set()){
        if(safeMode)return;
        const eligible=plugins.list().filter(plugin=>plugin.available);
        const {order,providersByPlugin}=resolveDependencies(eligible);
        const byId=new Map(eligible.map(plugin=>[plugin.id,plugin]));
        for(const id of order){
          const plugin=byId.get(id);
          if(previouslyAvailable.has(id)||startingPlugins.has(id)||!plugin.activationEvents?.includes('onAppStart'))continue;
          clearStartupIssue(id);
          const attempt=Symbol();
          startupAttempts.set(id,attempt);
          function providerStarts(consumer,visited=new Set()){
            if(visited.has(consumer))return [];
            visited.add(consumer);
            return (providersByPlugin.get(consumer)??[]).flatMap(provider=>
              [startingPlugins.get(provider),...providerStarts(provider,visited)].filter(Boolean));
          }
          const waiting=Promise.all(providerStarts(id)).then(async results=>{
            if(results.includes(false)||startupAttempts.get(id)!==attempt||
              !plugins.list().some(item=>item.id===id&&item.available))return false;
            await services.activate(id);
            return true;
          }).catch(()=>{
            if(startupAttempts.get(id)===attempt){
              startupIssues.set(id,{folder:plugin.folder,reason:plugin.name+'后台启动失败。检查插件后，可停用再启用以重试。'});
              notifyPluginIssues();
            }
            return false;
          }).finally(()=>{if(startingPlugins.get(id)===waiting)startingPlugins.delete(id);});
          startingPlugins.set(id,waiting);
        }
      }
      expose('plugins:issues',()=>[...plugins.issues(),...startupIssues.values(),...notificationIssues.values()]);
      expose('plugins:safeMode',()=>safeMode);
      expose('plugins:reloadWindow',()=>win.reload());
      expose('plugins:list',()=>plugins.list());
      async function changePluginEnabled(input){
        const previouslyAvailable=new Set(plugins.list().filter(plugin=>plugin.available).map(plugin=>plugin.id));
        if(input?.enabled&&typeof input.id==='string')installer?.retryActivation(input.id);
        syncExternal();
        const updated=plugins.setEnabled(input);
        installer?.touch();
        const stops=[];
        for(const plugin of updated)if(!plugin.available){
          clearStartupIssue(plugin.id);
          webSessions.suspend(plugin.id);
          stops.push(services.disable(plugin.id));
        }
        await Promise.all(stops);
        activateStartupPlugins(previouslyAvailable);
        return updated;
      }
      let pluginChanges=Promise.resolve();
      expose('plugins:setEnabled',input=>{
        const change=pluginChanges.then(()=>changePluginEnabled(input));
        pluginChanges=change.catch(()=>{});
        return change;
      });
      function ownerOf(request){
        const workspace=repository.list().find(w=>w.id===request.workspaceId);
        if(!workspace||!Object.hasOwn(workspace.views,request.viewId))throw Error('视图不可用');
        return workspace.views[request.viewId].pluginId;
      }
      function launcherOwner(request){
        requirePluginExecution();
        const owner=ownerOf(request);
        if(!plugins.list().some(p=>p.id===owner&&p.available&&p.desktopLauncher===1))throw Error('快捷入口不可用');
        return owner;
      }
      async function inspectTarget(path,kind){
        const stat=await require('node:fs/promises').lstat(path,{bigint:true});
        if(!stat.isDirectory()||(kind==='app')!==path.toLowerCase().endsWith('.app'))throw Error('所选项目类型不匹配');
        return stat;
      }
      expose('launcher:choose',async request=>{
        const owner=launcherOwner(request),requested=request.kind;
        if(requested!==undefined&&requested!=='app'&&requested!=='folder')throw Error('入口类型无效');
        const options=requested===undefined?{title:'添加应用或文件夹',properties:['openFile','openDirectory'],filters:[{name:'应用或文件夹',extensions:['app']}]}:
          requested==='folder'?{title:'选择文件夹',properties:['openDirectory']}:
          {title:'选择应用',defaultPath:'/Applications',properties:['openFile'],filters:[{name:'macOS 应用',extensions:['app']}]};
        const {canceled,filePaths}=await dialog.showOpenDialog(win,options);
        if(canceled)return null;
        const path=filePaths[0];
        const kind=requested??(path.toLowerCase().endsWith('.app')?'app':'folder');
        const stat=await inspectTarget(path,kind);
        launcherOwner(request);
        const id=desktopPreferences.rememberTarget(owner,path,kind,stat);
        return {id,kind,label:require('node:path').basename(path,kind==='app'?'.app':'')};
      });
      async function resolveLauncherTarget(request){
        const owner=launcherOwner(request);
        const target=desktopPreferences.target(owner,request.id);
        if(!target)throw Error('请重新添加入口');
        const stat=await inspectTarget(target.path,target.kind);
        if(String(stat.dev)!==target.device||String(stat.ino)!==target.inode)throw Error('目标已更换');
        launcherOwner(request);
        return target;
      }
      expose('launcher:icon',async request=>{
        const target=await resolveLauncherTarget(request);
        if(target.kind!=='app')return null;
        const image=await app.getFileIcon(target.path,{size:'normal'});
        return image.isEmpty()?null:image.toDataURL();
      });
      expose('launcher:open',async request=>{
        const target=await resolveLauncherTarget(request);
        if(await shell.openPath(target.path))throw Error('系统无法打开此入口');
      });
      function requireCapability(owner,capability){
        const plugin=plugins.list().find(item=>item.id===owner);
        if(plugin?.source==='installed'&&!plugin.requestedCapabilities?.includes(capability))throw Error('插件未声明此能力');
      }
      expose('webSession.v1:open',request=>{
        requirePluginExecution();
        return webSessions.open(ownerOf(request),request.url);
      });
      expose('webSession.v1:clear',request=>{
        requirePluginExecution();
        return webSessions.clear(ownerOf(request));
      });
      expose('services:call',request=>{
        requirePluginExecution();
        const owner=ownerOf(request);
        requireCapability(owner,'services.call');
        return services.call(owner,request);
      });
      expose('services:selectFile',async request=>{
        requirePluginExecution();
        const owner=ownerOf(request),broker=services;
        requireCapability(owner,'services.selectFile');
        const provider=broker.resolveProvider(owner,request);
        const options={title:'选择要共享的文件',message:`允许 ${provider.name}（${provider.id}）在本次调用中读取一个文件，最大 1 MiB。`,properties:['openFile']};
        const {canceled,filePaths}=await dialog.showOpenDialog(win,options);
        if(canceled||!filePaths.length)return null;
        const scope=createReadScope(1024*1024);
        try{
          const token=await scope.grant(filePaths[0]);
          if(services!==broker||ownerOf(request)!==owner||broker.resolveProvider(owner,request).id!==provider.id)throw Error('服务或视图已变化');
          return await broker.call(owner,request,undefined,undefined,scope.delegate(token));
        }catch(error){
          if(error.code==='EACCES'||error.code==='EPERM')throw Error('FILE_ACCESS_DENIED');
          if(error.code==='ENOENT')throw Error('所选文件已移动或删除');
          throw error;
        }finally{scope.close();}
      });
      function requireIdleStores(action){
        if(jobs.list().some(job=>['running','cancel_requested'].includes(job.status)))throw Error('请等待运行中的任务结束后再'+action);
        if(services.busy())throw Error('插件正在处理请求，请稍后'+action);
      }
      registerInstaller({dialog,store:installer,expose,getWindow:()=>win,requireIdle:requireIdleStores,jobs:()=>jobs.list(),
        requestRestart:restartNormally,safeMode,unavailable:installerError});
      function snapshot(){
        requireIdleStores('备份');
        const declarations=plugins.bundled().filter(p=>p.backupDatabase).map(p=>({owner:p.id,name:p.backupDatabase}));
        const external=installer?.dataDeclarations()??[];
        const code=installer?.codeReferences();
        try{return createSnapshot(profile,activeDirectory(profile),[...new Map([...declarations,...external].map(item=>[item.owner,item])).values()],{
          pluginCode:code,
          locate:id=>installer?.dataDirectory(id)??pluginDirectory(profile,id)
        });}
        catch(error){
          if(error.code==='ENOSPC'||error.errcode===13)throw Error('磁盘空间不足，未创建新备份。已有备份已保留，请释放空间后重试。');
          throw error;
        }
      }
      expose('backup:create',snapshot);
      expose('backup:list',()=>listSnapshots(profile));
      expose('backup:restore',async id=>{
        requireIdleStores('恢复');
        if(restoringBackup||restoreNeedsRestart)throw Error('已有待完成的备份恢复');
        if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))throw Error('备份标识无效');
        const directory=join(profile,'backups',id);
        const verified=verifySnapshot(directory);
        if(verified.id!==id)throw Error('备份标识不符');
        const current=installer?.codeReferences()??[];
        if(verified.pluginCode&&(verified.pluginCode.length||current.length)){
          const versions=verified.pluginCode.map(item=>item.id+' '+item.version);
          const removed=current.filter(item=>!verified.pluginCode.some(ref=>ref.id===item.id)).map(item=>item.id);
          const {response}=await dialog.showMessageBox(win,{type:'question',message:'恢复 '+new Date(verified.createdAt).toLocaleString('zh-CN')+' 的备份？',
            detail:['工作区及插件数据将切换至备份时的状态。当前数据会先备份。',
              versions.length?'恢复独立插件版本：'+versions.slice(0,30).join('、')+(versions.length>30?' 等 '+versions.length+' 项':''):'此备份没有独立插件。',
              ...(removed.length?['移除当前独立插件：'+removed.slice(0,30).join('、')]:[])].join('\n\n'),
            buttons:['取消','恢复备份'],defaultId:0,cancelId:0});
          if(response!==1)return false;
          requireIdleStores('恢复');
          if(restoringBackup||JSON.stringify(verified)!==JSON.stringify(verifySnapshot(directory))||
            JSON.stringify(current)!==JSON.stringify(installer?.codeReferences()??[]))throw Error('备份或当前插件版本已变化，请重新确认');
        }
        const candidate=prepareRestore(profile,id);
        let next,pointerDurable=false;
        restoringBackup=true;
        try{
          next=openStores(candidate.directory);
          snapshot();
          installer?.stageRestore(candidate);
          candidate.commit();
          pointerDurable=true;
          startupAttempts.clear();startingPlugins.clear();startupIssues.clear();notificationIssues.clear();
          webSessions.suspendAll();
          services.close();
          for(const store of [repository,plugins,jobs])store.close();
          [repository,plugins,jobs]=next;
          next=null;
          if(installer?.finishRestore(candidate.directory))await installer.loadActive();
          syncExternal();
          restoringBackup=false;
          activateStartupPlugins();
          win.reload();
          return true;
        }catch(error){
          for(const store of next??[])store.close();
          candidate.discard();
          const currentDirectory=activeDirectory(profile);
          if(currentDirectory===candidate.directory){
            restoreNeedsRestart=true;
            services.close();
            plugins.replaceExternal([]);
            if(pointerDurable&&installer)console.warn('备份已写入，待重启校验独立插件');
          }else installer?.finishRestore(currentDirectory);
          throw error;
        }finally{restoringBackup=false;}
      });
      expose('plugins:upgrade',id=>{
        requirePluginExecution();
        const plugin=plugins.list().find(item=>item.id===id&&item.available);
        const entry=plugins.migration(id);
        if(!plugin||!entry)throw Error('插件迁移入口不可用');
        requireIdleStores('升级');
        const file=join(pluginDirectory(profile,id),plugin.backupDatabase);
        if(!existsSync(file))return '尚未创建数据库';
        const db=new DatabaseSync(file,{readOnly:true});
        let version;
        try{version=db.prepare('PRAGMA user_version').get().user_version;}finally{db.close();}
        if(version===plugin.databaseVersion)return '数据库已是当前版本';
        if(version>plugin.databaseVersion)return '数据库由较新版本创建，请使用兼容版本打开';
        const response=dialog.showMessageBoxSync(win,{type:'question',message:'升级'+plugin.name+'数据库？',
          detail:`版本 ${version} → ${plugin.databaseVersion}。工作台将先创建本机备份，在副本上升级并校验，成功后重新打开工作区。`,
          buttons:['取消','备份并升级'],defaultId:0,cancelId:0});
        if(response!==1)return '已取消升级';
        const backup=snapshot();
        let candidate,next;
        try{
          candidate=prepareRestore(profile,backup.id,{owner:id,name:plugin.backupDatabase,version:plugin.databaseVersion});
          migrateDatabase(entry,join(candidate.directory,'plugin-data',id));
          next=openStores(candidate.directory);
          candidate.commit();
        }catch{
          for(const store of next??[])store.close();
          candidate?.discard();
          return {failed:true,backupId:backup.id};
        }
        startupAttempts.clear();startingPlugins.clear();startupIssues.clear();notificationIssues.clear();
        services.close();
        for(const store of [repository,plugins,jobs])store.close();
        [repository,plugins,jobs]=next;
        syncExternal();
        activateStartupPlugins();
        win.reload();
        return '已升级';
      });
      expose('backup:reveal',id=>{
        if(typeof id!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))throw Error('备份标识无效');
        const folder=join(app.getPath('userData'),'backups',id);
        verifySnapshot(folder);
        shell.showItemInFolder(folder);
      });
      expose('jobs:exportResult',id=>exportJobResult(jobs,id,()=>dialog.showSaveDialog(win,{
        title:'导出任务结果',defaultPath:'任务结果.txt',filters:[{name:'文本',extensions:['txt']}]
      })));
      expose('jobs:cancel',id=>jobs.cancel(id));
      expose('jobs:list',()=>jobs.list());
      function resolveJob(request,withFile=false){
        requirePluginExecution();
        const owner=ownerOf(request);
        requireCapability(owner,withFile?'jobs.submitFile':'jobs.submit');
        const manifest=plugins.list().find(p=>p.id===owner&&p.available);
        const job=manifest?.jobs?.find(job=>job.type===request.type);
        if(!job)throw Error('任务类型不可用');
        return {owner,job};
      }
      expose('jobs:submit',request=>{
        const {owner,job}=resolveJob(request);
        return jobs.submit(owner,job,request.key,request.input);
      });
      expose('jobs:submitFile',async request=>{
        const {owner,job}=resolveJob(request,true),broker=services,store=jobs;
        const provider=broker.resolveProvider(owner,{...job,input:request.input});
        const {canceled,filePaths}=await dialog.showOpenDialog(win,{title:'为后台任务选择文件',message:`允许 ${provider.name}（${provider.id}）为本次任务读取一个文件，最大 1 MiB。`,properties:['openFile']});
        if(canceled||!filePaths.length)return null;
        let bytes;
        try{bytes=await readSelectedFile(filePaths[0],1024*1024);}
        catch(error){
          if(error.code==='EFBIG')throw Error('所选文件超过大小限制');
          throw Error('无法读取所选文件，请重新选择');
        }
        const current=resolveJob(request,true);
        if(store!==jobs||broker!==services||owner!==current.owner||broker.resolveProvider(owner,{...current.job,input:request.input}).id!==provider.id)throw Error('任务或处理器已变化');
        return store.submit(owner,current.job,request.key,request.input,bytes);
      });
      const icon=nativeImage.createFromPath(join(__dirname,'assets/WorkbenchTemplate.png'));
      icon.setTemplateImage(true);
      function setTray(enabled){
        if(!enabled){tray?.destroy();tray=null;return;}
        if(tray)return;
        tray=new Tray(icon);
        tray.setToolTip('Oh My Workbench');
        tray.setContextMenu(Menu.buildFromTemplate([
          {label:'打开工作台',click:show},
          {type:'separator'},
          {label:safeMode?'重新正常启动':'以安全模式重新启动',click:()=>{
            relaunchArgs=process.argv.slice(1).filter(arg=>arg!=='--safe-mode');
            if(!safeMode)relaunchArgs.push('--safe-mode');
            app.quit();
          }},
          {label:'退出工作台',click:()=>app.quit()}
        ]));
      }
      desktopPreferences=openPreferences(join(profile,'desktop.sqlite'),{shortcuts:process.platform==='darwin'?require('./shortcuts.cjs'):globalShortcut,show,setTray});
      expose('desktop:login',value=>{
        if(typeof value!=='boolean')throw Error('登录启动设置无效');
        app.setLoginItemSettings({openAtLogin:value});
        const actual=app.getLoginItemSettings().openAtLogin;
        if(actual!==value)throw Error('系统未确认修改，请检查 macOS 登录项设置');
        return actual;
      });
      expose('desktop:loginStatus',()=>app.getLoginItemSettings().openAtLogin);
      expose('desktop:read',()=>desktopPreferences.read());
      expose('desktop:tray',value=>desktopPreferences.setTray(value));
      expose('desktop:shortcut',value=>desktopPreferences.setShortcut(value));
      if(!app.getLoginItemSettings().wasOpenedAtLogin)show();
      else services.setWindowless(true);
      activateStartupPlugins();
      powerMonitor.on('resume',refreshJobViews);
      app.on('activate',show);
      app.on('second-instance',show);
    });
    app.on('window-all-closed',()=>{});
    let quitConfirmed=false,asking=false;
    app.on('web-contents-created',(_event,contents)=>{
      contents.on('will-prevent-unload',()=>{
        if(contents!==win?.webContents)return;
        quitConfirmed=false;
        relaunchArgs=null;
      });
    });
    app.on('before-quit',event=>{
      const pendingInstall=installer?.hasPending();
      const activeJobs=jobs?.list().some(job=>['running','cancel_requested'].includes(job.status));
      if(pendingInstall&&(!activeJobs&&services?.busy()||restoringBackup)){
        relaunchArgs=null;
        event.preventDefault();
        if(!asking){
          asking=true;
          dialog.showMessageBox({type:'info',message:'请等待插件写入完成',detail:'当前插件操作结束后可退出或重启工作台。'}).finally(()=>{asking=false;});
        }
        return;
      }
      if(quitConfirmed||!activeJobs){webSessions?.suspendAll();return;}
      event.preventDefault();
      if(asking)return;
      asking=true;
      dialog.showMessageBox({type:'question',buttons:['继续运行','退出工作台'],defaultId:0,cancelId:0,
        message:'仍有后台任务正在执行',detail:'现在退出会中断本机执行。下次打开后可在任务中心查看记录。'}).then(({response})=>{
        if(response===1){quitConfirmed=true;app.quit();}else{relaunchArgs=null;}
      }).finally(()=>{asking=false;});
    });
    app.on('will-quit',()=>{
      powerMonitor.removeListener('resume',refreshJobViews);
      if(relaunchArgs)app.relaunch({args:relaunchArgs});
      desktopPreferences?.close();tray?.destroy();installer?.close();jobs?.close();services?.close();repository?.close();plugins?.close();
    });
  }
}
module.exports={startDesktop};
if(require.main===module)startDesktop();
