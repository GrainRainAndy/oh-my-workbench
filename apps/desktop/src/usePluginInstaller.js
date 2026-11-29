import {useCallback,useEffect,useRef,useState} from 'react';

export function usePluginInstaller(){
  const api=window.pluginInstaller;
  const [state,setState]=useState(null);
  const [url,setUrl]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [unknown,setUnknown]=useState(null);
  const sequence=useRef(0);
  const running=useRef(false);

  const refresh=useCallback(async()=>{
    if(!api)return;
    const ticket=++sequence.current;
    try{
      const next=await api.listInstalled();
      if(ticket===sequence.current)setState(previous=>{
        const current=new Set(next.operations.map(operation=>operation.id));
        const history=previous?.operations.filter(operation=>!current.has(operation.id))??[];
        return {...next,operations:[...next.operations,...history]};
      });
      return next;
    }catch{
      if(ticket===sequence.current)setError('无法读取安装记录。请重新核对安装状态。');
    }
  },[api]);

  useEffect(()=>{
    if(!api)return;
    const unsubscribe=api.watchOperations(refresh);
    void refresh();
    return ()=>{sequence.current++;unsubscribe();};
  },[api,refresh]);

  async function run(action,{id,track=false,findOperation}={}){
    if(!api||running.current||unknown)return;
    running.current=true;
    setBusy(true);
    setError('');
    try{
      const result=await action(api);
      await refresh();
      return result;
    }catch(failure){
      const message=failure.message??'';
      if(track&&(/^(?:ERR_IPC_CHANNEL_CLOSED|UNKNOWN)$/.test(failure.code??'')||
        /(?:ipc.*(?:closed|disconnected)|cannot send|object has been destroyed|结果待核对)/i.test(message))){
        setUnknown({id,findOperation,knownIds:new Set(state?.operations.map(operation=>operation.id))});
      }else{
        setError(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'')||'操作未完成，请重试。');
      }
      await refresh();
    }finally{
      running.current=false;
      setBusy(false);
    }
  }

  function trackedDownload(action){
    const requestId=crypto.randomUUID();
    return run(api=>action(api,requestId),{
      track:true,findOperation:api=>api.inspectDownloadRequest?.(requestId)
    });
  }
  function download(event){
    event.preventDefault();
    const source=url.trim();
    if(source)return trackedDownload((api,requestId)=>api.prepareDownload(source,requestId));
  }
  function prepareUpdate(pluginId,token){
    return trackedDownload((api,requestId)=>api.prepareUpdate(pluginId,token,requestId));
  }
  async function reconcile(id){
    if(!api||running.current)return;
    running.current=true;
    setBusy(true);
    setError('');
    try{
      const snapshot=await refresh();
      const operationId=unknown?.id??id;
      const observed=operationId?await api.inspectOperation(operationId):await unknown?.findOperation?.(api,snapshot,unknown.knownIds);
      if(!observed||observed.phase==='unknown'){
        setError('仍无法确认操作结果。请核对安装记录及插件版本后再试。');
        return;
      }
      setState(current=>current&&!current.operations.some(item=>item.id===observed.id)
        ?{...current,operations:[observed,...current.operations]}:current);
      setUnknown(null);
      return observed;
    }catch{
      setError('暂时无法核对安装状态，请稍后再试。');
    }finally{
      running.current=false;
      setBusy(false);
    }
  }
  return {api,state,busy,error,unknown,url,setUrl,run,download,prepareUpdate,reconcile};
}
