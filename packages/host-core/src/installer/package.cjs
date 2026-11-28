const fs=require('node:fs/promises');
const {createReadStream,createWriteStream,constants}=require('node:fs');
const {createHash}=require('node:crypto');
const {resolve,join,dirname,extname}=require('node:path');
const {pipeline}=require('node:stream/promises');
const yauzl=require('yauzl');
const {limits,packagePath,validateManifest,uiMime}=require('../../../sdk/plugin-format.cjs');

const metadata=new Set(['manifest.json','integrity.json','signature.json']);
const digestPattern=/^[a-f0-9]{64}$/;
const utf8=new TextDecoder('utf-8',{fatal:true});
function parse(bytes){
  try{return JSON.parse(utf8.decode(bytes));}
  catch{throw Error('插件包 JSON 无效');}
}
async function sha256(path){
  const hash=createHash('sha256');
  for await(const bytes of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW}))hash.update(bytes);
  return hash.digest('hex');
}
function fileType(path){
  return metadata.has(path)||/^LICENSE(?:\.[a-z]+)?$/.test(path)||
    (/^(?:dist|assets)\//.test(path)&&Object.hasOwn(uiMime,extname(path)));
}
function allowedFlags(flags){return (flags&~0x080e)===0;}
function allowedExtras(fields){return fields.every(field=>field.id===0x5455);}
function indexIntegrity(document){
  if(!document||document.version!==1||!Array.isArray(document.files)||document.files.length>limits.entries||
    Object.keys(document).length!==2)throw Error('插件文件完整性清单无效');
  const result=new Map();
  for(const item of document.files){
    if(!item||Object.keys(item).length!==3||!Number.isSafeInteger(item.bytes)||item.bytes<0||
      item.bytes>limits.file||typeof item.sha256!=='string'||!digestPattern.test(item.sha256)||
      result.has(packagePath(item.path))||['integrity.json','signature.json'].includes(item.path))
      throw Error('插件文件完整性清单无效');
    result.set(item.path,item);
  }
  if(!result.has('manifest.json'))throw Error('插件包缺少清单');
  return result;
}
async function readPluginPackage(archive,{platform=process.platform+'/'+process.arch,signal,extractTo}={}){
  signal=signal?AbortSignal.any([signal,AbortSignal.timeout(limits.timeout)]):AbortSignal.timeout(limits.timeout);
  const stat=await fs.lstat(archive);
  if(!stat.isFile()||stat.size>limits.archive)throw Error('插件包类型无效或超过 100 MiB');
  const zip=await yauzl.openPromise(archive,{lazyEntries:true,autoClose:false,strictFileNames:true,decodeStrings:false});
  const entries=new Map(), folded=new Map(), dirs=new Set();
  let total=0;
  try{
    if(zip.entryCount>limits.entries)throw Error('插件包文件过多');
    for await(const entry of zip.eachEntry()){
      signal.throwIfAborted();
      const path=packagePath(utf8.decode(entry.fileNameRaw));
      const unixMode=entry.externalFileAttributes>>>16;
      const kind=unixMode&0o170000;
      if(!fileType(path)||(kind&&kind!==0o100000)||(unixMode&0o7111)||
        (entry.externalFileAttributes&0x18)||!allowedFlags(entry.generalPurposeBitFlag)||
        ![0,8].includes(entry.compressionMethod)||!allowedExtras(entry.extraFields))
        throw Error('插件包包含不支持的文件或压缩形式');
      let prefix='';
      const parts=path.split('/');
      for(const [index,part] of parts.entries()){
        prefix+=(index?'/':'')+part;
        const key=prefix.toUpperCase().normalize('NFC');
        const existing=folded.get(key);
        if((existing&&existing!==prefix)||entries.has(prefix)||(index===parts.length-1&&dirs.has(prefix)))
          throw Error('插件包包含重复路径');
        if(index<parts.length-1)dirs.add(prefix);
        folded.set(key,prefix);
      }
      total+=entry.uncompressedSize;
      if(total>limits.total||entry.uncompressedSize>(metadata.has(path)?limits.metadata:limits.file)||
        entry.uncompressedSize>Math.max(1,entry.compressedSize)*limits.ratio)throw Error('插件包解压限制超出');
      const local=await zip.readLocalFileHeaderPromise(entry);
      if(!local.fileName.equals(entry.fileNameRaw)||local.generalPurposeBitFlag!==entry.generalPurposeBitFlag||
        local.compressionMethod!==entry.compressionMethod)throw Error('插件包 ZIP 文件头不一致');
      entries.set(path,entry);
    }
    async function read(path,expected,keep=false){
      const entry=entries.get(path);
      if(!entry||(expected&&expected.bytes!==entry.uncompressedSize))throw Error('插件文件完整性验证失败');
      const stream=await zip.openReadStreamPromise(entry);
      const stop=()=>stream.destroy(signal.reason);
      signal.addEventListener('abort',stop,{once:true});
      const hash=createHash('sha256'), parts=[];
      try{
        signal.throwIfAborted();
        for await(const buffer of stream){hash.update(buffer);if(keep)parts.push(buffer);}
      }finally{signal.removeEventListener('abort',stop);stream.destroy();}
      if(expected&&hash.digest('hex')!==expected.sha256)throw Error('插件文件完整性验证失败：'+path);
      return keep?Buffer.concat(parts):undefined;
    }
    // v1 archives produced by earlier tools may carry unused signature metadata.
    entries.delete('signature.json');
    const expected=indexIntegrity(parse(await read('integrity.json',null,true)));
    if(entries.size!==expected.size+1)throw Error('插件文件完整性清单与档案不符');
    const manifestBytes=await read('manifest.json',expected.get('manifest.json'),true);
    const manifest=validateManifest(parse(manifestBytes),expected,platform);
    for(const [path,item] of expected)if(path!=='manifest.json')await read(path,item);
    const digest=await sha256(archive);
    signal.throwIfAborted();
    if(extractTo){
      await fs.mkdir(extractTo,{mode:0o700});
      for(const [path,entry] of entries){
        signal.throwIfAborted();
        const target=join(extractTo,path);
        await fs.mkdir(dirname(target),{recursive:true,mode:0o700});
        const stream=await zip.openReadStreamPromise(entry);
        await pipeline(stream,createWriteStream(target,{flags:'wx',mode:0o600}),{signal});
      }
    }
    return {manifest,digest,files:expected};
  }finally{zip.close();}
}

async function verifyInstalled(directory,archive,{digest,...options}){
  const pack=await readPluginPackage(archive,options);
  if(pack.digest!==digest)throw Error('已安装包摘要不符');
  const root=await fs.realpath(directory);
  const expected=new Set(pack.files.keys());
  for(const entry of await fs.readdir(directory,{recursive:true,withFileTypes:true})){
    if(entry.isDirectory())continue;
    const file=join(entry.parentPath,entry.name);
    const path=file.slice(directory.length+1);
    if(!entry.isFile()||!expected.delete(path)&&!['integrity.json','signature.json'].includes(path))
      throw Error('已安装目录含多余或不支持的文件');
  }
  if(expected.size)throw Error('已安装目录缺少清单中的文件');
  for(const [path,entry] of pack.files){
    const file=join(directory,path);
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.nlink!==1||stat.size!==entry.bytes||
      await fs.realpath(file)!==resolve(root,path)||await sha256(file)!==entry.sha256)throw Error('已安装文件完整性验证失败');
  }
  return pack;
}
module.exports={readPluginPackage,verifyInstalled,sha256,fileType,digestPattern};
