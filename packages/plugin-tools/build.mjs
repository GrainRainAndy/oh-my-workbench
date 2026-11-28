import {build} from 'esbuild';
import {isBuiltin} from 'node:module';
import {cp,lstat,mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,extname,isAbsolute,join,relative,resolve} from 'node:path';
import format from '../sdk/plugin-format.cjs';

const shared=['react','react-dom','react-dom/client','react/jsx-runtime','@omw/sdk','@omw/ui-kit'];
const assetTypes=['.png','.jpg','.jpeg','.webp','.gif','.svg','.avif','.woff','.woff2'];
export async function buildPlugin(source,output){
  source=await realpath(source);
  output=resolve(output);
  const manifest=JSON.parse(await readFile(join(source,'manifest.json'),'utf8'));
  if(typeof manifest.id!=='string'||!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(manifest.id))throw Error('Invalid plugin ID.');
  const existsInside=async path=>{
    const actual=relative(source,await realpath(path));
    return actual!==''&&actual!=='..'&&!actual.startsWith('../')&&!isAbsolute(actual);
  };
  const boundary={
    name:'plugin-dependencies',
    setup(bundler){
      bundler.onResolve({filter:/.*/},async args=>{
        if(!args.importer||args.pluginData?.verified)return;
        if(/^https?:|^\/\//i.test(args.path))throw Error('Remote imports are outside the plugin package.');
        if(isAbsolute(args.path))throw Error('Absolute imports are outside the plugin package.');
        if(args.path.startsWith('.')){
          const importer=await existsInside(args.importer);
          if(importer){
            const candidate=await bundler.resolve(args.path,{resolveDir:args.resolveDir,kind:args.kind,pluginData:{verified:true}});
            if(candidate.errors.length||!candidate.path||!await existsInside(candidate.path))throw Error('Import is outside the plugin directory: '+args.path);
            return {path:candidate.path,namespace:candidate.namespace,suffix:candidate.suffix};
          }
        }
        if(args.path.startsWith('@omw/')&&!shared.includes(args.path))
          throw Error('Import an explicitly published OhMyWorkbench SDK entry.');
        if(args.path==='electron'||args.path.startsWith('react/')&&!shared.includes(args.path))
          throw Error('Unsupported runtime import: '+args.path);
        if(isBuiltin(args.path)&&bundler.initialOptions.platform!=='node')
          throw Error('Node imports are unavailable in plugin views.');
      });
    }
  };
  const common={bundle:true,minify:true,format:'esm',write:false,metafile:true,sourcemap:false,
    legalComments:'inline',absWorkingDir:source,plugins:[boundary],
    loader:Object.fromEntries(assetTypes.map(extension=>[extension,'file']))};
  const entries={};
  const uiResources=[],styles=[];
  const paths=new Set(['manifest.json','LICENSE']);
  await mkdir(output,{mode:0o700});
  for(const [kind,entry] of Object.entries(manifest.entrypoints??{})){
    if(!['view','backend','migrate'].includes(kind)||typeof entry!=='string'||isAbsolute(entry)||
      !await existsInside(resolve(source,entry)))throw Error('Invalid source entrypoint.');
    const browser=kind==='view';
    const extension=browser?'.js':'.mjs';
    const destination='dist/'+(browser?'ui':'node');
    const result=await build({...common,entryPoints:{[kind]:resolve(source,entry)},outdir:join(output,destination),
      platform:browser?'browser':'node',target:browser?'chrome146':'node24',jsx:'automatic',splitting:browser,
      external:browser?shared:[],outExtension:{'.js':extension},assetNames:'assets/[name]-[hash]'});
    entries[kind]=destination+'/'+kind+extension;
    for(const file of result.outputFiles){
      const path=relative(output,file.path);
      await mkdir(dirname(file.path),{recursive:true});
      const css=browser&&extname(path)==='.css';
      const data=css?'@scope ([data-plugin-view="'+manifest.id+'"]) {\n'+file.text+'\n}\n':file.contents;
      await writeFile(file.path,data,{flag:'wx'});
      paths.add(format.packagePath(path));
      if(browser)uiResources.push(path);
      if(css)styles.push(path);
    }
  }
  if((await lstat(join(source,'LICENSE'))).isFile())await cp(join(source,'LICENSE'),join(output,'LICENSE'),{errorOnExist:true,force:false});
  delete manifest.uiResources;
  delete manifest.styles;
  const packed={...manifest,entrypoints:entries,...(uiResources.length?{uiResources,styles}:{})};
  format.validateManifest(packed,paths);
  await writeFile(join(output,'manifest.json'),JSON.stringify(packed,null,2));

}
