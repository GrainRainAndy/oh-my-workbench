const {providersFor}=require('./providers.cjs');

function resolveDependencies(plugins){
  const byId=new Map(plugins.map(plugin=>[plugin.id,plugin]));
  const active=plugins.filter(plugin=>plugin.enabled!==false);
  const resolutions=new Map(),providersByPlugin=new Map();
  const visiting=new Set();
  const order=[];
  function visit(plugin){
    if(resolutions.has(plugin.id))return resolutions.get(plugin.id);
    if(visiting.has(plugin.id))return {code:'cycle',reason:'必需服务循环依赖：'+plugin.id};
    visiting.add(plugin.id);
    let result=null;
    const selected=[];
    providersByPlugin.set(plugin.id,selected);
    for(const dep of plugin.usesServices??[]){
      if(dep.optional)continue;
      const providers=providersFor(active,dep);
      if(providers.length!==1){
        const code=providers.length?'conflict':'missing';
        let reason=(providers.length?'多个提供者：':'缺少必需服务：')+dep.id+' @ '+dep.version;
        const preferred=byId.get(dep.provider);
        if(!providers.length&&preferred?.enabled===false)reason+='（指定提供者「'+preferred.name+'」已停用）';
        result={code,reason};
        break;
      }
      if(providers[0]!==plugin){selected.push(providers[0].id);result=visit(providers[0]);}
      if(result)break;
    }
    visiting.delete(plugin.id);
    resolutions.set(plugin.id,result);
    order.push(plugin.id);
    return result;
  }
  for(const plugin of active)visit(plugin);
  return {resolutions,order,providersByPlugin};
}
module.exports={resolveDependencies};
