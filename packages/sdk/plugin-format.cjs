const Ajv=require('ajv');
const semver=require('semver');
const {extname}=require('node:path');
const schema=require('./plugin-manifest.v1.json');

const {hostApiVersion:HOST_API,uiRuntimeVersion:UI_RUNTIME}=require('./runtime.mjs');
const MiB=1024*1024;
const limits=Object.freeze({archive:100*MiB,total:300*MiB,file:50*MiB,metadata:2*MiB,entries:5000,ratio:250,timeout:45000});
const uiMime=Object.freeze({
  '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.json':'application/json',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp',
  '.gif':'image/gif', '.svg':'image/svg+xml', '.ico':'image/x-icon', '.avif':'image/avif',
  '.woff':'font/woff', '.woff2':'font/woff2', '.txt':'text/plain'
});
const validate=new Ajv({ownProperties:true}).compile(schema);

function packagePath(path){
  if(typeof path!=='string'||path.length>240||path!==path.normalize('NFC')||
    path.split('/').some(part=>!part||part==='.'||part==='..'||part.endsWith('.')||part.endsWith(' ')||
      /[\\:%?*"<>|#\p{Cc}\p{Cf}]/u.test(part)))throw Error('插件包文件路径无效');
  return path;
}
function validateManifest(manifest,files,platform){
  if(!validate(manifest))throw Error('插件清单无效：'+validate.errors[0].instancePath+' '+validate.errors[0].message);
  if(!manifest.name.trim()||/^fixture\./.test(manifest.id)||!semver.valid(manifest.version)||
    !semver.validRange(manifest.hostApi)||!semver.satisfies(HOST_API,manifest.hostApi))throw Error('插件标识、版本或宿主 API 不兼容');
  if(platform&&!manifest.platforms.includes(platform))throw Error('插件不支持当前平台');
  const {view,backend,migrate}=manifest.entrypoints;
  const ui=new Set(manifest.uiResources??[]);
  const capabilities=new Set(manifest.requestedCapabilities??[]);
  const unique=(items,key)=>new Set(items.map(key)).size===items.length;
  if(!unique(manifest.views,v=>v.type)||!unique(manifest.jobs??[],j=>j.type)||
    !unique(manifest.services??[],s=>JSON.stringify([s.id,s.version]))||
    !unique(manifest.usesServices??[],s=>JSON.stringify([s.id,s.version])))throw Error('插件贡献重复');
  if(Boolean(view)!==Boolean(manifest.views.length)||Boolean(view)!==Boolean(manifest.uiRuntime)||
    (view&&(!ui.has(view)||!semver.validRange(manifest.uiRuntime)||!semver.satisfies(UI_RUNTIME,manifest.uiRuntime)))||
    (!view&&(ui.size||manifest.styles?.length)))throw Error('插件视图或 UI 运行时不兼容');
  for(const [entry,pattern] of [[view,/^dist\/ui\/.+\.(?:m?js)$/],[backend,/^dist\/node\/.+\.mjs$/],[migrate,/^dist\/node\/.+\.mjs$/]]){
    if(entry&&(!pattern.test(packagePath(entry))||!files.has(entry)))throw Error('插件入口文件无效');
  }
  if(backend&&backend===migrate)throw Error('插件后台和迁移入口必须独立');
  for(const path of ui){
    if(!files.has(packagePath(path))||!/^(?:dist\/ui|assets)\//.test(path)||
      !Object.hasOwn(uiMime,extname(path))||path===backend||path===migrate)throw Error('插件 UI 资源无效');
  }
  if((manifest.styles??[]).some(path=>!ui.has(path)||extname(path)!=='.css'))throw Error('插件样式无效');
  if((manifest.services?.length||manifest.activationEvents?.length||capabilities.has('notifications.show'))&&!backend)
    throw Error('插件后台入口缺失');
  const session=manifest.webSession;
  if(Boolean(session)!==capabilities.has('webSession.use')||session&&(!view||
    (session.requests.length&&!backend)||semver.intersects(manifest.hostApi,'<1.2.0')||
    session.origins.some(origin=>!/^https:\/\//.test(origin)||URL.parse(origin)?.origin!==origin)||
    session.requests.some(route=>!session.origins.includes(route.origin)||
      !/^\/(?:[\w.~-]+\/)*[\w.~-]+\/?$/.test(route.path)||route.path.split('/').some(part=>part==='.'||part==='..'))))
    throw Error('插件网页会话声明无效');
  if(manifest.backgroundMode==='resident'&&(!manifest.description?.trim()||!manifest.activationEvents?.includes('onAppStart')))
    throw Error('常驻后台需要说明用途并声明启动事件');
  if(Boolean(manifest.databaseVersion)!==Boolean(migrate)||Boolean(manifest.databaseVersion)!==Boolean(manifest.backupDatabase))
    throw Error('插件迁移声明无效');
  if((manifest.jobs??[]).some(job=>{
    const dependency=manifest.usesServices?.find(dep=>dep.id===job.service&&dep.version===job.version);
    const local=manifest.services?.find(spec=>spec.id===job.service&&spec.version===job.version);
    return !dependency||(dependency.provider===manifest.id&&(!local||!Object.hasOwn(local.methods,job.method)));
  }))
    throw Error('插件任务需要声明服务版本');
  return manifest;
}
module.exports={HOST_API,UI_RUNTIME,limits,uiMime,packagePath,validateManifest};
