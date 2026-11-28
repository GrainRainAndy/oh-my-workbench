import {createHash,randomUUID} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {link,lstat,readdir,readFile,rm} from 'node:fs/promises';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {pathToFileURL} from 'node:url';
import yazl from 'yazl';
import format from '../sdk/plugin-format.cjs';
import verifier from '../host-core/src/installer/package.cjs';

export async function packPlugin(source,archive,{compress=true}={}){
  source=resolve(source);
  const zip=new yazl.ZipFile();
  const mode=0o100644,mtime=new Date('2000-01-01T00:00:00Z');
  const files=new Map(), folded=new Set();
  let total=0;
  const entries=(await readdir(source,{recursive:true,withFileTypes:true})).sort((a,b)=>
    join(a.parentPath,a.name).localeCompare(join(b.parentPath,b.name),'en'));
  for(const item of entries){
    if(item.isDirectory())continue;
    const file=join(item.parentPath,item.name);
    const path=format.packagePath(relative(source,file));
    const canonical=path.toUpperCase().normalize('NFC');
    if(!item.isFile()||folded.has(canonical)||!verifier.fileType(path)||['integrity.json','signature.json'].includes(path))
      throw Error('Unsupported or duplicate plugin file: '+path);
    folded.add(canonical);
    const stat=await lstat(file);
    total+=stat.size;
    if(stat.nlink!==1||stat.size>(path==='manifest.json'?format.limits.metadata:format.limits.file)||
      total>format.limits.total||files.size>=format.limits.entries-1)throw Error('Plugin package limits exceeded.');
    const data=await readFile(file);
    if(data.length!==stat.size)throw Error('Plugin file changed during packaging.');
    files.set(path,{path,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')});
    zip.addBuffer(data,path,{compressionLevel:compress&&data.length<1024*1024?1:0,mtime,mode,forceDosTimestamp:true});
  }
  const manifest=JSON.parse(await readFile(join(source,'manifest.json'),'utf8'));
  format.validateManifest(manifest,files);
  const integrity=Buffer.from(JSON.stringify({version:1,files:[...files.values()]}));
  if(integrity.length>format.limits.metadata)throw Error('Plugin integrity document exceeds the size limit.');
  zip.addBuffer(integrity,'integrity.json',{compress:false,mtime,mode,forceDosTimestamp:true});
  const temporary=join(dirname(archive),'.'+basename(archive)+'.'+randomUUID());
  try{
    const writing=pipeline(zip.outputStream,createWriteStream(temporary,{flags:'wx',mode:0o600}));
    zip.end();
    await writing;
    await verifier.readPluginPackage(temporary,{platform:'darwin/arm64'});
    await link(temporary,archive);
  }finally{await rm(temporary,{force:true});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [source,archive]=process.argv.slice(2);
  if(!source||!archive)throw Error('Usage: node pack.mjs <directory> <output.omwplugin>');
  await packPlugin(source,archive);
}
