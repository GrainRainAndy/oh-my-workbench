import assert from 'node:assert/strict';
import test from 'node:test';
import {validateManifest} from '../../packages/sdk/plugin-format.cjs';

const origin='https://education.example';
const login='https://login.example';
const declaration={origins:[origin,login],requests:[{origin,path:'/app/api/',methods:['GET','POST']}]};

test('web sessions require their own capability, view and canonical allowlists',()=>{
  const manifest={schemaVersion:1,packageFormat:1,id:'personal.example',name:'Example',publisher:'Example',
    version:'1.0.0',hostApi:'^1.2.0',uiRuntime:'^1.0.0',platforms:['darwin/arm64'],
    entrypoints:{view:'dist/ui/view.js',backend:'dist/node/backend.mjs'},uiResources:['dist/ui/view.js'],
    views:[{type:'example',title:'Example'}],requestedCapabilities:['webSession.use'],webSession:declaration};
  const files=new Set(Object.values(manifest.entrypoints));
  assert.equal(validateManifest(manifest,files),manifest);
  for(const override of [
    {requestedCapabilities:[]},
    {webSession:undefined},
    {hostApi:'^1.1.0'},
    {webSession:{...declaration,origins:[origin+'/'] }},
    {webSession:{...declaration,requests:[{origin:login,path:'/../all',methods:['GET']}]}},
    {webSession:{...declaration,requests:[{origin:'https://other.example',path:'/abc',methods:['GET']}]}},
    {webSession:{...declaration,requests:[{origin,path:'/',methods:['GET']}]}},
  ])assert.throws(()=>validateManifest({...manifest,...override},files));
});

test('broker validates scoped requests and returns bounded text with no session headers',async()=>{
  const {fetchWebSession}=await import('../../apps/desktop/web-session.cjs');
  const transport=async (url,options)=>{
    assert.equal(url,origin+'/app/api/items?term=2026');
    assert.equal(options.credentials,'include');
    assert.equal(options.redirect,'manual');
    return new Response('[]',{headers:{'content-type':'application/json','set-cookie':'token=private'}});
  };
  assert.deepEqual(await fetchWebSession(declaration,transport,{url:origin+'/app/api/items?term=2026'}),{
    status:200,contentType:'application/json',body:'[]'
  });
  for(const request of [
    {url:origin+'/app/api-private/items'},
    {url:origin+'/app/api/%2e%2e/private'},
    {url:origin+'/app/api/%252e%252e/private'},
    {url:origin+'/app/api/items',headers:{cookie:'token=override'}},
    {url:origin+'/app/api/items',method:'DELETE'},
    {url:origin+'/app/api/items',body:'x=1'},
    {url:login+'/app/api/items'},
  ])await assert.rejects(fetchWebSession(declaration,()=>assert.fail('request escaped scope'),request));
  assert.deepEqual(await fetchWebSession(declaration,async()=>new Response(null,{status:302,headers:{location:login+'/login'}}),{
    url:origin+'/app/api/items'
  }),{status:302,contentType:'',body:''});
  await assert.rejects(fetchWebSession(declaration,async()=>new Response('x'.repeat(2*1024*1024+1)),{
    url:origin+'/app/api/items'
  }),/响应过大/);
});
