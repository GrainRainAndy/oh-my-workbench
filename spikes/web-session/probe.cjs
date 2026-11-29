const assert=require('node:assert/strict');
const {X509Certificate}=require('node:crypto');
const {once}=require('node:events');
const {createServer}=require('node:https');
const {readFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {app,BrowserWindow,net,protocol,session,utilityProcess}=require('electron');

const directory=process.env.OMW_WEB_SESSION_DIRECTORY;
const phase=process.env.OMW_WEB_SESSION_PHASE;
const source=process.env.OMW_WEB_SESSION_SOURCE;
const pluginPath=process.env.OMW_WEB_SESSION_PLUGIN;
const load=path=>require(join(source,path));
const rendererDirectory=join(source,'apps/desktop/dist');
app.setPath('userData',join(directory,'profile'));
app.on('window-all-closed',()=>{});
if(phase==='host'&&pluginPath)load('apps/desktop/plugin-protocol.cjs').registerWorkbenchScheme(protocol);

const cert=readFileSync(join(directory,'test.crt'));
const fingerprint=new X509Certificate(cert).fingerprint256;
let unscopedRequests=0;
const server=createServer({cert,key:readFileSync(join(directory,'test.key'))},(request,response)=>{
  if(request.url==='/login'){
    response.setHeader('Set-Cookie',[
      'durable=fixture; Secure; HttpOnly; Path=/; Max-Age=3600; SameSite=Lax',
      'transient=fixture; Secure; HttpOnly; Path=/; SameSite=Lax'
    ]);
    response.setHeader('Content-Type','text/html; charset=utf-8');
    response.end('<!doctype html><title>Session fixture</title>');
    return;
  }
  if(request.url==='/state'){
    const cookies=request.headers.cookie?.split(/;\s*/)??[];
    response.setHeader('Content-Type','application/json');
    response.end(JSON.stringify({durable:cookies.includes('durable=fixture'),transient:cookies.includes('transient=fixture')}));
    return;
  }
  if(request.url==='/redirect'){
    response.writeHead(302,{Location:'/unscoped'}).end();
    return;
  }
  if(request.url==='/download'){
    response.setHeader('Content-Disposition','attachment; filename="probe.txt"');
    response.setHeader('Content-Type','application/octet-stream');
    response.end('session download fixture');
    return;
  }
  if(request.url==='/slow-headers')return;
  if(request.url==='/slow-body'){
    response.setHeader('Content-Type','text/plain');
    response.write('initial bytes');
    return;
  }
  if(request.url==='/unscoped')unscopedRequests++;
  response.writeHead(404).end();
});

function trustFixture(browserSession){
  browserSession.setCertificateVerifyProc(({hostname,certificate},reply)=>{
    const match=hostname==='127.0.0.1'&&new X509Certificate(certificate.data).fingerprint256===fingerprint;
    reply(match?0:-3);
  });
}

async function verifyHost(origin){
  const {createServices}=load('packages/host-core/src/runtime/services.cjs');
  const {createWebSessions}=load('apps/desktop/web-session.cjs');
  const id='probe.provider',foreign='probe.foreign',name='probe.web';
  const spec={id:name,version:'1.0.0',methods:{read:{input:'string',output:'string'}}};
  const provider={id,enabled:true,services:[spec],usesServices:[spec],requestedCapabilities:['webSession.use']};
  const consumer={id:foreign,enabled:true,usesServices:[spec]};
  const scope={origins:[origin],requests:['/state','/redirect','/slow-headers','/slow-body'].map(path=>({origin,path,methods:['GET']}))};
  class OffscreenWindow extends BrowserWindow{
    constructor(options){super({...options,focusable:false,webPreferences:{...options.webPreferences,offscreen:true}});}
    show(){assert.equal(this.isVisible(),false);assert.equal(this.getTitle(),origin);}
    focus(){assert.equal(this.isFocused(),false);}
  }
  const saved=join(directory,'synthetic-download.txt');
  const download=Promise.withResolvers();
  const web=createWebSessions({BrowserWindow:OffscreenWindow,net,session:{fromPartition(name,options){
    const partition=session.fromPartition(name,options);
    trustFixture(partition);
    partition.on('will-download',(_event,item)=>{
      item.setSavePath(saved);
      item.once('done',(_event,status)=>download.resolve(status));
    });
    return partition;
  }},scopeOf:owner=>owner===id?scope:null});
  const backend=join(directory,'probe-backend.mjs');
  writeFileSync(backend,'export async function call(_service,_method,url,context){return JSON.stringify(await context.requestWebSession({url}));}');
  const services=createServices({plugins:{list:()=>[provider,consumer]},
    requestWebSession:(owner,input,signal)=>web.request(owner,input,signal),
    fork:()=>utilityProcess.fork(join(source,'apps/desktop/service-worker.cjs'),[backend,directory])});
  const call=url=>services.call(foreign,{service:name,version:'1.0.0',method:'read',input:origin+url}).then(JSON.parse);
  try{
    await assert.rejects(web.open(foreign,origin+'/login'),/未获授权/);
    await web.open(id,origin+'/login');
    const state=await call('/state');
    assert.equal(state.contentType,'application/json');
    assert.deepEqual(JSON.parse(state.body),{durable:true,transient:true});
    await web.open(id,origin+'/download');
    assert.equal(await download.promise,'completed');
    assert.equal(readFileSync(saved,'utf8'),'session download fixture');
    for(const path of ['/slow-headers','/slow-body']){
      await assert.rejects(web.request(id,{url:origin+path},AbortSignal.timeout(200)),{name:'TimeoutError'});
    }
    assert.deepEqual(await call('/redirect'),{status:302,body:'',contentType:''});
    await assert.rejects(call('/unscoped'),/服务调用失败/);
    assert.equal(unscopedRequests,0);
    await web.clear(id);
    assert.deepEqual(JSON.parse((await call('/state')).body),{durable:false,transient:false});
  }finally{
    web.suspendAll();
    await services.disable(id);
    services.close();
  }
}

async function verifyPackage(){
  const {openInstaller}=load('packages/host-core/src/installer/registry.cjs');
  const {rendererUrl,viewDescriptor,handleWorkbenchProtocol}=load('apps/desktop/plugin-protocol.cjs');
  const installer=openInstaller({profile:join(directory,'installed')});
  let page;
  try{
    const pending=await installer.receiveLocal(pluginPath);
    assert.equal(pending.phase,'awaitingConfirmation',pending.reason);
    assert.equal((await installer.confirm(pending.id,pending.revision)).phase,'pendingRestart');
    await installer.startup();
    const pack=installer.active().find(item=>item.manifest.id===pending.plugin.id);
    assert.ok(pack);
    assert.ok(pack.manifest.requestedCapabilities.includes('webSession.use'));
    const backend=await import(require('node:url').pathToFileURL(join(pack.directory,pack.manifest.entrypoints.backend)).href);
    const services=pack.manifest.services[0];
    assert.deepEqual(JSON.parse(await backend.call(services.id,'terms','',{
      requestWebSession:async()=>({status:302,body:'',contentType:''})
    })),{error:'sign-in'});
    const assignmentDetails=JSON.parse(await backend.call(services.id,'assignmentDetail',['course-a','assignment','base-a'],{
      requestWebSession:async request=>({status:200,contentType:'text/html',body:new URL(request.url).pathname.endsWith('/viewCj')?
        '<div class="list calendar clearfix"><div class="fl right"><div class="c55"><p>阅读第一章。</p><p>写出解题过程。</p></div></div></div>'+
        '<div class="list fujian clearfix"><a href="/b/wlxt/kczy/zy/student/downloadFile/course-a/sample">作业参考.pdf</a></div>':
        '<a href="/fixture?_csrf=fixture-token">课程</a>'})
    }));
    assert.equal(assignmentDetails.description,'阅读第一章。\n\n写出解题过程。');
    assert.equal(assignmentDetails.attachments.length,1);
    assert.ok(pack.manifest.webSession.requests.some(item=>item.path.endsWith('/viewCj')&&item.methods.includes('GET')));

    const descriptor=viewDescriptor(pack);
    handleWorkbenchProtocol(session.defaultSession.protocol,{renderer:rendererDirectory,getPlugin:id=>id===descriptor.id?pack:null});
    page=new BrowserWindow({width:320,height:460,show:false,focusable:false,webPreferences:{
      offscreen:true,sandbox:true,nodeIntegration:false,contextIsolation:true
    }});
    await page.loadURL(rendererUrl);
    const outcome=await page.webContents.executeJavaScript(`(async()=>{
      const React=(await import('react')).default;
      const {createRoot}=await import('react-dom/client');
      const view=${JSON.stringify(descriptor)};
      const {default:Component}=await import(view.entry);
      const parent=document.createElement('div');
      parent.dataset.pluginView=view.id;
      parent.style.height='95vh';
      document.body.replaceChildren(parent);
      for(const href of view.styles){
        const style=document.createElement('link');
        style.rel='stylesheet';style.href=href;
        const loaded=new Promise((resolve,reject)=>{style.onload=resolve;style.onerror=reject;});
        document.head.append(style);await loaded;
      }
      const calls=[],opens=[];
      const courses=[{id:'course-a',title:'数字逻辑与处理器设计专题',teacher:'王老师',pending:1},
        {id:'course-b',title:'数据库系统导论',teacher:'陈老师',pending:1},
        {id:'course-c',title:'学术写作',teacher:'李老师',pending:2},
        {id:'course-d',title:'线性代数与几何',teacher:'赵老师',pending:0}];
      const assignments={
        'course-a':{items:[{id:'assignment',baseId:'base-a',title:'第一次作业',due:'2026-12-08 12:00',status:'open'}]},
        'course-b':{items:[{id:'lab',title:'数据库实验',due:'2026-12-06 16:00',status:'open'}]},
        'course-c':{error:'request',stage:'assignments',status:400},
        'course-d':{items:[]}
      };
      const rows={terms:['2026-2027-1'],files:[{id:'file',title:'课程讲义'}],meetings:['星期五第2节，六教']};
      const root=createRoot(parent);
      root.render(React.createElement(Component,{services:{call:async(_id,_version,method,input)=>{
        calls.push([method,input]);
        if(method==='assignmentDetail')return JSON.stringify(${JSON.stringify(assignmentDetails)});
        if(method==='assignments')return JSON.stringify({...assignments[input[0]],next:null});
        if(method==='courses')return JSON.stringify(input[1]==='0'?{items:courses.slice(0,2),next:2}:{items:courses.slice(2),next:null});
        return JSON.stringify({items:rows[method],next:null});
      }},webSession:{open:async url=>opens.push(url),clear:async()=>{}}}));
      const wait=async test=>{
        for(let count=0;count<100;count++){
          if(test())return;
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        throw Error('Campus view did not update');
      };
      const click=async label=>{
        const button=()=>Array.from(parent.querySelectorAll('button')).find(label instanceof Function?label:item=>item.textContent===label);
        await wait(()=>button()&&!button().disabled);
        button().click();
      };
      await wait(()=>parent.querySelectorAll('.thu-course-tile').length===4);
      const narrowFits=parent.querySelector('.thu-campus').scrollWidth<=parent.clientWidth;
      const search=parent.querySelector('input[type=search]');
      const setSearch=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      setSearch.call(search,'数据库');
      search.dispatchEvent(new Event('input',{bubbles:true}));
      await wait(()=>parent.querySelectorAll('.thu-course-tile').length===1);
      setSearch.call(search,'');
      search.dispatchEvent(new Event('input',{bubbles:true}));
      await wait(()=>parent.querySelectorAll('.thu-course-tile').length===4);

      await click('全部作业');
      await wait(()=>parent.textContent.includes('读取失败的课程'));
      await wait(()=>parent.textContent.includes('第一次作业')&&parent.textContent.includes('数据库实验'));
      const ranked=Array.from(parent.querySelectorAll('.thu-assignment-row strong'),item=>item.textContent);
      const requestError=parent.textContent.includes('学堂拒绝了作业请求（HTTP 400）');
      const inlineActions=Array.from(parent.querySelectorAll('.thu-data-list button'),button=>button.className);
      const assignmentRow=()=>Array.from(parent.querySelectorAll('button.thu-assignment-row')).find(button=>button.textContent.includes('第一次作业'));
      const returnTarget=assignmentRow();
      await click(button=>button===returnTarget);
      await wait(()=>parent.querySelector('.thu-assignment-page')?.textContent.includes('写出解题过程。'));
      const detailFocus=parent.querySelector('.thu-assignment-page h3')===document.activeElement;
      const openedExternalOnRowClick=opens.length>0;
      await click('刷新');
      await wait(()=>calls.filter(([method])=>method==='assignmentDetail').length===2&&
        parent.querySelector('.thu-assignment-page')?.textContent.includes('写出解题过程。'));
      await click(button=>button.getAttribute('aria-label')==='下载附件 作业参考.pdf');
      await wait(()=>opens.length===1);
      await click('打开学堂提交页');
      await wait(()=>opens.length===2);
      parent.querySelector('.thu-assignment-page h3').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      await wait(()=>!parent.querySelector('.thu-assignment-page')&&document.activeElement===returnTarget);
      const listStateRestored=parent.querySelector('.thu-sections button[aria-pressed=true]')?.textContent==='全部作业';
      await click('课程');
      await click(button=>button.matches('.thu-course-tile')&&button.textContent.includes('数字逻辑'));
      await wait(()=>parent.textContent.includes('星期五第2节'));
      await click('作业');
      await wait(()=>assignmentRow());
      const courseAssignment=assignmentRow();
      await click(button=>button===courseAssignment);
      await wait(()=>parent.querySelector('.thu-assignment-page')?.textContent.includes('作业参考.pdf'));
      await click(button=>button.classList.contains('thu-back'));
      await wait(()=>!parent.querySelector('.thu-assignment-page'));
      const courseStateRestored=parent.querySelector('.thu-course-detail [aria-pressed=true]')?.textContent==='作业';
      await click('课件');
      await wait(()=>parent.textContent.includes('课程讲义'));
      await click('预览');
      await wait(()=>opens.length===3);
      await click('下载');
      await wait(()=>opens.length===4);
      const directoryRetained=parent.querySelectorAll('.thu-course-tile').length===4;
      await click('关闭详情');
      await wait(()=>!parent.querySelector('.thu-course-detail'));
      return {calls,opens,narrowFits,ranked,requestError,directoryRetained,inlineActions,detailFocus,
        openedExternalOnRowClick,listStateRestored,courseStateRestored};
    })()`);
    assert.deepEqual(outcome.calls.filter(([method])=>method==='courses').map(([,input])=>input[1]),['0','2']);
    assert.deepEqual(outcome.calls.filter(([method])=>method==='assignments').map(([,input])=>input[0]).sort(),
      ['course-a','course-a','course-b','course-c','course-d']);
    assert.deepEqual(outcome.calls.filter(([method])=>method==='assignmentDetail').map(([,input])=>input),
      [['course-a','assignment','base-a'],['course-a','assignment','base-a'],['course-a','assignment','base-a']]);
    assert.deepEqual(outcome.ranked,['数据库实验','第一次作业']);
    assert.equal(outcome.requestError,true);
    assert.equal(outcome.directoryRetained,true);
    assert.deepEqual(outcome.inlineActions,['thu-assignment-row','thu-assignment-row']);
    assert.equal(outcome.detailFocus,true);
    assert.equal(outcome.openedExternalOnRowClick,false);
    assert.equal(outcome.listStateRestored,true);
    assert.equal(outcome.courseStateRestored,true);
    assert.match(outcome.opens[0],/\/downloadFile\/course-a\/sample$/);
    assert.match(outcome.opens[1],/\/tijiao\?.*xszyid=assignment/);
    assert.match(outcome.opens[2],/\/beforePlay\?wjid=file&mk=mk_kcwj/);
    assert.match(outcome.opens[3],/\/downloadFile\?sfgk=0&wjid=file/);
    assert.equal(outcome.narrowFits,true);
    page.setContentSize(960,680);
    const wide=await page.webContents.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const list=document.querySelector('.thu-course-grid');
      resolve({columns:getComputedStyle(list).gridTemplateColumns.split(' ').length,
        fits:document.querySelector('.thu-campus').scrollWidth<=document.querySelector('.thu-campus').clientWidth});
    })))`);
    assert.ok(wide.columns>=3);
    assert.equal(wide.fits,true);
    if(process.env.OMW_THU_CAPTURE)writeFileSync(process.env.OMW_THU_CAPTURE,(await page.capturePage()).toPNG());
    console.log(JSON.stringify({plugin:descriptor.id,installation:true,offscreenView:true}));
  }finally{page?.destroy();installer.close();}
}

app.whenReady().then(async()=>{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin=`https://127.0.0.1:${server.address().port}`;
  const browserSession=session.fromPartition('persist:probe-owner',{cache:false});
  const unrelated=session.fromPartition('persist:probe-other',{cache:false});
  for(const candidate of [browserSession,unrelated,session.defaultSession])trustFixture(candidate);
  async function state(candidate){
    const response=await candidate.fetch(origin+'/state',{credentials:'include',redirect:'error'});
    assert.equal(response.status,200);
    return response.json();
  }
  const signedOut={durable:false,transient:false};
  if(phase==='login'){
    assert.deepEqual(await state(browserSession),signedOut);
    const page=new BrowserWindow({show:false,focusable:false,webPreferences:{
      session:browserSession,offscreen:true,sandbox:true,nodeIntegration:false,contextIsolation:true
    }});
    try{
      await page.loadURL(origin+'/login');
      assert.equal(page.isVisible(),false);
      assert.equal(page.isFocused(),false);
      assert.deepEqual(await page.webContents.executeJavaScript('[typeof require,typeof process,document.cookie]'),[
        'undefined','undefined',''
      ]);
      assert.deepEqual(await state(browserSession),{durable:true,transient:true});
      assert.deepEqual(await state(unrelated),signedOut);
      assert.deepEqual(await state(session.defaultSession),signedOut);
    }finally{page.destroy();}
    assert.deepEqual(await state(browserSession),{durable:true,transient:true});
  }else if(phase==='reopen'){
    const restored=await state(browserSession);
    assert.equal(restored.durable,true);
    console.log(JSON.stringify({sessionCookieRestored:restored.transient}));
    await browserSession.clearStorageData();
    assert.deepEqual(await state(browserSession),signedOut);
  }else if(phase==='host'){
    await verifyHost(origin);
    if(pluginPath)await verifyPackage();
  }else{
    assert.equal(phase,'signed-out');
    assert.deepEqual(await state(browserSession),signedOut);
  }
  await browserSession.cookies.flushStore();
  assert.equal(BrowserWindow.getAllWindows().length,0);
  console.log(JSON.stringify({phase,electron:process.versions.electron,ok:true}));
}).then(()=>app.quit(),error=>{console.error(error);app.exit(1);});
