import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const fromHere=path=>fileURLToPath(new URL(path,import.meta.url));
const runtime={
  'react':['react','./runtime/react.mjs'],
  'react-dom':['react-dom','./runtime/react-dom.mjs'],
  'react-dom/client':['react-dom-client','./runtime/react-dom-client.mjs'],
  'react/jsx-runtime':['jsx-runtime','./runtime/jsx-runtime.mjs'],
  '@omw/sdk':['sdk','../../packages/sdk/runtime.mjs'],
  '@omw/ui-kit':['ui-kit','../../packages/ui-kit/src/index.jsx']
};
const imports=JSON.stringify({imports:Object.fromEntries(Object.entries(runtime).map(([id,[name]])=>[id,'./assets/runtime-'+name+'.js']))});
const hash=createHash('sha256').update(imports).digest('base64');
const inputs=Object.fromEntries(Object.values(runtime).map(([name,path])=>['runtime-'+name,fromHere(path)]));

export default {
  plugins:[{
    name:'workbench-ui-runtime',
    transformIndexHtml:{
      order:'pre',
      handler:html=>html.replace("script-src 'self';",`script-src 'self' 'sha256-${hash}';`)
        .replace('<script type="module"',`<script type="importmap">${imports}</script><script type="module"`)
    }
  }],
  build: {
    manifest:true,
    license:{fileName:'renderer-licenses.md'},
    rollupOptions:{
      input:{index:fromHere('./index.html'),...inputs},
      preserveEntrySignatures:'strict',
      output:{entryFileNames:chunk=>chunk.name.startsWith('runtime-')?'assets/[name].js':'assets/[name]-[hash].js'}
    }
  }
};
