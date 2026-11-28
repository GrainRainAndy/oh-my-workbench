#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import semver from 'semver';
import {buildPlugin} from './build.mjs';
import {packPlugin} from './pack.mjs';
import verifier from '../host-core/src/installer/package.cjs';

const usage=`Usage:
  omw-plugin build <source> <new build directory>
  omw-plugin check-all [plugins/]
  omw-plugin release <plugin-tag> <new release directory>
  omw-plugin verify <asset.omwplugin>
`;
const [command,first,second]=process.argv.slice(2);
function releaseTag(tag){
  const parts=/^([a-z][a-z0-9-]*)-v(.+)$/.exec(tag??'');
  if(!parts||semver.valid(parts[2])!==parts[2])throw Error('Expected a tag such as scratchpad-v1.0.0.');
  return {directory:parts[1],version:parts[2]};
}
async function checkAll(root){
  const temp=await mkdtemp(join(tmpdir(),'omw-author-check-'));
  try{
    for(const entry of await readdir(root,{withFileTypes:true})){
      if(entry.isDirectory())await buildPlugin(join(root,entry.name),join(temp,entry.name));
    }
  }finally{await rm(temp,{recursive:true,force:true});}
}
async function release(tag,destination){
  const {directory,version}=releaseTag(tag);
  const source=resolve('plugins',directory);
  const manifest=JSON.parse(await readFile(join(source,'manifest.json'),'utf8'));
  if(manifest.version!==version)throw Error('The Git tag version must match the manifest.');
  const temp=await mkdtemp(join(tmpdir(),'omw-author-release-'));
  await mkdir(destination);
  try{
    const build=join(temp,'built');
    await buildPlugin(source,build);
    const archive=join(destination,directory+'-'+version+'.omwplugin');
    await packPlugin(build,archive);
    const result=await verifier.readPluginPackage(archive,{platform:'darwin/arm64'});
    await writeFile(join(destination,'SHA256SUMS'),result.digest+'  '+basename(archive)+'\n');
    await writeFile(join(destination,'release-record.json'),JSON.stringify({
      plugin:result.manifest.id,version,sha256:result.digest,hostApi:result.manifest.hostApi,
      uiRuntime:result.manifest.uiRuntime??null,databaseVersion:result.manifest.databaseVersion??null,
      platforms:result.manifest.platforms,tag,commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
      lockSha256:createHash('sha256').update(await readFile('package-lock.json')).digest('hex'),
      tools:JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version,
      node:process.version,testStatus:process.env.OMW_AUTHOR_CHECKS_PASSED==='1'?'passed in release workflow':'unverified'
    },null,2)+'\n');
    await cp(join(source,'CHANGELOG.md'),join(destination,'CHANGELOG.md'));
  }finally{await rm(temp,{recursive:true,force:true});}
}
try{
  if(command==='build'&&first&&second)await buildPlugin(first,second);
  else if(command==='check-all')await checkAll(first??'plugins');
  else if(command==='release'&&first&&second)await release(first,second);
  else if(command==='verify'&&first&&!second){
    const pack=await verifier.readPluginPackage(first,{platform:'darwin/arm64'});
    console.log(pack.digest+'  '+basename(first));
  }else if(command==='--help'||command===undefined)console.log(usage);
  else throw Error(usage);
}catch(error){console.error(error.message);process.exitCode=1;}
