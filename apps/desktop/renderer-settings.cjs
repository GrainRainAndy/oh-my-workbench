const {join}=require('node:path');
const {existsSync,readFileSync,renameSync,writeFileSync}=require('node:fs');
const {syncPath}=require('../../packages/host-core/src/installer/durability.cjs');

const validators={
  'workbench.appearance':value=>['light','dark','system'].includes(value),
  'workbench.sidebarHidden':value=>['true','false'].includes(value),
  'workbench.sidebarWidth':value=>/^\d{3}$/.test(value)&&Number(value)>=144&&Number(value)<=360,
  'workbench.recentWorkspace':value=>value===''||/^[\w.-]{1,160}$/.test(value)
};
function allowed(values){
  return Object.fromEntries(Object.entries(validators).filter(([key,validate])=>
    typeof values?.[key]==='string'&&validate(values[key])).map(([key])=>[key,values[key]]));
}

async function readLegacySettings({BrowserWindow,profile,page}){
  const saved=join(profile,'renderer-settings-v1.json');
  try{return allowed(JSON.parse(readFileSync(saved,'utf8')));}
  catch(error){if(error.code!=='ENOENT')return {};}
  if(!existsSync(join(profile,'Local Storage','leveldb')))return {};
  const reader=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,
    webPreferences:{offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:true}});
  reader.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  reader.webContents.on('will-navigate',event=>event.preventDefault());
  let timeout;
  try{
    const keys=JSON.stringify(Object.keys(validators));
    const settings=await Promise.race([
      reader.loadFile(page).then(()=>reader.webContents.executeJavaScript(
        `Object.fromEntries(${keys}.map(key=>[key,localStorage.getItem(key)]))`)),
      new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('renderer storage read timed out')),3000);})
    ]);
    const parsed=allowed(settings);
    const pending=saved+'.pending';
    writeFileSync(pending,JSON.stringify(parsed),{mode:0o600});
    syncPath(pending);
    renameSync(pending,saved);
    syncPath(profile);
    return parsed;
  }catch{return {};}
  finally{clearTimeout(timeout);reader.destroy();}
}
function seedSource(preferences){
  if(!Object.keys(preferences).length)return '';
  return `(()=>{try{const marker='workbench.rendererOriginV1';
  if(localStorage.getItem(marker))return;
  for(const [key,value] of Object.entries(${JSON.stringify(preferences)}))
    if(localStorage.getItem(key)===null)localStorage.setItem(key,value);
  localStorage.setItem(marker,'1');}catch{}})();\n`;
}
module.exports={readLegacySettings,seedSource};
