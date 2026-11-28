const {lookup}=require('node:dns/promises');
const {request}=require('node:https');
const {createWriteStream}=require('node:fs');
const {Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {isIP}=require('node:net');
const ipaddr=require('ipaddr.js');
const {limits}=require('../../../sdk/plugin-format.cjs');

function parseAssetUrl(input,initial=true){
  if(typeof input!=='string'||input.length>8192)throw Error('请输入公开 HTTPS 插件资产地址');
  let url;
  try{url=new URL(input);}catch{throw Error('请输入公开 HTTPS 插件资产地址');}
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||
    !url.hostname||url.hostname.toLowerCase().endsWith('.localhost')||url.hostname.toLowerCase()==='localhost')
    throw Error('仅支持无凭据的公开 HTTPS 插件资产地址');
  if(initial&&!/\.omwplugin$/i.test(url.pathname))throw Error('请粘贴 Release 中 .omwplugin 下载资产的地址');
  return url;
}
function publicAddress(address){
  if(!isIP(address))return false;
  const ip=ipaddr.parse(address);
  if(ip.range()!=='unicast')return false;
  return ip.kind()==='ipv4'||ip.match(ipaddr.parse('2000::'),3);
}
async function resolvePublic(url,signal){
  const host=url.hostname.replace(/^\[|\]$/g,'');
  let records;
  try{records=isIP(host)?[{address:host,family:isIP(host)}]:await Promise.race([
    lookup(host,{all:true,verbatim:true}),
    new Promise((_,reject)=>{
      if(signal.aborted)reject(signal.reason);
      else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    })
  ]);}
  catch{throw Error('无法解析下载地址，请检查网络后重试');}
  signal.throwIfAborted();
  if(!records.length||records.some(record=>!publicAddress(record.address)))throw Error('插件下载目标须为公开网络地址');
  return records;
}
function copyLimiter(progress=()=>{},size){
  let bytes=0,last=0;
  return new Transform({transform(chunk,_encoding,callback){
    bytes+=chunk.length;
    if(bytes>limits.archive)return callback(Error('插件包超过 100 MiB'));
    const now=Date.now();
    if(now-last>=150){last=now;progress(bytes,size);}
    callback(null,chunk);
  },flush(callback){
    if(size!==undefined&&bytes!==size)return callback(Error('插件包传输不完整'));
    progress(bytes,size);
    callback();
  }});
}
async function downloadAsset(input,target,{signal,progress}){
  signal=AbortSignal.any([signal,AbortSignal.timeout(limits.timeout)]);
  let url=parseAssetUrl(input);
  for(let redirect=0;redirect<=5;redirect++){
    const addresses=await resolvePublic(url,signal);
    const response=await new Promise((resolve,reject)=>{
      const req=request(url,{signal,agent:false,method:'GET',headers:{Accept:'application/octet-stream'},
        lookup(_host,options,callback){
          if(options.all)callback(null,addresses);
          else callback(null,addresses[0].address,addresses[0].family);
        }},resolve);
      req.once('error',()=>reject(Error('下载未完成，请检查网络并重试')));
      req.end();
    });
    if([301,302,303,307,308].includes(response.statusCode)){
      response.destroy();
      if(!response.headers.location||redirect===5)throw Error('插件下载重定向超过限制');
      url=parseAssetUrl(new URL(response.headers.location,url).href,false);
      continue;
    }
    const header=response.headers['content-length'];
    const size=header===undefined?undefined:Number(header);
    if(response.statusCode!==200||/^text\/html/i.test(response.headers['content-type']??'')||
      (size!==undefined&&(!Number.isSafeInteger(size)||size<0||size>limits.archive))){
      response.destroy();
      throw Error('下载资产不可用或超过 100 MiB，请检查 Release 资产地址');
    }
    await pipeline(response,copyLimiter(progress,size),createWriteStream(target,{flags:'wx',mode:0o600}),{signal});
    return;
  }
}
module.exports={parseAssetUrl,publicAddress,copyLimiter,downloadAsset};
