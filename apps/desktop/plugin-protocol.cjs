const {open,realpath}=require('node:fs/promises');
const {createHash}=require('node:crypto');
const {constants}=require('node:fs');
const {join,resolve,extname}=require('node:path');
const {seedSource}=require('./renderer-settings.cjs');
const {packagePath,uiMime}=require('../../packages/sdk/plugin-format.cjs');

const rendererUrl='omw://app/index.html';
const mime={...uiMime,'.html':'text/html','.map':'application/json'};
const pathUrl=path=>path.split('/').map(encodeURIComponent).join('/');
function viewDescriptor(pack){
  const {manifest,digest}=pack;
  if(!manifest.entrypoints.view)return null;
  const base='omw://app/plugins/'+[manifest.id,manifest.version,digest].map(encodeURIComponent).join('/')+'/';
  return {id:manifest.id,entry:base+pathUrl(manifest.entrypoints.view),styles:(manifest.styles??[]).map(path=>base+pathUrl(path))};
}
function registerWorkbenchScheme(protocol){
  protocol.registerSchemesAsPrivileged([{scheme:'omw',privileges:{standard:true,secure:true,supportFetchAPI:true,codeCache:true}}]);
}
function handleWorkbenchProtocol(protocol,{renderer,getPlugin,legacySettings={}}){
  const seed=seedSource(legacySettings);
  protocol.handle('omw',async request=>{
    if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405});
    try{
      const url=new URL(request.url);
      if(url.protocol!=='omw:'||url.host!=='app'||url.username||url.password||url.search)throw Error();
      let path=packagePath(decodeURIComponent(url.pathname.slice(1)));
      let root=renderer,expected;
      if(path.startsWith('plugins/')){
        const [,id,version,digest,...segments]=path.split('/');
        path=packagePath(segments.join('/'));
        const plugin=getPlugin(id);
        if(!plugin||plugin.manifest.version!==version||plugin.digest!==digest||
          !plugin.manifest.uiResources?.includes(path))throw Error();
        root=plugin.directory;
        expected=plugin.files.get(path);
        if(!expected)throw Error();
      }else if(path!=='index.html'&&!/^assets\//.test(path))throw Error();
      const extension=extname(path);
      const type=Object.hasOwn(mime,extension)?mime[extension]:undefined;
      if(!type||(expected&&type==='text/html'))throw Error();
      const target=join(root,path);
      if(await realpath(target)!==resolve(await realpath(root),path))throw Error();
      const file=await open(target,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      let body=null;
      try{
        const stat=await file.stat();
        if(!stat.isFile()||(expected&&(stat.nlink!==1||stat.size!==expected.bytes)))throw Error();
        if(request.method==='GET')body=await file.readFile();
      }finally{await file.close();}
      if(body&&seed&&!expected&&path==='assets/initial-appearance.js')body=Buffer.concat([Buffer.from(seed),body]);
      if(body&&expected&&createHash('sha256').update(body).digest('hex')!==expected.sha256)throw Error();
      const headers={'Content-Type':type,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store'};
      if(expected)headers['Content-Security-Policy']="default-src 'none'; sandbox";
      return new Response(body,{headers});
    }catch{return new Response(null,{status:404});}
  });
}
module.exports={rendererUrl,viewDescriptor,registerWorkbenchScheme,handleWorkbenchProtocol};
