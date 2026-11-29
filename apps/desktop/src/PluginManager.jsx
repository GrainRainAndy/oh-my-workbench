import React,{useState,useEffect,useLayoutEffect,useRef} from 'react';
import {ActionMenu,menuPosition} from '../../../packages/ui-kit/src/index.jsx';
import ManagerBackButton from './ManagerBackButton.jsx';
import PluginDetail,{PluginIdentity} from './PluginDetail.jsx';
import PluginInstaller,{unfinishedInstallation} from './PluginInstaller.jsx';
import PluginSettingsDialog from './PluginSettingsDialog.jsx';
import {usePluginInstaller} from './usePluginInstaller.js';
export default function PluginManager({onReturn,plugins,safeMode,busy,toggle,pluginChange,beforeRestart,getPluginSettings}){
  const [operation,setOperation]=useState(null);
  const copying=operation!==null;
  const [last,setLast]=useState(null);
  const [error,setError]=useState('');
  const [upgradeNotice,setUpgradeNotice]=useState(null);
  const [issues,setIssues]=useState([]);
  useEffect(()=>{
    let revision=0;
    async function refresh(){
      const ticket=++revision;
      try{const latest=await window.plugins.issues();if(ticket===revision)setIssues(latest);}
      catch{if(ticket===revision)setError('无法读取插件诊断。');}
    }
    const unsubscribe=window.plugins.watchIssues(refresh);
    refresh();
    return ()=>{revision++;unsubscribe();};
  },[]);
  const [history,setHistory]=useState(null);
  const [confirm,setConfirm]=useState(null);
  useEffect(()=>{window.backups.list().then(setHistory).catch(()=>setError('无法读取备份列表。'));},[]);
  const confirmation=useRef(null);
  const restoreTrigger=useRef(null);
  useEffect(()=>{
    if(!confirm)return;
    const dialog=confirmation.current;
    dialog.showModal();
    return ()=>{dialog.close();restoreTrigger.current?.focus();};
  },[confirm]);
  function cancelRestore(){
    if(copying)return;
    setConfirm(null);
    setError('');
  }
  async function restore(){
    setOperation('restore');setError('');
    try{if(await window.backups.restore(confirm.id)===false){setConfirm(null);setOperation(null);}}
    catch(e){
      const reason=['请等待运行中的任务结束后再恢复','插件正在处理请求，请稍后恢复','备份文件校验失败','数据库完整性校验失败'].find(message=>e.message.endsWith(message));
      setError(reason??'恢复未完成，请检查备份文件和可用磁盘空间。');
      setOperation(null);
    }
  }
  async function backup(){
    setOperation('backup');setError('');setLast(null);
    try{setLast(await window.backups.create());
      await window.backups.list().then(setHistory).catch(()=>setError('备份已创建，暂时无法刷新备份记录。'));}
    catch(error){
      const reason=['磁盘空间不足，未创建新备份。已有备份已保留，请释放空间后重试。','请等待运行中的任务结束后再备份','插件正在处理请求，请稍后备份'].find(reason=>error.message.endsWith(reason));
      setError(reason??'备份未完成，请检查可用磁盘空间和数据库状态。');
    }
    finally{setOperation(null);}
  }
  const [menu,setMenu]=useState(null);
  const [settings,setSettings]=useState(null);
  async function upgrade(plugin){
        setOperation('upgrade');setUpgradeNotice(null);
        try{
          const result=await window.plugins.upgrade(plugin.id);
          if(result?.failed){
            setUpgradeNotice({id:plugin.id,message:'升级失败，原数据已保留。',backupId:result.backupId});
            await window.backups.list().then(setHistory).catch(()=>setError('无法刷新备份记录。'));
          }else setUpgradeNotice({id:plugin.id,message:result});
        }
        catch{setUpgradeNotice({id:plugin.id,message:'升级未完成，请检查运行中的任务、可用空间及备份记录。'});}
        finally{setOperation(null);}
  }
  const [selectedPluginId,setSelectedPluginId]=useState(null);
  const installer=usePluginInstaller();
  const [installOpen,setInstallOpen]=useState(false);
  const [taskId,setTaskId]=useState(null);
  const installTrigger=useRef(null);
  const installReturnTarget=useRef(null);
  const unfinished=installer.state?.operations.filter(unfinishedInstallation)??[];
  function openInstall(id,trigger){
    installReturnTarget.current=trigger??installTrigger.current;
    setTaskId(id??(unfinished.length>1?'history':unfinished[0]?.id??null));
    setInstallOpen(true);
  }
  const records=new Map((installer.state?.installed??[]).map(record=>[record.id,record]));
  const visiblePlugins=[...plugins];
  for(const record of records.values()){
    if(plugins.some(plugin=>plugin.id===record.id)||!record.pendingKind&&!record.issue)continue;
    const contribution=installer.state.operations.find(item=>item.id===record.operationId)?.plugin;
    visiblePlugins.push({...contribution,id:record.id,name:record.name,registered:false,enabled:false,available:false});
  }
  const nameCounts=new Map();
  for(const plugin of visiblePlugins)nameCounts.set(plugin.name,(nameCounts.get(plugin.name)??0)+1);
  const hasDuplicateName=plugin=>nameCounts.get(plugin.name)>1;
  const accessibleName=plugin=>hasDuplicateName(plugin)?plugin.name+'（'+plugin.id+'）':plugin.name;
  const selectedPlugin=visiblePlugins.find(plugin=>plugin.id===selectedPluginId);
  const selectedRecord=records.get(selectedPluginId);
  const selectedUpdateSource=installer.state?.updateSources?.find(entry=>entry.id===selectedPluginId)?.source;
  function displayedVersion(plugin){
    const record=records.get(plugin.id);
    const current=record?.activeVersion??(plugin.registered===false?null:plugin.version);
    return current&&record?.pendingVersion&&record.pendingVersion!==current
      ?current+' → '+record.pendingVersion:current??record?.pendingVersion;
  }
  const title=useRef(null);
  const rows=useRef(new Map());
  const restoreRow=useRef(null);
  useLayoutEffect(()=>{
    if(selectedPluginId)title.current?.focus({preventScroll:true});
    else if(restoreRow.current){
      (rows.current.get(restoreRow.current)??title.current)?.focus({preventScroll:true});
      restoreRow.current=null;
    }
  },[selectedPluginId]);
  function closeDetail(){
    restoreRow.current=selectedPluginId;
    setSelectedPluginId(null);
  }
  function issueFor(plugin){
    const record=records.get(plugin.id);
    return [plugin.dependencyIssue,record?.issue,record?.blocker,...issues.filter(issue=>issue.folder===plugin.folder).map(issue=>issue.reason)].filter(Boolean).join('。');
  }
  function pluginActions(plugin,trigger){
    const actions=plugin.registered===false?[]:[[plugin.enabled?'停用插件':'启用插件',()=>toggle(plugin.id,!plugin.enabled)]];
    const contribution=getPluginSettings?.(plugin);
    if(contribution?.Component)actions.push(['插件设置…',()=>setSettings({plugin,trigger,Component:contribution.Component,prepareClose:contribution.prepareClose})]);
    if(plugin.source!=='installed'&&plugin.databaseVersion&&plugin.available&&!safeMode)actions.push(['升级插件数据…',()=>upgrade(plugin)]);
    const record=records.get(plugin.id);
    if(selectedPluginId===plugin.id&&record?.activeVersion&&!record.pendingKind&&!installer.busy&&!installer.unknown){
      if(record.previousVersion)actions.push(['回退到 '+record.previousVersion+'…',
        async()=>{
          const receipt=await installer.run(api=>api.prepareRollback(plugin.id,installer.state.revision),{
            track:true,findOperation:(_api,snapshot,knownIds)=>snapshot?.operations.find(item=>
              item.kind==='rollback'&&item.plugin?.id===plugin.id&&!knownIds.has(item.id))
          });
          if(receipt?.id)openInstall(receipt.id);
        }]);
      actions.push(['卸载…',()=>installer.run(api=>api.requestRemoval(plugin.id,installer.state.revision),{
        track:true,findOperation:(_api,snapshot,knownIds)=>{
          const pending=snapshot?.installed.find(item=>item.id===plugin.id&&item.pendingKind==='remove');
          return snapshot?.operations.find(item=>item.id===pending?.operationId&&!knownIds.has(item.id));
        }
      })]);
    }
    return actions;
  }
  function pluginMenu(e,plugin){
    if(busy||copying)return;
    const position=menuPosition(e);
    position.trigger=e.currentTarget.closest('[data-plugin-id]')?.querySelector('.plugin-menu')??position.trigger;
    const actions=pluginActions(plugin,position.trigger);
    if(!actions.length)return;
    setMenu({position,label:accessibleName(plugin),actions});
  }
  function controls(plugin){
    return <div className="plugin-manager-controls">
      <button className="toggle plugin-switch" type="button" role="switch" aria-label={accessibleName(plugin)}
        aria-describedby={safeMode?'safe-mode-explanation':undefined}
        aria-checked={plugin.enabled} disabled={busy||plugin.registered===false} onClick={()=>toggle(plugin.id,!plugin.enabled)}><i/></button>
      <button className="plugin-menu" type="button" title="插件操作" aria-label={accessibleName(plugin)+'的操作'}
        aria-haspopup="menu" disabled={busy||copying||!pluginActions(plugin).length} onClick={e=>pluginMenu(e,plugin)}>···</button>
    </div>;
  }
  const unmatchedIssues=issues.filter(issue=>!plugins.some(plugin=>plugin.folder===issue.folder));
  return <section className="manager">
    <header className="manager-header">
      <ManagerBackButton label={selectedPlugin?'返回插件管理':'返回工作区'} onClick={selectedPlugin?closeDetail:onReturn}/>
      <h1 ref={title} tabIndex={-1}>{selectedPlugin?'插件详情':'插件管理'}</h1>
      <button type="button" id="install-open" className="plugin" ref={installTrigger} aria-haspopup="dialog" onClick={()=>openInstall()}>
        <span id="install-open-label">{unfinished.length||installer.unknown?'查看安装任务':'安装插件'}</span>
      </button>
    </header>
    {pluginChange&&<span className="manager-sr-only" role="status">{pluginChange.enabled?'正在启用插件':'正在停用插件'}</span>}
    <PluginInstaller installer={installer} plugins={visiblePlugins} beforeRestart={beforeRestart}
      open={installOpen} onClose={()=>setInstallOpen(false)} taskId={taskId} selectTask={setTaskId}
      trigger={installReturnTarget} fallbackTrigger={installTrigger} onRetryUpdate={id=>setSelectedPluginId(id)}/>
    {selectedPlugin?<PluginDetail key={selectedPlugin.id} plugin={selectedPlugin} record={selectedRecord} installer={installer}
      updateSource={selectedUpdateSource} updateBlocked={unfinished.length>0} onUpdateReady={openInstall}
      beforeRestart={beforeRestart} issue={issueFor(selectedPlugin)} controls={controls(selectedPlugin)} onMenu={e=>pluginMenu(e,selectedPlugin)}>
      {upgradeNotice?.id===selectedPlugin.id&&<section className="plugin-detail-group"><p role="status">{upgradeNotice.message}</p>
        {upgradeNotice.backupId&&<button onClick={()=>window.backups.reveal(upgradeNotice.backupId).catch(()=>setError('无法定位升级前备份。'))}>在访达中显示升级前备份</button>}</section>}
    </PluginDetail>:<>
      <h2 className="manager-section-heading">插件</h2>
      <div className="manager-list">{!visiblePlugins.length&&<div className="plugin-manager-empty">
        <p>此工作台没有可用插件。</p><button type="button" className="plugin" onClick={()=>openInstall()}>安装插件</button>
    </div>}{visiblePlugins.map(plugin=>{
      const issue=issueFor(plugin);
      const warningId=issue?'plugin-warning-'+plugin.id:undefined;
      return <article key={plugin.id} data-plugin-id={plugin.id} onContextMenu={e=>pluginMenu(e,plugin)}>
        <button type="button" className="plugin-open" aria-label={'查看'+accessibleName(plugin)+'详情'}
          aria-describedby={warningId}
          ref={node=>{if(node)rows.current.set(plugin.id,node);else rows.current.delete(plugin.id);}}
          onClick={()=>setSelectedPluginId(plugin.id)}>
          <PluginIdentity plugin={plugin} issue={issue} warningId={warningId} version={displayedVersion(plugin)} showId={hasDuplicateName(plugin)}/>
        </button>
        {controls(plugin)}
      </article>;
    })}</div>
      {unmatchedIssues.length>0&&<section className="manager-issues"><h2>插件诊断</h2>
        {unmatchedIssues.map(({folder,reason})=><p key={folder+reason}>{folder} · {reason}</p>)}</section>}
    </>}
    {menu&&<ActionMenu {...menu} close={()=>setMenu(null)}/>}
    {settings&&<PluginSettingsDialog {...settings} onClose={()=>setSettings(null)}/>}
    {selectedPlugin&&error&&<p role="alert">{error}</p>}
    {!selectedPlugin&&<section className="backup-card" aria-labelledby="manager-backup-title">
      <h2 id="manager-backup-title">工作台备份</h2>
      <span>本机备份</span>
      <button disabled={copying} onClick={backup}>{operation==='backup'?'正在备份…':'创建本机备份'}</button>
      {last&&<div className="backup-receipt" role="status">已备份 · {new Date(last.createdAt).toLocaleTimeString('zh-CN')}
        <button onClick={()=>window.backups.reveal(last.id).catch(()=>setError('无法定位已验证的备份。'))}>在访达中显示</button></div>}
      {history&&<details className="backup-history"><summary>备份记录（{history.length}）</summary>
        {history.length===0&&<p>暂无备份记录。</p>}
        {history.map(item=><div key={item.id}><time>{new Date(item.createdAt).toLocaleString('zh-CN')}</time><button disabled={copying} onClick={event=>{restoreTrigger.current=event.currentTarget;setError('');setConfirm(item);}}>恢复此备份</button></div>)}</details>}
      {confirm&&<dialog ref={confirmation} className="restore-confirm" aria-labelledby="restore-title" aria-describedby="restore-scope restore-credentials" onCancel={event=>{event.preventDefault();cancelRestore();}}><h2 id="restore-title">恢复到 {new Date(confirm.createdAt).toLocaleString('zh-CN')}？</h2><p id="restore-scope">工作区、插件设置和任务记录将恢复到此时间。恢复前会先备份当前数据。</p>
        {confirm.plugins.length?<><h3>此备份中的插件数据</h3><ul>{confirm.plugins.map(entry=><li key={entry.owner}>
          {plugins.find(p=>p.id===entry.owner)?.name??entry.owner} · {entry.hasDatabase?'恢复数据库':'恢复为空（备份时尚未创建数据库）'}</li>)}</ul></>
          :<p>此备份仅包含工作台数据。插件业务数据将继续使用当前版本。</p>}
        <p id="restore-credentials">本机凭据单独保存。恢复后使用当前凭据，已撤销的凭据仍然失效。</p>
        {error&&<p role="alert">{error}</p>}
        <div className="restore-actions"><button autoFocus disabled={copying} onClick={cancelRestore}>取消</button><button className="danger" disabled={copying} onClick={restore}>{operation==='restore'?'正在恢复…':'确认恢复'}</button></div></dialog>}
      {error&&!confirm&&<p role="alert">{error}</p>}
    </section>}</section>;
}
