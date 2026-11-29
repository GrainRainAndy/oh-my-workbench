const {lookup}=require('node:dns/promises');
const {request}=require('node:https');
const {createWriteStream}=require('node:fs');
const {createHash}=require('node:crypto');
const {Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {isIP}=require('node:net');
const ipaddr=require('ipaddr.js');
const {limits}=require('../../../sdk/plugin-format.cjs');
const githubAssetCdn=['release-assets.githubusercontent.com','objects.githubusercontent.com','github-releases.githubusercontent.com'];
const benchmarkIPv4=ipaddr.parse('198.18.0.0');
const benchmarkIPv6=ipaddr.parse('2001:2::');

function parsePublicUrl(input,subject){
  if(typeof input!=='string'||input.length>8192)throw Error(`请输入公开 HTTPS ${subject}地址`);
  let url;
  try{url=new URL(input);}catch{throw Error(`请输入公开 HTTPS ${subject}地址`);}
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||
    !url.hostname||url.hostname.toLowerCase().endsWith('.localhost')||url.hostname.toLowerCase()==='localhost')
    throw Error(`仅支持无凭据的公开 HTTPS ${subject}地址`);
  return url;
}
function parseAssetUrl(input,initial=true){
  const url=parsePublicUrl(input,'插件资产');
  if(initial&&!/\.omwplugin$/i.test(url.pathname))throw Error('请粘贴 Release 中 .omwplugin 下载资产的地址');
  return url;
}
function publicAddress(address){
  if(!isIP(address))return false;
  const ip=ipaddr.parse(address);
  if(ip.range()!=='unicast')return false;
  return ip.kind()==='ipv4'||ip.match(ipaddr.parse('2000::'),3);
}
function githubReleaseHost(host,route){
  return route==='api'?host==='api.github.com':route==='asset'&&(host==='github.com'||githubAssetCdn.includes(host));
}
function downloadAddressAllowed(url,address,githubRelease){
  if(publicAddress(address))return true;
  if(url.protocol!=='https:'||!githubReleaseHost(url.hostname,githubRelease)||!isIP(address))return false;
  const ip=ipaddr.parse(address);
  // Some tunnel DNS resolvers use the benchmarking ranges for synthetic routes.
  return ip.kind()==='ipv4'?ip.match(benchmarkIPv4,15):ip.match(benchmarkIPv6,48);
}
async function resolvePublic(url,signal,githubRelease){
  const host=url.hostname.replace(/^\[|\]$/g,'');
  let records,onAbort;
  signal.throwIfAborted();
  try{records=isIP(host)?[{address:host,family:isIP(host)}]:await Promise.race([
    lookup(host,{all:true,verbatim:true}),
    new Promise((_,reject)=>{
      onAbort=()=>reject(signal.reason);
      signal.addEventListener('abort',onAbort,{once:true});
    })
  ]);}
  catch{signal.throwIfAborted();throw Error('无法解析下载地址，请检查网络后重试');}
  finally{if(onAbort)signal.removeEventListener('abort',onAbort);}
  signal.throwIfAborted();
  if(!records.length||records.some(record=>!downloadAddressAllowed(url,record.address,githubRelease)))
    throw Error('插件下载目标须为公开网络地址');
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
async function requestPublic(url,{signal,accept,redirectHosts,githubRelease,subject,networkError}){
  for(let redirect=0;redirect<=5;redirect++){
    if(githubRelease&&!githubReleaseHost(url.hostname,githubRelease))throw Error('GitHub Release 请求的主机无效');
    const addresses=await resolvePublic(url,signal,githubRelease);
    const response=await new Promise((resolve,reject)=>{
      const req=request(url,{signal,agent:false,method:'GET',rejectUnauthorized:true,headers:{Accept:accept,'User-Agent':'OhMyWorkbench'},
        lookup(_host,options,callback){
          if(options.all)callback(null,addresses);
          else callback(null,addresses[0].address,addresses[0].family);
        }},resolve);
      req.once('error',()=>reject(signal.aborted?signal.reason:Error(networkError)));
      req.end();
    });
    if([301,302,303,307,308].includes(response.statusCode)){
      response.destroy();
      if(!response.headers.location||redirect===5)throw Error(`${subject}下载重定向超过限制`);
      const destination=URL.parse(response.headers.location,url);
      url=parsePublicUrl(destination?.href,subject);
      if(redirectHosts&&!redirectHosts.includes(url.hostname))throw Error('发布信息重定向到了未经确认的地址，请检查 Release 页面');
      continue;
    }
    return response;
  }
}
function contentLength(response){
  const header=response.headers['content-length'];
  return header===undefined?undefined:Number(header);
}
async function downloadAsset(input,target,{signal,progress,githubRelease}){
  signal=AbortSignal.any([signal,AbortSignal.timeout(limits.timeout)]);
  const response=await requestPublic(parseAssetUrl(input),{
    signal,accept:'application/octet-stream',subject:'插件资产',networkError:'下载未完成，请检查网络并重试',
    ...(githubRelease?{githubRelease:'asset',redirectHosts:githubAssetCdn}:{}),
  });
  const size=contentLength(response);
  if(response.statusCode!==200||/^text\/html/i.test(response.headers['content-type']??'')||
    (size!==undefined&&(!Number.isSafeInteger(size)||size<0||size>limits.archive))){
    response.destroy();
    throw Error('下载资产不可用或超过 100 MiB，请检查 Release 资产地址');
  }
  await pipeline(response,copyLimiter(progress,size),createWriteStream(target,{flags:'wx',mode:0o600}),{signal});
}
async function readRemoteJson(input,{signal=AbortSignal.timeout(limits.timeout),accept='application/vnd.github+json',
  githubRelease,digest,maxBytes=limits.metadata}={}){
  const networkError='发布信息读取未完成，请检查网络后重试';
  const response=await requestPublic(parsePublicUrl(input,'发布信息'),{
    signal,accept,githubRelease,redirectHosts:githubRelease==='asset'?githubAssetCdn:[],subject:'发布信息',networkError,
  });
  const status=response.statusCode;
  if(status!==200){
    response.destroy();
    if(status===404)return null;
    if(status===429||status===403&&(response.headers['x-ratelimit-remaining']==='0'||response.headers['retry-after']))
      throw Error('GitHub 发布查询达到访问频率限制，请稍后重试');
    if(status===403)throw Error('GitHub 拒绝读取发布信息，请确认仓库和资产公开，或等待访问限制恢复后重试');
    throw Error(`GitHub 发布信息不可用（HTTP ${status}），请稍后重试`);
  }
  const size=contentLength(response);
  if(size!==undefined&&(!Number.isSafeInteger(size)||size<0||size>maxBytes)){
    response.destroy();
    throw Error('GitHub 发布信息超过大小限制');
  }
  const chunks=[];
  let bytes=0;
  try{
    for await(const chunk of response){
      bytes+=chunk.length;
      if(bytes>maxBytes)break;
      chunks.push(chunk);
    }
  }catch{signal.throwIfAborted();throw Error(networkError);}
  signal.throwIfAborted();
  if(bytes>maxBytes)throw Error('GitHub 发布信息超过大小限制');
  if(size!==undefined&&size!==bytes)throw Error(networkError);
  const buffer=Buffer.concat(chunks,bytes);
  if(digest&&createHash('sha256').update(buffer).digest('hex')!==digest)return null;
  try{return JSON.parse(buffer.toString('utf8'));}
  catch{throw Object.assign(Error('GitHub 发布信息 JSON 无法解析，请检查 Release 页面'),{code:'ERR_RELEASE_METADATA_JSON'});}
}
module.exports={parseAssetUrl,publicAddress,downloadAddressAllowed,copyLimiter,downloadAsset,readRemoteJson};
