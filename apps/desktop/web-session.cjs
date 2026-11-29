const {createHash}=require('node:crypto');
const {Readable}=require('node:stream');
const {setTimeout:delay}=require('node:timers/promises');

const responseLimit=2*1024*1024;
function parseAllowedUrl(origins,value){
  if(typeof value!=='string'||value.length>4096||/[\\\u0000-\u0020\u007f]/.test(value))throw Error('网页地址无效');
  const url=URL.parse(value);
  if(!url||url.protocol!=='https:'||url.username||url.password||!origins.includes(url.origin))throw Error('网页地址未获授权');
  return url;
}

async function fetchWebSession(scope,fetch,input,signal){
  if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).some(key=>!['url','method','body','requestedWith','referer'].includes(key)))throw Error('网页请求无效');
  const url=parseAllowedUrl(scope.origins,input.url);
  const method=input.method??'GET';
  const allowed=scope.requests.some(route=>route.origin===url.origin&&route.methods.includes(method)&&
    (route.path.endsWith('/')?url.pathname.startsWith(route.path):url.pathname===route.path));
  if(!allowed||url.hash||/%|;/.test(url.pathname)||method==='GET'&&input.body!==undefined||
    method==='POST'&&(typeof input.body!=='string'||Buffer.byteLength(input.body)>65536)||
    input.requestedWith!==undefined&&input.requestedWith!=='XMLHttpRequest')throw Error('网页请求未获授权');
  signal?.throwIfAborted();
  const headers={};
  if(method==='POST')headers['Content-Type']='application/x-www-form-urlencoded; charset=UTF-8';
  if(input.requestedWith)headers['X-Requested-With']=input.requestedWith;
  if(input.referer!==undefined)headers.Referer=parseAllowedUrl(scope.origins,input.referer).href;
  const response=await fetch(url.href,{method,headers,body:input.body,credentials:'include',redirect:'manual',signal});
  const status=response.status;
  const contentType=response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()??'';
  if(status>=300&&status<400||!response.body){
    await response.body?.cancel();
    return {status,contentType:'',body:''};
  }
  const reader=response.body.getReader();
  const chunks=[];
  let bytes=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.byteLength;
      if(bytes>responseLimit)throw Error('网页响应过大');
      chunks.push(value);
    }
    return {status,contentType:contentType.slice(0,120),body:Buffer.concat(chunks,bytes).toString('utf8')};
  }finally{
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

function electronFetch(net,session,url,{method,headers,body,credentials,redirect,signal}){
  return new Promise((resolve,reject)=>{
    const request=net.request({url,method,session,credentials,redirect,cache:'no-store'});
    let incoming;
    const abort=()=>{
      request.abort();
      incoming?.destroy(signal.reason);
      reject(signal.reason);
    };
    const cleanup=()=>signal.removeEventListener('abort',abort);
    signal.addEventListener('abort',abort,{once:true});
    request.on('error',error=>{cleanup();reject(error);});
    request.on('login',(_info,reply)=>reply());
    request.on('redirect',status=>{cleanup();resolve(new Response(null,{status}));});
    request.on('response',response=>{
      incoming=response;
      response.once('end',cleanup);
      response.once('close',cleanup);
      response.once('error',cleanup);
      const status=response.statusCode;
      const rawType=response.headers['content-type'];
      const contentType=Array.isArray(rawType)?rawType[0]:rawType;
      let stream=null;
      if([204,205,304].includes(status))response.resume();
      else{
        const reader=Readable.toWeb(response).getReader();
        stream=new ReadableStream({async pull(controller){
          const {done,value}=await reader.read();
          if(done)controller.close();
          else controller.enqueue(value);
        },async cancel(reason){
          cleanup();
          request.abort();
          await reader.cancel(reason).catch(()=>{});
        }});
      }
      try{resolve(new Response(stream,{
        status,headers:contentType?{'Content-Type':contentType}:{}
      }));}catch(error){cleanup();request.abort();reject(error);}
    });
    for(const [name,value] of Object.entries(headers))request.setHeader(name,value);
    request.end(body);
  });
}

function createWebSessions({BrowserWindow,dialog,net,session,scopeOf}){
  const owners=new Map();
  function canNavigate(id,location){
    try{parseAllowedUrl(scopeOf(id)?.origins??[],location);return true;}catch{return false;}
  }
  function owner(id){
    const scope=scopeOf(id);
    if(!scope)throw Error('网页会话未获授权');
    if(!owners.has(id)){
      const hash=createHash('sha256').update(id).digest('hex');
      const partition=session.fromPartition('persist:plugin-web-'+hash,{cache:false});
      partition.setPermissionCheckHandler(()=>false);
      partition.setPermissionRequestHandler((_contents,_permission,reply)=>reply(false));
      partition.setDevicePermissionHandler(()=>false);
      const entry={partition,requests:new Set(),window:null,clearing:false,navigation:null};
      partition.on('will-download',(event,item,contents)=>{
        const chain=item.getURLChain();
        if(!entry.window||contents!==entry.window.webContents||!chain.length||chain.some(url=>!canNavigate(id,url))){
          event.preventDefault();
          return;
        }
        if(entry.navigation&&chain[0]===entry.navigation.url)entry.navigation.started();
      });
      owners.set(id,entry);
    }
    const entry=owners.get(id);
    if(entry.clearing)throw Error('正在清除网页会话');
    return {entry,scope};
  }
  function suspend(id){
    const entry=owners.get(id);
    if(!entry)return;
    entry.window?.destroy();
    for(const controller of entry.requests)controller.abort();
  }
  return {suspend, suspendAll(){for(const id of owners.keys())suspend(id);},
    async open(id,location){
      const {scope,entry}=owner(id);
      const url=parseAllowedUrl(scope.origins,location);
      let page=entry.window;
      if(!page){
        page=new BrowserWindow({width:1000,height:760,show:false,title:'网页会话',webPreferences:{
          session:entry.partition,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false
        }});
        entry.window=page;
        page.once('closed',()=>{entry.window=null;});
        page.on('page-title-updated',event=>event.preventDefault());
        page.webContents.on('did-navigate',(_event,location)=>{
          if(canNavigate(id,location))page.setTitle(new URL(location).origin);
        });
        page.webContents.on('will-frame-navigate',event=>{if(!canNavigate(id,event.url))event.preventDefault();});
        page.webContents.on('will-redirect',event=>{if(!canNavigate(id,event.url))event.preventDefault();});
        page.webContents.on('will-prevent-unload',event=>{
          if(dialog?.showMessageBoxSync(page,{type:'question',message:'离开当前网页？',
            detail:'网页中的表单可能还有未完成的内容。',buttons:['留在此页','离开网页'],defaultId:0,cancelId:0
          })===1)event.preventDefault();
        });
        page.webContents.setWindowOpenHandler(({url,postBody})=>{
          if(!postBody&&canNavigate(id,url))void page.loadURL(url).catch(()=>{});
          return {action:'deny'};
        });
      }
      const download=Promise.withResolvers();
      const navigation={url:url.href,started:()=>download.resolve(true)};
      entry.navigation=navigation;
      try{await page.loadURL(url.href);}catch(error){
        if(['ERR_ABORTED','ERR_FAILED'].includes(error.code)&&await Promise.race([download.promise,delay(700,false)]))return;
        if(!page.isDestroyed()&&!page.isVisible())page.destroy();
        throw Error('无法打开网页，请检查网络后重试');
      }finally{if(entry.navigation===navigation)entry.navigation=null;}
      if(page.isDestroyed())return;
      page.show();
      page.focus();
    },async request(id,input,signal){
      const {scope,entry}=owner(id);
      if(entry.requests.size>=4)throw Error('网页请求繁忙');
      const controller=new AbortController();
      entry.requests.add(controller);
      try{
        const signals=[controller.signal,AbortSignal.timeout(8000)];
        if(signal)signals.push(signal);
        return await fetchWebSession(scope,(url,options)=>electronFetch(net,entry.partition,url,options),input,AbortSignal.any(signals));
      }finally{entry.requests.delete(controller);}
    },async clear(id){
      const {entry}=owner(id);
      entry.clearing=true;
      try{
        suspend(id);
        await entry.partition.closeAllConnections();
        await entry.partition.clearStorageData();
        await entry.partition.cookies.flushStore();
      }finally{entry.clearing=false;}
    }
  };
}
module.exports={createWebSessions,fetchWebSession};
