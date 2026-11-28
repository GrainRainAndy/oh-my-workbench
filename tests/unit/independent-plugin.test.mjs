import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {test} from 'node:test';
import yazl from 'yazl';
import {packPlugin} from '../../packages/plugin-tools/pack.mjs';
import {readPluginPackage} from '../../packages/host-core/src/installer/package.cjs';

test('author output validates offline without keys and changed bytes are rejected',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'omw-package-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source');
  await mkdir(join(source,'dist','ui'),{recursive:true});
  const manifest={schemaVersion:1,packageFormat:1,id:'personal.notes',name:'Notes',version:'1.0.0',
    publisher:'maintainer',hostApi:'^1.0.0',uiRuntime:'^1.0.0',platforms:['darwin/arm64'],
    entrypoints:{view:'dist/ui/view.js'},uiResources:['dist/ui/view.js'],views:[{type:'notes',title:'Notes'}]};
  await writeFile(join(source,'manifest.json'),JSON.stringify(manifest));
  await writeFile(join(source,'dist/ui/view.js'),'throw Error("installer must never import me");');
  const archive=join(root,'notes.omwplugin');
  await packPlugin(source,archive,{compress:false});
  const options={platform:'darwin/arm64'};
  const accepted=await readPluginPackage(archive,options);
  assert.equal(accepted.manifest.id,manifest.id);
  assert.match(accepted.digest,/^[a-f0-9]{64}$/);
  await assert.rejects(()=>readPluginPackage(archive,{...options,platform:'darwin/x64'}),/平台/);
  const bytes=await readFile(archive);
  const position=bytes.indexOf(Buffer.from('installer must never import me'));
  assert.ok(position>=0);
  bytes[position]^=1;
  await writeFile(archive,bytes);
  await assert.rejects(()=>readPluginPackage(archive,options),/完整性/);
});

test('older v1 archives install without their publisher configuration',async t=>{
  const {open,root,queue}=await setup(t);
  const archive=join(root,'legacy.omwplugin');
  const view='dist/ui/view.js';
  const manifest={schemaVersion:1,packageFormat:1,id:'personal.notes',name:'Notes',version:'1.0.0',
    publisher:'old-publisher',hostApi:'^1.0.0',uiRuntime:'^1.0.0',platforms:['darwin/arm64'],
    entrypoints:{view},uiResources:[view],views:[{type:'notes',title:'Notes'}]};
  const files=new Map([['manifest.json',Buffer.from(JSON.stringify(manifest))],
    [view,Buffer.from('export default function Notes(){}')]]);
  const integrity=[...files].map(([path,data])=>({path,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}));
  files.set('integrity.json',Buffer.from(JSON.stringify({version:1,files:integrity})));
  files.set('signature.json',Buffer.from(JSON.stringify({algorithm:'Ed25519',keyId:'previous-key',signature:'legacy metadata'})));
  const zip=new yazl.ZipFile();
  for(const [path,data] of files)zip.addBuffer(data,path);
  const writing=pipeline(zip.outputStream,createWriteStream(archive));
  zip.end();
  await writing;
  const store=open();
  t.after(()=>store.close());
  const receipt=await queue(store,archive);
  assert.equal(receipt.phase,'pendingRestart');
  await store.startup();
  assert.equal(store.active()[0].manifest.publisher,'old-publisher');
});

test('download preparation requires an asset URL and request ID without publisher configuration',async t=>{
  const {open}=await setup(t);
  const store=open();
  t.after(()=>store.close());
  const requestId=randomUUID();
  const url='https://127.0.0.1/test.omwplugin';
  const receipt=store.prepareDownload(url,requestId);
  assert.equal(store.prepareDownload(url,requestId).id,receipt.id);
  assert.equal(store.inspectDownloadRequest(requestId).id,receipt.id);
  assert.equal(store.inspectDownloadRequest(randomUUID()),null);
  const result=await store.cancelOperation(receipt.id);
  assert.ok(['cancelled','failed'].includes(result.phase));
});

test('confirmation is durable, restart verifies the installed copy, and removal keeps saved instances',async(t)=>{
  const {openInstaller}=await import('../../packages/host-core/src/installer/registry.cjs');
  const root=await mkdtemp(join(tmpdir(),'omw-registry-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source');
  await mkdir(join(source,'dist','ui'),{recursive:true});
  const manifest={schemaVersion:1,packageFormat:1,id:'personal.notes',name:'Notes',version:'1.0.0',
    publisher:'maintainer',hostApi:'^1.0.0',uiRuntime:'^1.0.0',platforms:['darwin/arm64'],
    entrypoints:{view:'dist/ui/view.js'},uiResources:['dist/ui/view.js'],views:[{type:'notes',title:'Notes'}]};
  await writeFile(join(source,'manifest.json'),JSON.stringify(manifest));
  await writeFile(join(source,'dist/ui/view.js'),'export default function Notes(){}');
  const archive=join(root,'notes.omwplugin');
  await packPlugin(source,archive);
  let workspaces=[];
  const options={profile:root,platform:'darwin/arm64',
    workspaces:()=>workspaces};
  let store=openInstaller(options);
  t.after(()=>store.close());
  const plan=await store.receiveLocal(archive);
  assert.equal(plan.phase,'awaitingConfirmation');
  const receipt=await store.confirm(plan.id,plan.revision);
  assert.equal(receipt.phase,'pendingRestart');
  assert.equal((await store.confirm(plan.id,plan.revision)).phase,'pendingRestart');
  assert.equal(store.active().length,0);
  store.close();
  store=openInstaller(options);
  await store.startup();
  assert.equal(store.active()[0].manifest.version,'1.0.0');

  const removal=store.removalPlan(manifest.id,store.list().revision);
  store.remove(removal);
  store.close();
  store=openInstaller(options);
  await store.startup();
  assert.equal(store.active().length,0);
  workspaces=[{name:'Closed workspace',views:{old:{pluginId:manifest.id,viewType:'notes',configVersion:2,stateVersion:1}}}];
  const reinstallation=await store.receiveLocal(archive);
  assert.equal(reinstallation.phase,'failed');
  assert.match(reinstallation.reason,/Closed workspace/);
});

async function setup(t){
  const root=await mkdtemp(join(tmpdir(),'omw-independent-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const options={profile:root,platform:'darwin/arm64'};
  const {openInstaller}=await import('../../packages/host-core/src/installer/registry.cjs');
  let sequence=0;
  async function packageVersion(version,overrides={},migration){
    const folder=join(root,'author',String(++sequence));
    await mkdir(join(folder,'dist','ui'),{recursive:true});
    await mkdir(join(folder,'dist','node'),{recursive:true});
    const manifest={schemaVersion:1,packageFormat:1,id:'personal.notes',name:'Notes',version,publisher:'maintainer',
      hostApi:'^1.0.0',uiRuntime:'^1.0.0',platforms:['darwin/arm64'],entrypoints:{view:'dist/ui/view.js'},
      uiResources:['dist/ui/view.js'],views:[{type:'notes',title:'Notes'}],...overrides};
    manifest.entrypoints={...manifest.entrypoints};
    if(migration){
      manifest.entrypoints.migrate='dist/node/migrate.mjs';
      manifest.backupDatabase='notes.sqlite';
      await writeFile(join(folder,'dist/node/migrate.mjs'),migration);
    }
    await writeFile(join(folder,'manifest.json'),JSON.stringify(manifest));
    await writeFile(join(folder,'dist/ui/view.js'),'export default function Notes(){}');
    if(manifest.entrypoints.backend)await writeFile(join(folder,manifest.entrypoints.backend),'export function call(){return "ok";}');
    const archive=join(root,'asset-'+sequence+'.omwplugin');
    await packPlugin(folder,archive);
    return archive;
  }
  async function queue(store,archive){
    const plan=await store.receiveLocal(archive);
    assert.equal(plan.phase,'awaitingConfirmation',plan.reason);
    return store.confirm(plan.id,plan.revision);
  }
  return {options,open:(extra={})=>openInstaller({...options,...extra}),root,packageVersion,queue};
}

test('repeated archives retain their IDs and do not hide the canonical pending task',async t=>{
  const {open,packageVersion,queue}=await setup(t);
  const archive=await packageVersion('1.0.0');
  const store=open();
  t.after(()=>store.close());
  const pending=await queue(store,archive);
  const duplicates=[];
  for(let i=0;i<31;i++)duplicates.push(await store.receiveLocal(archive));
  assert.equal(new Set(duplicates.map(item=>item.id)).size,31);
  assert.ok(store.list().operations.some(item=>item.id===pending.id&&item.phase==='pendingRestart'));
  assert.ok(duplicates.every(item=>item.duplicate&&item.phase==='pendingRestart'));
  store.cancelPending(pending.plugin.id,store.list().revision);
  assert.equal(store.inspect(pending.id).phase,'cancelled');
  assert.equal(store.inspect(duplicates[0].id).phase,'cancelled');
});

test('a missing backup code reference can be repaired by reinstalling its original package bytes',async t=>{
  const {open,packageVersion,queue,root,options}=await setup(t);
  const archive=await packageVersion('1.0.0');
  const {digest,manifest}=await readPluginPackage(archive,options);
  let store=open();
  const generation='00000000-0000-0000-0000-000000000001';
  store.stageRestore({id:generation,pluginCode:[{id:manifest.id,version:manifest.version,digest}],owners:[]});
  await store.startup({workspaceDirectory:join(root,'stores',generation)});
  assert.equal(store.active().length,0);
  assert.equal(store.removalPlan(manifest.id,store.list().revision).name,manifest.id);
  await queue(store,archive);
  store.close();
  store=open();
  await store.startup();
  assert.equal(store.active()[0].digest,digest);
  store.close();
});

test('safe mode postpones switching, pending updates preserve quarantine, and cancelling keeps the committed version',async t=>{
  const {open,packageVersion,queue}=await setup(t);
  const original=await packageVersion('1.0.0');
  const updated=await packageVersion('2.0.0');
  let store=open();
  await queue(store,original);
  store.close();
  store=open();
  await store.startup({safeMode:true});
  assert.equal(store.active().length,0);
  store.close();
  store=open();
  await store.startup();
  store.markUnhealthy('personal.notes');
  await queue(store,updated);
  assert.match(store.active()[0].startupIssue,/启动失败/);
  store.cancelPending('personal.notes',store.list().revision);
  assert.match(store.active()[0].startupIssue,/启动失败/);
  store.retryActivation('personal.notes');
  assert.equal(store.active()[0].startupIssue,null);
  assert.equal(store.active()[0].manifest.version,'1.0.0');
  store.close();
});

test('a failed provider migration postpones a transitive consumer and preserves both old versions',async t=>{
  const {open,packageVersion,queue,root}=await setup(t);
  const {DatabaseSync}=await import('node:sqlite');
  const service=id=>({id,version:'1.0.0',methods:{call:{input:'string',output:'string'}}});
  const backend={view:'dist/ui/view.js',backend:'dist/node/backend.mjs'};
  const provider={entrypoints:backend,services:[service('personal.source')],databaseVersion:1};
  const middle={id:'personal.middle',entrypoints:backend,services:[service('personal.middle')],
    usesServices:[{id:'personal.source',version:'1.0.0'}]};
  const consumer={id:'personal.consumer',usesServices:[{id:'personal.middle',version:'1.0.0'}]};
  const original=await packageVersion('1.0.0',provider,'export function migrate(){}');
  const bridge=await packageVersion('1.0.0',middle);
  const oldConsumer=await packageVersion('1.0.0',consumer);
  const newProvider=await packageVersion('2.0.0',{...provider,databaseVersion:2},'export function migrate(){throw Error("failed");}');
  const newConsumer=await packageVersion('2.0.0',consumer);
  let store=open();
  await queue(store,oldConsumer);
  await queue(store,bridge);
  await queue(store,original);
  store.close();
  store=open();
  await store.startup();
  const source=store.dataDirectory('personal.notes');
  await mkdir(source,{recursive:true});
  const db=new DatabaseSync(join(source,'notes.sqlite'));
  db.exec('PRAGMA user_version=1; CREATE TABLE notes(value TEXT); INSERT INTO notes VALUES (\'kept\');');
  db.close();
  await queue(store,newProvider);
  await queue(store,newConsumer);
  store.close();
  store=open({migrate(){throw Error('Fixture migration failed');}});
  await store.startup();
  assert.equal(store.active().filter(pack=>pack.manifest.version==='1.0.0').length,3);
  assert.equal(store.dataDirectory('personal.notes'),source);
  assert.match(store.list().installed.find(item=>item.id==='personal.consumer').issue,/暂缓/);
  const snapshots=await (await import('node:fs/promises')).readdir(join(root,'plugin-store','migration-backups','personal.notes'));
  assert.equal(snapshots.length,1);
  store.cancelPending('personal.notes',store.list().revision);
  store.close();
  store=open();
  await store.startup();
  assert.equal(store.active().find(pack=>pack.manifest.id==='personal.consumer').manifest.version,'2.0.0');
  store.close();
});

test('process death before and after the install and migration commit preserves complete generations',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {DatabaseSync}=await import('node:sqlite');
  const migration=`import {DatabaseSync} from 'node:sqlite'; import {join} from 'node:path';
    export function migrate({dataDirectory}) {
      const db=new DatabaseSync(join(dataDirectory,'notes.sqlite'));
      db.exec("INSERT INTO notes VALUES ('migrated'); PRAGMA user_version=2");
      db.close();
    }`;
  const {open,packageVersion,queue,root,options}=await setup(t);
  const original=await packageVersion('1.0.0',{databaseVersion:1},'export function migrate(){}');
  const updated=await packageVersion('2.0.0',{databaseVersion:2},migration);
  const configuration=join(root,'child.json');
  await writeFile(configuration,JSON.stringify(options));
  function killAt(phase,archive){
    const child=spawnSync(process.execPath,['tests/fixtures/independent-installer-child.cjs',configuration,phase,...(archive?[archive]:[])],{encoding:'utf8'});
    assert.equal(child.signal,'SIGKILL',child.stderr);
  }
  killAt('package-renamed',original);
  let store=open();
  await store.startup();
  assert.equal(store.active().length,0);
  store.close();
  killAt('pending-committed',original);
  store=open();
  await store.startup();
  const originalData=store.dataDirectory('personal.notes');
  await mkdir(originalData,{recursive:true});
  const db=new DatabaseSync(join(originalData,'notes.sqlite'));
  db.exec('PRAGMA user_version=1; CREATE TABLE notes(value TEXT); INSERT INTO notes VALUES (\'original\');');
  db.close();
  await queue(store,updated);
  store.close();
  function notes(directory){
    const db=new DatabaseSync(join(directory,'notes.sqlite'),{readOnly:true});
    try{return db.prepare('SELECT value FROM notes').all().map(row=>row.value);}finally{db.close();}
  }
  for(const phase of ['applying-committed','data-synced']){
    killAt(phase);
    store=open();
    await store.startup();
    assert.equal(store.active()[0].manifest.version,'1.0.0');
    assert.deepEqual(notes(store.dataDirectory('personal.notes')),['original']);
    store.cancelPending('personal.notes',store.list().revision);
    await queue(store,updated);
    store.close();
  }
  killAt('active-committed');
  store=open();
  await store.startup();
  assert.equal(store.active()[0].manifest.version,'2.0.0');
  assert.deepEqual(notes(originalData),['original']);
  assert.deepEqual(notes(store.dataDirectory('personal.notes')),['original','migrated']);
  store.close();
});

test('downloads require an HTTPS asset and public DNS results',async()=>{
  const {parseAssetUrl,publicAddress}=await import('../../packages/host-core/src/installer/download.cjs');
  assert.equal(parseAssetUrl('https://example.org/notes.omwplugin').hostname,'example.org');
  assert.throws(()=>parseAssetUrl('https://github.com/example/project/releases/tag/v1'),/资产/);
  assert.throws(()=>parseAssetUrl('https://user@example.org/notes.omwplugin'),/无凭据/);
  for(const address of ['127.0.0.1','10.1.2.3','169.254.169.254','100.64.0.1','::1','::ffff:127.0.0.1','fc00::1','2001:db8::1']){
    assert.equal(publicAddress(address),false,address);
  }
  assert.equal(publicAddress('8.8.8.8'),true);
  assert.equal(publicAddress('2606:4700:4700::1111'),true);
});

test('a historical backup selects the paired plugin code and database after the workspace pointer switches',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {createSnapshot,prepareRestore,pluginDirectory,listSnapshots,activeDirectory}=await import('../../packages/host-core/src/persistence/backup.cjs');
  const {packageVersion,queue,open,root}=await setup(t);
  const options={dataDirectory:id=>pluginDirectory(root,id),backupCodes:()=>listSnapshots(root).flatMap(item=>item.pluginCode??[])};
  for(const file of ['workspaces.sqlite','plugins.sqlite','jobs.sqlite'])new DatabaseSync(join(root,file)).close();
  const first=await packageVersion('1.0.0',{databaseVersion:1},'export function migrate(){}');
  const second=await packageVersion('2.0.0',{databaseVersion:2},'export function migrate(){}');
  let store=open(options);
  await queue(store,first);
  store.close();
  store=open(options);
  await store.startup();
  const owner='personal.notes';
  const location=store.dataDirectory(owner);
  await mkdir(location,{recursive:true});
  const db=new DatabaseSync(join(location,'notes.sqlite'));
  db.exec("PRAGMA user_version=1; CREATE TABLE notes(text TEXT); INSERT INTO notes VALUES ('snapshot');");
  db.close();
  const backup=createSnapshot(root,root,store.dataDeclarations(),
    {pluginCode:store.codeReferences(),locate:store.dataDirectory});
  assert.equal(listSnapshots(root)[0].pluginCode[0].version,'1.0.0');
  await queue(store,second);
  store.close();
  store=open({...options,migrate(_entry,directory){
    const db=new DatabaseSync(join(directory,'notes.sqlite'));
    try{db.exec("PRAGMA user_version=2; INSERT INTO notes VALUES ('new data');");}finally{db.close();}
  }});
  await store.startup();
  assert.equal(store.active()[0].manifest.version,'2.0.0');
  const candidate=prepareRestore(root,backup.id);
  store.stageRestore(candidate);
  candidate.commit();
  // Simulate process loss immediately after publishing the workspace pointer.
  store.close();
  store=open(options);
  await store.startup({workspaceDirectory:activeDirectory(root)});
  assert.equal(store.active()[0].manifest.version,'1.0.0');
  const restored=new DatabaseSync(join(store.dataDirectory(owner),'notes.sqlite'),{readOnly:true});
  try{
    assert.equal(restored.prepare('PRAGMA user_version').get().user_version,1);
    assert.deepEqual(restored.prepare('SELECT text FROM notes').all().map(row=>row.text),['snapshot']);
  }finally{restored.close();store.close();}
});

test('an opted-in built-in plugin can be replaced and restored under the same identity',async t=>{
  const {root,open,packageVersion,queue}=await setup(t);
  const {openPlugins}=await import('../../packages/host-core/src/runtime/plugins.cjs');
  const bundle=join(root,'bundled','notes');
  await mkdir(bundle,{recursive:true});
  const id='workbench.notes';
  const views=[{type:'notes',title:'Bundled Notes'}];
  await writeFile(join(bundle,'manifest.json'),JSON.stringify({id,name:'Bundled Notes',views,independentPackage:true}));
  const runtime=openPlugins(join(root,'bundled'),join(root,'plugins.sqlite'));
  t.after(()=>runtime.close());
  const options={bundled:runtime.bundled,workspaces:()=>[{name:'Existing workspace',
    views:{notes:{pluginId:id,viewType:'notes',configVersion:1,stateVersion:1}}}]};
  const archive=await packageVersion('1.0.0',{id});
  let store=open(options);
  t.after(()=>store.close());
  await queue(store,archive);
  store.close();
  store=open(options);
  await store.startup();
  assert.equal(store.active()[0].manifest.id,id);
  runtime.replaceExternal([store.active()[0].manifest]);
  assert.equal(runtime.list()[0].name,'Notes');
  assert.equal(runtime.bundled()[0].name,'Bundled Notes');

  store.remove(store.removalPlan(id,store.list().revision));
  store.close();
  store=open(options);
  await store.startup();
  runtime.replaceExternal(store.active().map(pack=>pack.manifest));
  assert.equal(runtime.list()[0].name,'Bundled Notes');
  const reserved=await packageVersion('1.0.0',{id:'workbench.other'});
  assert.equal((await store.receiveLocal(reserved)).phase,'failed');
});
