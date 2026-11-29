import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

assert.equal(process.platform,'darwin');
const temp=await mkdtemp(join(tmpdir(),'omw-web-session-'));
const bundle=join(temp,'Workbench Session Probe.app');
const electron=fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app',import.meta.url));
const source=process.argv[2]?join(resolve(process.argv[2]),'Contents/Resources/app'):fileURLToPath(new URL('../../',import.meta.url));
const plugin=process.argv[3]?resolve(process.argv[3]):'';
try{
  execFileSync('ditto',[electron,bundle]);
  const info=join(bundle,'Contents/Info.plist');
  execFileSync('plutil',['-replace','LSBackgroundOnly','-bool','YES',info]);
  const app=join(bundle,'Contents/Resources/app');
  await mkdir(app);
  await writeFile(join(app,'package.json'),JSON.stringify({name:'omw-session-probe',main:'probe.cjs'}));
  await copyFile(new URL('./probe.cjs',import.meta.url),join(app,'probe.cjs'));
  execFileSync('codesign',['--force','--deep','--sign','-',bundle],{stdio:'ignore'});
  execFileSync('openssl',[
    'req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-keyout',join(temp,'test.key'),'-out',join(temp,'test.crt')
  ],{stdio:'ignore'});

  for(const phase of ['login','reopen','signed-out','host']){
    execFileSync(join(bundle,'Contents/MacOS/Electron'),[
      '--disable-gpu','--no-first-run','--disable-background-networking','--use-mock-keychain'
    ],{
      env:{...process.env,OMW_WEB_SESSION_DIRECTORY:temp,OMW_WEB_SESSION_PHASE:phase,
        OMW_WEB_SESSION_SOURCE:source,OMW_WEB_SESSION_PLUGIN:plugin},
      timeout:25000,killSignal:'SIGKILL',stdio:'inherit'
    });
  }
}finally{await rm(temp,{recursive:true,force:true});}
