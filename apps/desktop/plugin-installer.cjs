const {join}=require('node:path');
const {viewDescriptor}=require('./plugin-protocol.cjs');

const prefix='pluginInstaller.v1:';
const officialSources=Object.freeze(Object.fromEntries(['calendar','launcher','todo'].map(prefix=>
  ['workbench.'+prefix,Object.freeze({repo:'grainrainandy/omw-plugins',prefix})])));
const labels={
  'services.call':'调用声明的插件服务','services.selectFile':'通过系统面板选择单个文件',
  'jobs.submit':'提交后台任务','jobs.submitFile':'选择文件并提交任务','notifications.show':'显示系统通知',
  'launcher.desktop':'选择及打开已授权的应用和文件夹',
  'webSession.use':'打开网页并在独立会话中访问所声明的网站'
};
const capabilityNames=value=>(value??[]).map(cap=>labels[cap]).join('、')||'无';
function registerInstaller({dialog,store,expose,getWindow,requireIdle,jobs,requestRestart,safeMode,unavailable}){
  let dialogOpen=false;
  function exposeMethod(name,handler){
    expose(prefix+name,(input)=>{
      if(!store&&name!=='listInstalled')throw Error('插件安装存储不可用');
      return handler(input);
    });
  }
  function input(fields,request){
    if(!request||typeof request!=='object'||Array.isArray(request)||Object.keys(request).length!==fields.length||
      fields.some(key=>!Object.hasOwn(request,key)))throw Error('安装请求格式无效');
    return request;
  }
  async function native(action){
    if(dialogOpen)throw Error('请先完成当前系统对话框');
    dialogOpen=true;
    try{return await action(getWindow());}finally{dialogOpen=false;}
  }
  async function confirm(win,message,detail,button){
    const {response}=await dialog.showMessageBox(win,{type:'question',message,detail,
      buttons:['取消',button],defaultId:0,cancelId:0});
    return response===1;
  }
  exposeMethod('chooseLocalPackage',()=>native(async win=>{
    const {canceled,filePaths}=await dialog.showOpenDialog(win,{title:'选择插件包',
      filters:[{name:'工作台插件',extensions:['omwplugin']}],properties:['openFile']});
    return canceled||!filePaths.length?null:store.receiveLocal(filePaths[0],{wait:false});
  }));
  exposeMethod('prepareDownload',request=>{
    const {url,requestId}=input(['url','requestId'],request);
    return store.prepareDownload(url,requestId);
  });
  exposeMethod('checkUpdate',request=>store.checkUpdate(input(['pluginId'],request).pluginId));
  exposeMethod('prepareUpdate',request=>{
    const {pluginId,token,requestId}=input(['pluginId','token','requestId'],request);
    return store.prepareUpdate(pluginId,token,requestId);
  });
  exposeMethod('inspectDownloadRequest',request=>store.inspectDownloadRequest(input(['requestId'],request).requestId));
  exposeMethod('inspectOperation',request=>store.inspect(input(['id'],request).id));
  exposeMethod('confirmInstall',request=>native(async win=>{
    const {id,revision}=input(['id','revision'],request);
    const plan=store.inspect(id);
    if(['pendingRestart','active'].includes(plan.phase))return plan;
    if(plan.phase!=='awaitingConfirmation'||plan.revision!==revision||plan.cannotConfirm)
      throw Error('安装计划已更新，请检查后重新确认');
    const plugin=plan.plugin;
    const rollback=plan.kind==='rollback';
    const action=rollback?'回退':plan.previousVersion?'更新':'安装';
    const sourceLabel=source=>source?source.repo+' / '+source.prefix:'未关联更新源';
    const database=plugin.databaseVersion
      ? '数据库版本 '+(plan.previousDatabaseVersion??'尚未安装')+' → '+plugin.databaseVersion+(rollback?'。将检查当前数据版本。':'。升级时保留快照。')
      : '此版本未声明 SQLite 数据库。';
    const detail=['发布者（插件声明） '+plugin.publisher,
      '插件 '+plugin.id+'，版本 '+(plan.previousVersion?plan.previousVersion+' → ':'')+plugin.version,
      '来源 '+(plan.source.host??(rollback?'已保留的包':'所选本地文件')),
      ...(plan.updateSourceChanged?[
        '更新源 '+sourceLabel(plan.previousUpdateSource)+' → '+sourceLabel(plan.updateSource),
        '此版本会接管同一插件的窗格和本地数据。'
      ]:plan.updateSource?['更新源 '+sourceLabel(plan.updateSource)]:[]),
      '能力 '+capabilityNames(plugin.requestedCapabilities),
      ...(plugin.webSession?['网页会话 '+plugin.webSession.origins.join('、')]:[]),
      ...(plan.previousVersion?['新增能力 '+capabilityNames(plan.addedCapabilities)]:[]),
      '后台 '+(plugin.backgroundMode==='resident'?'常驻并在启动时运行':plugin.activationEvents?.includes('onAppStart')?'启动时及按需运行':plugin.entrypoints.backend?'按需运行':'没有后台入口'),
      database,'SHA-256 '+plan.digest,
      plan.blocker?'等待必需服务：'+plan.blocker:'重启工作台后生效。'].join('\n\n');
    if(plan.updateSourceChanged){
      const transition=sourceLabel(plan.previousUpdateSource)+' → '+sourceLabel(plan.updateSource);
      if(!await confirm(win,'更换「'+plugin.name+'」的更新源？',transition+'\n\n此版本会接管同一插件的窗格和本地数据。','确认更换更新源'))return null;
    }
    return await confirm(win,action+'「'+plugin.name+'」？',detail,'确认'+action)?store.confirm(id,revision,{confirmSourceChange:plan.updateSourceChanged}):null;
  }));
  exposeMethod('cancelOperation',request=>store.cancelOperation(input(['id'],request).id));
  exposeMethod('requestRemoval',request=>native(async win=>{
    const {pluginId,revision}=input(['pluginId','revision'],request);
    const plan=store.removalPlan(pluginId,revision);
    const countJobs=()=>jobs().filter(job=>job.owner===pluginId&&['running','cancel_requested'].includes(job.status)).length;
    const detail=['重启后移除版本 '+plan.version+(plan.fallback?'，恢复随包版本。':'。')+'保留 '+plan.instances+' 个工作区视图的配置及恢复状态、插件数据和任务记录。',
      ...(plan.affected.length?['这些插件可能不可用：'+plan.affected.join('、')]:[]),
      ...(countJobs()?['此插件仍有任务在运行，任务结束后才能重启。']:[])].join('\n\n');
    return await confirm(win,'卸载「'+plan.name+'」？',detail,'安排卸载')?store.remove(plan):null;
  }));
  exposeMethod('cancelPending',request=>native(async win=>{
    const {pluginId,revision}=input(['pluginId','revision'],request);
    const entry=store.list().installed.find(item=>item.id===pluginId&&item.pendingKind);
    if(!entry)throw Error('没有待生效操作');
    return await confirm(win,'取消「'+entry.name+'」的待生效操作？','取消后，重启时将保留当前插件状态。','取消待生效操作')
      ?store.cancelPending(pluginId,revision):null;
  }));
  exposeMethod('prepareRollback',request=>{
    const {pluginId,revision}=input(['pluginId','revision'],request);
    return store.prepareRollback(pluginId,revision);
  });
  exposeMethod('listInstalled',()=>store?{...store.list(),safeMode}:{revision:0,installed:[],operations:[],safeMode,error:unavailable});
  exposeMethod('requestRestart',()=>native(async win=>{
    if(!store.list().installed.some(item=>item.pendingKind))throw Error('没有待重启的插件操作');
    requireIdle('重启');
    if(!await confirm(win,safeMode?'退出安全模式并重启？':'重启工作台？','重启时检查并应用待生效的插件操作。','重启工作台'))return false;
    requireIdle('重启');
    requestRestart();
    return true;
  }));
}
function installedDescriptors(store){
  return (store?.active()??[]).map(pack=>({...pack.manifest,folder:pack.manifest.id,source:'installed',
    backend:pack.manifest.entrypoints.backend?join(pack.directory,pack.manifest.entrypoints.backend):undefined,
    notifications:pack.manifest.requestedCapabilities?.includes('notifications.show')===true,
    desktopLauncher:pack.manifest.requestedCapabilities?.includes('launcher.desktop')?1:undefined,
    externalView:viewDescriptor(pack),startupIssue:pack.startupIssue}));
}
module.exports={registerInstaller,installedDescriptors,officialSources};
