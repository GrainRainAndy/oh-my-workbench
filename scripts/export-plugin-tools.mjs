import {execFileSync} from 'node:child_process';
import {cp,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const output=resolve(process.argv[2]??'release/plugin-tools');
const stage=await mkdtemp(join(tmpdir(),'omw-plugin-tools-'));
try{
  const sources={
    'plugin-tools/package.json':'package.json',
    'plugin-tools/cli.mjs':'plugin-tools/cli.mjs',
    'plugin-tools/build.mjs':'plugin-tools/build.mjs',
    'plugin-tools/pack.mjs':'plugin-tools/pack.mjs',
    'sdk/plugin-format.cjs':'sdk/plugin-format.cjs',
    'sdk/plugin-manifest.v1.json':'sdk/plugin-manifest.v1.json',
    'sdk/runtime.mjs':'sdk/runtime.mjs',
    'sdk/public.d.ts':'sdk/public.d.ts',
    'sdk/ui-kit.d.mts':'sdk/ui-kit.d.mts',
    'sdk/src':'sdk/src',
    'host-core/src/installer/package.cjs':'host-core/src/installer/package.cjs'
  };
  for(const [source,destination] of Object.entries(sources)){
    await mkdir(dirname(join(stage,destination)),{recursive:true});
    await cp(join(root,'packages',source),join(stage,destination),{recursive:true});
  }
  await mkdir(output,{recursive:true});
  execFileSync('npm',['pack','--ignore-scripts','--pack-destination',output],{cwd:stage,stdio:'inherit'});
}finally{await rm(stage,{recursive:true,force:true});}
