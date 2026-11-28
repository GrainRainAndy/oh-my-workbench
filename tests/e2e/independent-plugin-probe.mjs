// The probe runs in a separate LSBackgroundOnly Electron bundle with an offscreen window.
// Pass the signed production .app to test its shipped modules without modifying it.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,readdir,readlink,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {buildPlugin} from '../../packages/plugin-tools/build.mjs';
import {packPlugin} from '../../packages/plugin-tools/pack.mjs';

if(!process.argv[2])throw Error('Pass a packaged macOS .app.');
const release=resolve(process.argv[2]);
const archives=process.argv.slice(3);
const examples=['pure-view','pure-backend','scratchpad'];
if(archives.length&&archives.length!==examples.length)throw Error('Pass View, Format, and Scratchpad packages in that order.');
const packaged=join(release,'Contents/Resources/app');
const fixtures=resolve('tests/fixtures/independent-plugin');
const probe=resolve('tests/e2e/independent-plugin-probe.cjs');
const temp=await mkdtemp(join(tmpdir(),'omw-independent-probe-'));
async function hashBundle(directory){
  const hash=createHash('sha256');
  for(const entry of (await readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
    const path=join(directory,entry.name);
    hash.update(entry.name).update('\0');
    if(entry.isDirectory())hash.update(await hashBundle(path));
    else if(entry.isSymbolicLink())hash.update(await readlink(path));
    else hash.update(await readFile(path));
  }
  return hash.digest('hex');
}
try{
  const original=await hashBundle(release);
  for(const [index,id] of examples.entries()){
    const archive=join(temp,id+'.omwplugin');
    if(archives.length){
      await copyFile(resolve(archives[index]),archive);
      continue;
    }
    const source=join(temp,'author',id);
    await mkdir(source,{recursive:true});
    execFileSync('ditto',[join(fixtures,id),source]);
    await buildPlugin(source,join(temp,id));
    await packPlugin(join(temp,id),archive);
  }
  const harness=join(temp,'Plugin Runtime Probe.app');
  execFileSync('ditto',[resolve('node_modules/electron/dist/Electron.app'),harness]);
  const info=join(harness,'Contents/Info.plist');
  execFileSync('plutil',['-replace','LSBackgroundOnly','-bool','YES',info]);
  const app=join(harness,'Contents/Resources/app');
  await mkdir(app);
  await writeFile(join(app,'package.json'),JSON.stringify({name:'omw-probe',main:'probe.cjs'}));
  await copyFile(probe,join(app,'probe.cjs'));
  execFileSync('codesign',['--force','--deep','--sign','-',harness],{stdio:'ignore'});
  const output=spawnSync(join(harness,'Contents/MacOS/Electron'),['--disable-gpu','--no-first-run'],{
    env:{...process.env,OMW_PROBE_RELEASE:packaged,OMW_PROBE_DIRECTORY:temp},
    timeout:25000,killSignal:'SIGKILL',stdio:'inherit'
  });
  if(output.error)throw output.error;
  assert.equal(output.status,0);
  assert.equal(await hashBundle(release),original);
  console.log('Production host SHA-256 unchanged',original);
}finally{await rm(temp,{recursive:true,force:true});}
