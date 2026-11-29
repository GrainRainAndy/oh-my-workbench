import React,{useLayoutEffect,useRef,useState} from 'react';
import {gt,valid} from 'semver';
import {ViewIcon} from '../../../packages/ui-kit/src/index.jsx';

const labels={
  receiving:'正在接收插件包',validating:'正在校验插件包与兼容性',awaitingConfirmation:'待确认',
  committing:'正在保存安装记录',pendingRestart:'待重启',applying:'正在应用安装计划',
  active:'安装已生效',removed:'已卸载',failed:'安装未完成',cancelled:'已取消安装',unknown:'结果待核对'
};
const unfinished=new Set(['receiving','validating','awaitingConfirmation','committing','pendingRestart','applying','unknown']);
const cancellable=new Set(['receiving','validating','awaitingConfirmation']);
export const unfinishedInstallation=operation=>!operation.duplicate&&unfinished.has(operation.phase);

function OperationSummary({operation,plugins}){
  const plugin=operation.plugin;
  if(!plugin)return null;
  const {updateSource,previousUpdateSource,updateSourceChanged}=operation;
  const current=operation.previousVersion??plugins.find(item=>item.id===plugin.id)?.version;
  const update=valid(current)&&valid(plugin.version)&&gt(plugin.version,current);
  return <>
    <h3>{operation.kind==='rollback'?'回退':update?'更新':'安装'} {plugin.name}</h3>
    <dl className="installation-details">
      <div><dt>插件 ID</dt><dd>{plugin.id}</dd></div>
      <div><dt>版本</dt><dd>{current&&current!==plugin.version?current+' → ':''}{plugin.version}</dd></div>
      {plugin.publisher&&<div><dt>发布者（插件声明）</dt><dd>{plugin.publisher}</dd></div>}
      {operation.source?.host&&<div><dt>下载主机</dt><dd>{operation.source.host}</dd></div>}
      {updateSourceChanged&&<div><dt>原更新源</dt><dd>{previousUpdateSource
        ?previousUpdateSource.repo+' · '+previousUpdateSource.prefix:'未关联更新源'}</dd></div>}
      {(updateSource||updateSourceChanged)&&<div><dt>{updateSourceChanged?'新更新源':'更新源'}</dt><dd>{updateSource
        ?updateSource.repo+' · '+updateSource.prefix:'未关联更新源'}</dd></div>}
      <div><dt>兼容性</dt><dd>{operation.blocker??'包格式与宿主兼容性检查已通过'}</dd></div>
      <div><dt>请求的能力</dt><dd>{plugin.requestedCapabilities?.join('、')||'无'}</dd></div>
      {operation.addedCapabilities?.length>0&&<div><dt>新增能力</dt><dd>{operation.addedCapabilities.join('、')}</dd></div>}
      <div><dt>后台行为</dt><dd>{plugin.backgroundMode==='resident'?'常驻后台':plugin.activationEvents?.includes('onAppStart')?'启动时运行':plugin.entrypoints?.backend?'按需运行':'无后台入口'}</dd></div>
      {plugin.databaseVersion&&<div><dt>数据版本</dt><dd>{operation.previousDatabaseVersion?operation.previousDatabaseVersion+' → ':''}{plugin.databaseVersion}</dd></div>}
    </dl>
    {updateSourceChanged&&<p id="install-source-change">{updateSource
      ?'重启后，手动检查此插件的更新将使用新来源。':'重启后将取消关联，无法直接检查此插件的更新。'}</p>}
    {update&&<p className="installation-notes">{operation.releaseNotes||'作者未提供更新说明'}</p>}
  </>;
}

export default function PluginInstaller({installer,plugins,open,onClose,taskId,selectTask,beforeRestart,trigger,fallbackTrigger,onRetryUpdate}){
  const {api,state,url,setUrl,busy,error,unknown,run,download,reconcile}=installer;
  const dialog=useRef(null);
  const [confirmCancellation,setConfirmCancellation]=useState(null);
  const operations=state?.operations??[];
  const operation=operations.find(item=>item.id===taskId);
  const phase=operation?.phase;
  const otherTask=operations.some(item=>item.id!==taskId&&unfinishedInstallation(item));
  const source=taskId===null||phase==='cancelled';
  const history=taskId==='history'||source&&otherTask;
  const view=taskId==='history'?'history':unknown||phase==='unknown'?'unknown':history?'history':source?'source':phase??'loading';
  const confirmCancel=confirmCancellation===operation?.id&&cancellable.has(phase);

  useLayoutEffect(()=>{
    if(!open)return;
    const element=dialog.current;
    element.showModal();
    return ()=>{
      if(element.open)element.close();
      const target=trigger.current;
      (target?.isConnected&&!target.disabled?target:fallbackTrigger.current)?.focus({preventScroll:true});
    };
  },[open,trigger,fallbackTrigger]);
  useLayoutEffect(()=>{
    if(!open)return;
    const element=dialog.current;
    const target=view==='source'?element.querySelector('#plugin-asset-url'):element.querySelector('[data-task-focus]');
    if(target&&!target.disabled)target.focus({preventScroll:true});
    else element.querySelector('.install-close')?.focus({preventScroll:true});
  },[open,view,taskId]);
  useLayoutEffect(()=>{
    if(confirmCancel)dialog.current.querySelector('#keep-install-operation')?.focus({preventScroll:true});
  },[confirmCancel]);

  const ready=Boolean(api&&state&&!state.error);
  async function choosePackage(){
    if(otherTask||unknown)return;
    const result=await run(api=>api.chooseLocalPackage(),{
      track:true,findOperation:(_api,snapshot,knownIds)=>{
        const candidates=snapshot?.operations.filter(item=>item.source?.type==='local'&&!knownIds.has(item.id));
        return candidates?.length===1?candidates[0]:null;
      }
    });
    if(result?.id)selectTask(result.id);
  }
  async function submit(event){
    event.preventDefault();
    if(otherTask||unknown)return;
    const result=await download(event);
    if(result?.id)selectTask(result.id);
  }
  function close(){setConfirmCancellation(null);onClose();}
  function clickBackdrop(event){
    if(event.target!==dialog.current)return;
    const {left,top,right,bottom}=dialog.current.getBoundingClientRect();
    if(event.clientX<left||event.clientX>right||event.clientY<top||event.clientY>bottom)close();
  }
  const diagnose=unknown?unknown.id:operation?.id;
  async function check(){
    const observed=await reconcile(diagnose);
    if(observed)selectTask(observed.id);
  }
  const restart=()=>beforeRestart(()=>run(api=>api.requestRestart(),{id:operation?.id,track:true}));
  return <dialog id="install-dialog" className="install-dialog" ref={dialog} aria-labelledby="install-title"
    onCancel={event=>{event.preventDefault();close();}} onClose={event=>{if(open&&!event.currentTarget.open)close();}}
    onPointerDown={clickBackdrop}>
    <button type="button" className="install-close" aria-label="关闭安装任务" title="关闭安装任务" onClick={close}><ViewIcon kind="close"/></button>
    <h2 id="install-title">{history?'安装任务':'安装插件'}</h2>
    {state?.safeMode&&<p>安全模式已暂停插件生效。正常重启后应用待生效操作。</p>}
    {!api&&<p role="alert">当前无法使用插件安装服务。</p>}
    {state?.error&&<p role="alert">{state.error}</p>}
    {error&&<p role="alert">{error}</p>}
    {view==='unknown'?<>
      <p role="status">结果待核对{diagnose?' · '+diagnose:''}</p>
      <button type="button" data-task-focus disabled={busy} onClick={check}>核对安装状态</button>
    </>:history?<>
      <ul className="installation-tasks">
        {operations.map((item,index)=><li key={item.id}><button type="button" data-task-id={item.id}
          data-task-focus={index===0?true:undefined} onClick={()=>selectTask(item.id)}>
          <strong>{item.plugin?.name??'插件包'}</strong> <span>{labels[item.phase]??item.phase}</span><small>{item.id}</small>
        </button></li>)}
      </ul>
      {unknown?<button type="button" onClick={()=>selectTask(null)}>返回核对</button>:!operations.some(unfinishedInstallation)&&<button type="button" onClick={()=>selectTask(null)}>安装其他插件</button>}
    </>:source?<>
      <form className="install-source-form" onSubmit={submit}>
        <label htmlFor="plugin-asset-url">GitHub Release 页面或 .omwplugin 资产地址</label>
        <input id="plugin-asset-url" type="url" value={url} onChange={event=>setUrl(event.target.value)}
          disabled={!ready||busy} placeholder="https://…/插件.omwplugin" maxLength={8192} required
          onKeyDown={event=>{if(event.key==='Enter'&&(event.nativeEvent.isComposing||event.keyCode===229))event.preventDefault();}}/>
        <button type="submit" className="plugin" disabled={busy||!ready||!url.trim()}>下载并检查</button>
      </form>
      <div className="install-separator">或</div>
      <button type="button" className="install-local" disabled={busy||!ready} onClick={choosePackage}>选择本地插件包</button>
      {phase==='cancelled'&&<p role="status">{labels.cancelled} · {operation.id}</p>}
    </>:operation?<section data-operation-id={operation.id} className="install-task">
      {phase==='awaitingConfirmation'?<OperationSummary operation={operation} plugins={plugins}/>:<>
        <h3>{operation.plugin?.name??'插件包'}</h3>
        <p role={phase==='failed'?'alert':'status'}>{labels[phase]}{phase==='pendingRestart'?' · 重启后生效':''}</p>
      </>}
      {phase==='receiving'&&<progress aria-label={(operation.plugin?.name??'插件包')+'接收进度'}
        max={operation.total||undefined} value={operation.total?operation.bytes??0:undefined}/>}
      {operation.reason&&<p>{operation.reason}</p>}
      {phase==='failed'&&<p>{operation.onlineUpdate?'请检查更新源或可用空间。可以返回插件详情重试。':'请检查来源或可用空间。可以返回来源重试。'}</p>}
      <p className="install-operation-id">操作 ID {operation.id}</p>
      {confirmCancel&&<p role="status">取消这项安装任务？</p>}
      <div className="install-actions">
        {confirmCancel?<>
          <button type="button" id="keep-install-operation" disabled={busy} onClick={()=>{
            setConfirmCancellation(null);
            requestAnimationFrame(()=>dialog.current?.querySelector('#cancel-install-operation')?.focus());
          }}>继续安装任务</button>
          <button type="button" id="confirm-install-cancellation" disabled={busy} onClick={()=>{
            setConfirmCancellation(null);
            run(api=>api.cancelOperation(operation.id),{id:operation.id,track:true});
          }}>确认取消安装</button>
        </>:cancellable.has(phase)&&<button type="button" id="cancel-install-operation" disabled={busy}
          onClick={()=>setConfirmCancellation(operation.id)}>取消安装</button>}
        {phase==='awaitingConfirmation'&&<button type="button" id="confirm-install-operation" data-task-focus className="plugin"
          disabled={busy||confirmCancel||operation.cannotConfirm} onClick={()=>
            run(api=>api.confirmInstall(operation.id,operation.revision),{id:operation.id,track:true})}
          aria-describedby={operation.updateSourceChanged?'install-source-change':undefined}>{operation.updateSourceChanged
            ?operation.updateSource?'继续确认更换更新源':'继续确认取消关联':'确认并继续'}</button>}
        {phase==='pendingRestart'&&!operation.duplicate&&<>
          <button type="button" onClick={close}>稍后重启</button>
          {operation.plugin&&<button type="button" disabled={busy} onClick={()=>
            run(api=>api.cancelPending(operation.plugin.id,state.revision),{id:operation.id,track:true})}>取消待生效操作</button>}
          <button type="button" className="plugin" disabled={busy} onClick={restart}>重启工作台</button>
        </>}
        {phase==='failed'&&!otherTask&&<button type="button" id="retry-install-operation" data-task-focus onClick={()=>{
          if(operation.onlineUpdate){
            const id=operation.expectedPluginId??operation.plugin?.id;
            if(id)onRetryUpdate(id);
            close();
          }else selectTask(null);
        }}>{operation.onlineUpdate?'返回插件详情并重试':'返回来源并重试'}</button>}
        {['active','removed'].includes(phase)&&<button type="button" data-task-focus onClick={close}>完成</button>}
      </div>
    </section>:<p role="status">正在读取安装任务。<button type="button" onClick={()=>reconcile(taskId)}>核对安装状态</button></p>}
    {view!=='history'&&operations.length>0&&<button type="button" id="show-install-history" onClick={()=>selectTask('history')}>查看安装记录</button>}
  </dialog>;
}
