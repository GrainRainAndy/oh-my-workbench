import React,{useRef,useState} from 'react';
import {ViewIcon} from '../../../packages/ui-kit/src/index.jsx';

export function PluginIdentity({plugin,issue,warningId,version=plugin.version,detail=false,showId=false}){
  const icon=plugin.views?.[0]?.icon??'plugins';
  const Text=detail?'div':'span';
  return <>
    <span className="plugin-manager-icon" data-icon={icon}><ViewIcon kind={icon}/></span>
    <Text className="plugin-manager-identity">
      {detail?<h2>{plugin.name}</h2>:<strong>{plugin.name}</strong>}
      {issue&&<span className="plugin-manager-warning" role="img" id={warningId} aria-label="插件有异常" title="插件有异常">⚠</span>}
      {version&&<span className="plugin-version">{version}</span>}
      {showId&&<span className="plugin-version">{plugin.id}</span>}
    </Text>
  </>;
}

export default function PluginDetail({plugin,record,installer,updateSource,updateBlocked,onUpdateReady,beforeRestart,issue,controls,onMenu,children}){
  const {views,description,publisher,backgroundMode}=plugin;
  const currentVersion=record?.activeVersion??(plugin.registered===false?null:plugin.version);
  const background=backgroundMode==='resident'?'常驻后台':plugin.activationEvents?.includes('onAppStart')?'启动时运行':
    backgroundMode==='on-demand'||plugin.entrypoints?.backend||plugin.services?.length?'按需运行':null;
  const [checked,setChecked]=useState(null);
  const [checking,setChecking]=useState(false);
  const checkButton=useRef(null);
  const canCheck=Boolean(currentVersion&&updateSource&&!record?.pendingKind&&installer.api?.checkUpdate);
  const checkedVersion=checked&&checked.result.currentVersion===currentVersion&&checked.source.repo===updateSource?.repo&&
    checked.source.prefix===updateSource?.prefix?checked.result:null;
  const update=checkedVersion?.update;
  const locked=installer.busy||Boolean(installer.unknown);
  async function checkUpdate(){
    setChecked(null);
    setChecking(true);
    try{
      const result=await installer.run(api=>api.checkUpdate(plugin.id));
      if(result)setChecked({result,source:updateSource});
    }finally{setChecking(false);}
  }
  async function prepareUpdate(){
    const receipt=await installer.prepareUpdate(plugin.id,update.token);
    setChecked(null);
    if(receipt?.id)onUpdateReady(receipt.id,checkButton.current);
  }
  return <section className="plugin-detail" data-plugin-id={plugin.id} onContextMenu={onMenu}>
    <header className="plugin-detail-identity">
      <PluginIdentity plugin={plugin} issue={issue} version={currentVersion} detail/>
      {controls}
    </header>
    {description&&<section className="plugin-detail-group"><h3>简介</h3><p className="detail-copy">{description}</p></section>}
    <section className="plugin-detail-group">
      <h3>版本与更新</h3>
      <dl>
        <div><dt>当前版本</dt><dd>{currentVersion??(plugin.registered===false?'未安装':'未声明')}</dd></div>
        {record?.pendingVersion&&<div><dt>待生效版本</dt><dd>{record.pendingVersion}</dd></div>}
        {record?.pendingKind&&<div><dt>生效状态</dt><dd>{record.pendingKind==='remove'?'重启后卸载':'重启后应用待生效版本'}</dd></div>}
        {installer.state&&!installer.state.error&&currentVersion&&<div><dt>更新源</dt><dd>{updateSource
          ?updateSource.repo+' · '+updateSource.prefix:'未关联更新源'}</dd></div>}
      </dl>
      {canCheck&&<>
        <p role="status">{checking?'正在检查更新…':update?'可更新到 '+update.version:checkedVersion?'已是最新版本':''}</p>
        {update?.releaseNotes&&<p className="installation-notes">{update.releaseNotes}</p>}
        <div className="plugin-version-actions">
          <button type="button" ref={checkButton} disabled={locked} onClick={checkUpdate}>{checkedVersion?'重新检查更新':'检查更新'}</button>
          {update&&installer.api?.prepareUpdate&&<button type="button" className="plugin"
            disabled={locked||updateBlocked} title={updateBlocked?'请先处理未完成的安装任务':undefined} onClick={prepareUpdate}>更新…</button>}
        </div>
      </>}
      {record?.pendingKind&&<div className="plugin-version-actions">
        <button disabled={locked} onClick={()=>installer.run(api=>
          api.cancelPending(plugin.id,installer.state.revision),{id:record.operationId,track:true})}>取消待生效操作</button>
        <button disabled={locked} onClick={()=>beforeRestart(()=>installer.run(api=>
          api.requestRestart(),{id:record.operationId,track:true}))}>重启工作台</button>
      </div>}
      {installer.error&&<p role="alert">{installer.error}</p>}
    </section>
    {children}
    <section className="plugin-detail-group">
      <h3>基本信息</h3>
      <dl>
        <div><dt>插件 ID</dt><dd>{plugin.id}</dd></div>
        <div><dt>发布者</dt><dd>{publisher??'未声明'}</dd></div>
        <div><dt>视图</dt><dd>{views?.map(view=>view.title).join('、')||'无'}</dd></div>
        {background&&<div><dt>后台行为</dt><dd>{background}</dd></div>}
      </dl>
    </section>
    {issue&&<section className="plugin-detail-group plugin-detail-issue"><h3>异常信息</h3>
      <p>{issue}</p><p>视图配置和插件数据已保留。检查依赖及插件版本后可重试相应操作。</p>
    </section>}
  </section>;
}
