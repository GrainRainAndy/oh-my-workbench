const assert=require('node:assert/strict');
const {app,BrowserWindow,protocol,session,utilityProcess}=require('electron');
const {join}=require('node:path');
const {readFile}=require('node:fs/promises');
const {setTimeout:delay}=require('node:timers/promises');
const release=process.env.OMW_PROBE_RELEASE;
const temp=process.env.OMW_PROBE_DIRECTORY;
const load=file=>require(join(release,file));
const {openInstaller}=load('packages/host-core/src/installer/registry.cjs');
const {openPlugins}=load('packages/host-core/src/runtime/plugins.cjs');
const {installedDescriptors}=load('apps/desktop/plugin-installer.cjs');
const {readLegacySettings}=load('apps/desktop/renderer-settings.cjs');
const {rendererUrl,viewDescriptor,registerWorkbenchScheme,handleWorkbenchProtocol}=load('apps/desktop/plugin-protocol.cjs');
const {createServices}=load('packages/host-core/src/runtime/services.cjs');
const {openJobs}=load('packages/host-core/src/jobs/registry.cjs');
app.setPath('userData',temp);
app.on('window-all-closed',()=>{});
registerWorkbenchScheme(protocol);
let services,jobs,window,installer,registry;
app.whenReady().then(async()=>{
  const renderer=join(release,'apps/desktop/dist');
  const oldPage=join(renderer,'index.html');
  const hiddenWindow=()=>new BrowserWindow({show:false,focusable:false,
    webPreferences:{offscreen:true,sandbox:true,nodeIntegration:false,contextIsolation:true}});
  const old=hiddenWindow();
  await old.loadFile(oldPage);
  await old.webContents.executeJavaScript(`
    localStorage.setItem('workbench.appearance','dark');
    localStorage.setItem('workbench.sidebarHidden','true');
    localStorage.setItem('workbench.sidebarWidth','240');
    localStorage.setItem('workbench.recentWorkspace','original-workspace');
  `);
  assert.equal(await old.webContents.executeJavaScript("localStorage.getItem('workbench.appearance')"),'dark');
  session.defaultSession.flushStorageData();
  old.destroy();
  const legacySettings=await readLegacySettings({BrowserWindow,profile:temp,page:oldPage});
  assert.equal(legacySettings['workbench.appearance'],'dark');
  assert.equal(legacySettings['workbench.sidebarWidth'],'240');

  registry=openPlugins(join(release,'plugins'),join(temp,'bundled.sqlite'));
  const options={profile:temp,bundled:()=>registry.bundled()};
  installer=openInstaller(options);
  for(const fixture of ['scratchpad','pure-view','pure-backend']){
    const plan=await installer.receiveLocal(join(temp,fixture+'.omwplugin'));
    assert.equal(plan.phase,'awaitingConfirmation',plan.reason);
    if(fixture==='scratchpad')assert.match(plan.blocker,/personal.format/);
    const pending=await installer.confirm(plan.id,plan.revision);
    assert.equal(pending.phase,'pendingRestart');
  }
  assert.equal(installer.active().length,0);
  installer.close();
  installer=openInstaller(options);
  await installer.startup();
  const packs=new Map(installer.active().map(pack=>[pack.manifest.id,pack]));
  assert.equal(packs.size,3);
  registry.replaceExternal(installedDescriptors(installer));
  handleWorkbenchProtocol(session.defaultSession.protocol,{renderer,legacySettings,getPlugin:id=>packs.get(id)});
  window=hiddenWindow();
  await window.loadURL(rendererUrl);
  assert.deepEqual(await window.webContents.executeJavaScript(`[
    document.documentElement.dataset.appearance,localStorage.getItem('workbench.sidebarHidden'),
    localStorage.getItem('workbench.sidebarWidth'),localStorage.getItem('workbench.recentWorkspace')
  ]`),['dark','true','240','original-workspace']);
  services=createServices({plugins:registry,fork(id){
    const directory=installer.dataDirectory(id);
    require('node:fs').mkdirSync(directory,{recursive:true});
    return utilityProcess.fork(join(release,'apps/desktop/service-worker.cjs'),
      [registry.backend(id),directory]);
  }});
  const caller='personal.scratchpad';
  const call=(service,method,input)=>services.call(caller,{service,version:'1.0.0',method,input});
  assert.equal(await call('personal.format','format','independent'),'INDEPENDENT');
  assert.equal(await call('personal.scratch','append','INDEPENDENT'),'INDEPENDENT');
  jobs=openJobs(join(temp,'probe-jobs.sqlite'),{execute:(owner,job,input,signal,progress)=>
    services.call(owner,{...job,input},signal,progress)});
  const definition=packs.get(caller).manifest.jobs[0];
  const job=jobs.submit(caller,definition,'export',[]);
  for(let attempt=0;attempt<100&&jobs.list()[0].status==='running';attempt++)await delay(20);
  assert.equal(jobs.list().find(row=>row.id===job.id).result,'INDEPENDENT');

  const view=viewDescriptor(packs.get('personal.view'));
  const scratch=viewDescriptor(packs.get(caller));
  const backend=join('dist','node','backend.mjs');
  const outcome=await window.webContents.executeJavaScript(`(async()=>{
    const view=${JSON.stringify(view)}, scratch=${JSON.stringify(scratch)};
    const React=(await import('react')).default;
    const {createRoot}=await import('react-dom/client');
    const {default:Probe}=await import(view.entry);
    const container=document.createElement('div');
    document.body.append(container);
    container.dataset.pluginView=view.id;
    const style=document.createElement('link');
    style.rel='stylesheet';style.href=view.styles[0];
    const ready=new Promise((resolve,reject)=>{style.onload=resolve;style.onerror=reject;});
    document.head.append(style);await ready;
    const root=createRoot(container);
    root.render(React.createElement(React.Fragment,null,React.createElement(Probe),React.createElement(Probe)));
    async function wait(test){
      for(let attempt=0;attempt<100;attempt++){
        if(test())return;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      throw Error('Renderer probe timed out: '+test);
    }
    await wait(()=>container.querySelectorAll('.plugin-probe').length===2);
    await wait(()=>container.textContent.includes('dynamic plugin chunk')&&container.querySelector('img').naturalWidth);
    container.querySelector('button').click();
    await wait(()=>container.querySelector('button').textContent==='1');
    const first=container.querySelector('.plugin-probe');
    const padding=getComputedStyle(first).paddingLeft;
    const dark=getComputedStyle(first).color;
    document.documentElement.dataset.appearance='light';
    const light=getComputedStyle(first).color;
    const counts=[...container.querySelectorAll('button')].map(button=>button.textContent);
    const unavailable=await fetch(new URL('../'+${JSON.stringify(backend.replace('dist/',''))},scratch.entry)).then(r=>r.status);
    const {default:Mixed}=await import(scratch.entry);
    const bundled=await Promise.all([...document.querySelectorAll('link[rel=modulepreload]')].map(link=>import(link.href)));
    root.unmount();
    return {counts,padding,themeChanged:light!==dark,unavailable,mixed:typeof Mixed,bundled:bundled.length};
  })()`);
  assert.deepEqual(outcome.counts,['1','0']);
  assert.equal(outcome.padding,'13px');
  assert.equal(outcome.themeChanged,true);
  assert.equal(outcome.unavailable,404);
  assert.equal(outcome.mixed,'function');
  assert.ok(outcome.bundled>0);
  console.log('Offline installation, restart registration, legacy preferences, shared Hooks, CSS, theme, assets, SQLite and utility-process Job passed.');
  jobs.close();services.close();installer.close();registry.close();window.destroy();app.exit(0);
}).catch(error=>{console.error(error);jobs?.close();services?.close();installer?.close();registry?.close();window?.destroy();app.exit(1);});
