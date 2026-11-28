import React,{useLayoutEffect,useRef,useState} from 'react';

class SettingsErrorBoundary extends React.Component{
  state={failed:false};

  static getDerivedStateFromError(){return {failed:true};}

  render(){
    if(this.state.failed)return <p role="alert">无法显示此插件的设置。</p>;
    return this.props.children;
  }
}

export default function PluginSettingsDialog({plugin,Component,prepareClose,onClose,trigger}){
  const dialog=useRef(null);
  const [notice,setNotice]=useState('');

  useLayoutEffect(()=>{
    const element=dialog.current;
    element.showModal();
    return ()=>{
      element.close();
      if(trigger?.isConnected)trigger.focus({preventScroll:true});
    };
  },[trigger]);

  function requestClose(){
    try{
      if(!prepareClose||prepareClose()===true)onClose();
      else setNotice('请先保存或放弃未提交的修改。');
    }catch{setNotice('无法确认设置已保存。请检查未提交的修改后重试。');}
  }

  return <dialog ref={dialog} className="plugin-settings-dialog" aria-labelledby="plugin-settings-title"
    onCancel={event=>{event.preventDefault();requestClose();}}
    onSubmit={event=>{
      if(event.target.method==='dialog'||event.nativeEvent.submitter?.formMethod==='dialog'){
        event.preventDefault();requestClose();
      }
    }}
    onPointerDown={event=>{
      if(event.target!==dialog.current)return;
      const {left,top,right,bottom}=dialog.current.getBoundingClientRect();
      if(event.clientX<left||event.clientX>right||event.clientY<top||event.clientY>bottom)requestClose();
    }}>
    <h2 id="plugin-settings-title">{plugin.name}设置</h2>
    <SettingsErrorBoundary><Component/></SettingsErrorBoundary>
    {notice&&<p role="alert">{notice}</p>}
    <footer><button type="button" onClick={requestClose}>关闭</button></footer>
  </dialog>;
}
