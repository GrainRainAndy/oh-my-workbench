// Run with the packaged Electron binary in Node mode. All records are synthetic.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [bundle,...archives]=process.argv.slice(2);
if(!bundle||archives.length!==3)throw Error('Pass the .app, followed by Calendar, Launcher, and Todo archives.');
const app=resolve(bundle,'Contents/Resources/app');
const runtime=await import(pathToFileURL(join(app,'packages/host-core/src/runtime/plugins.cjs')));
const installerModule=await import(pathToFileURL(join(app,'packages/host-core/src/installer/registry.cjs')));
const desktop=await import(pathToFileURL(join(app,'apps/desktop/plugin-installer.cjs')));
const profile=await mkdtemp(join(tmpdir(),'omw-product-plugins-'));
const registry=runtime.openPlugins(join(app,'plugins'),join(profile,'plugins.sqlite'));
const specs=[
  {id:'workbench.calendar',viewType:'agenda',service:'workbench.calendar.events'},
  {id:'workbench.launcher',viewType:'launcher',service:'workbench.launcher.library'},
  {id:'workbench.todo',viewType:'items',service:'workbench.todo.items'}
];
const dataDirectory=id=>join(profile,'plugin-data',id);
const options={profile,dataDirectory,bundled:registry.bundled,workspaces:()=>[{
  name:'Synthetic workspace',views:Object.fromEntries(specs.map(({id,viewType})=>[
    id,{pluginId:id,viewType,configVersion:1,stateVersion:1}
  ]))
}]};
let installer;
async function call(index,method,input){
  const {id,service}=specs[index];
  const backend=await import(pathToFileURL(registry.backend(id)));
  try{return await backend.call(service,method,input,{dataDirectory:installer.dataDirectory(id)});}
  finally{await backend.dispose?.();}
}
try{
  installer=installerModule.openInstaller(options);
  for(const {id} of specs)await mkdir(dataDirectory(id),{recursive:true});
  const day='2030-04-02';
  await call(0,'createAllDay',[randomUUID(),day,'Synthetic event']);
  await call(1,'change',JSON.stringify({add:{pinnedViews:[{pluginId:'workbench.calendar',type:'agenda'}]}}));
  await call(2,'create',[randomUUID(),'Synthetic task']);
  for(const [index,archive] of archives.entries()){
    const plan=await installer.receiveLocal(resolve(archive));
    assert.equal(plan.phase,'awaitingConfirmation',plan.reason);
    assert.equal(plan.plugin.id,specs[index].id);
    assert.equal((await installer.confirm(plan.id,plan.revision)).phase,'pendingRestart');
  }
  installer.close();
  installer=installerModule.openInstaller(options);
  await installer.startup();
  registry.replaceExternal(desktop.installedDescriptors(installer));
  assert.equal(registry.list().length,3);
  assert.equal(registry.list().filter(plugin=>plugin.source==='installed'&&plugin.available).length,3);
  assert.equal(registry.list().find(plugin=>plugin.id==='workbench.launcher').desktopLauncher,1);
  assert.ok((await call(0,'listDay',day)).some(row=>JSON.parse(row).title==='Synthetic event'));
  assert.deepEqual(JSON.parse(await call(1,'read','')).pinnedViews,[{pluginId:'workbench.calendar',type:'agenda'}]);
  assert.ok((await call(2,'list','open')).some(row=>JSON.parse(row).title==='Synthetic task'));
  console.log('Calendar, Launcher, and Todo independently installed and read their preexisting synthetic data.');
  for(const {id} of specs)installer.remove(installer.removalPlan(id,installer.list().revision));
  installer.close();
  installer=installerModule.openInstaller(options);
  await installer.startup();
  registry.replaceExternal(desktop.installedDescriptors(installer));
  assert.ok(registry.list().every(plugin=>plugin.available&&plugin.source!=='installed'));
  assert.ok((await call(2,'list','open')).some(row=>JSON.parse(row).title==='Synthetic task'));
  console.log('Uninstall restored bundled implementations under the same identities.');
}finally{
  installer?.close();
  registry.close();
  await rm(profile,{recursive:true,force:true});
}
