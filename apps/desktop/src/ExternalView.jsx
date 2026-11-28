import React from 'react';

const components=new Map();
const styles=new Map();
function acquireStyle(url){
  let item=styles.get(url);
  if(!item){
    const link=document.createElement('link');
    link.rel='stylesheet';
    link.href=url;
    const loaded=new Promise((resolve,reject)=>{
      link.onload=resolve;
      link.onerror=()=>reject(Error('无法加载插件样式'));
    });
    loaded.catch(()=>{});
    item={link,loaded,count:0};
    styles.set(url,item);
    document.head.append(link);
  }
  item.count++;
  return item;
}
export function externalView({id,entry,styles:urls}){
  if(!components.has(entry)){
    const View=React.lazy(()=>import(/* @vite-ignore */ entry));
    components.set(entry,function ExternalView(props){
      const [state,setState]=React.useState(urls.length?'loading':'ready');
      React.useLayoutEffect(()=>{
        if(!urls.length)return;
        let mounted=true;
        const items=urls.map(acquireStyle);
        Promise.all(items.map(item=>item.loaded)).then(()=>{if(mounted)setState('ready');},
          ()=>{if(mounted)setState('failed');});
        return ()=>{
          mounted=false;
          for(const [index,item] of items.entries()){
            if(--item.count===0){item.link.remove();styles.delete(urls[index]);}
          }
        };
      },[]);
      if(state==='failed')throw Error('无法加载插件样式');
      if(state==='loading')return <p className="pane-loading" role="status">正在加载视图…</p>;
      return <div className="external-view" data-plugin-view={id}><View {...props}/></div>;
    });
  }
  return components.get(entry);
}
