import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require=createRequire(import.meta.url);
const source={repo:'grainrainandy/omw-plugins',prefix:'calendar'};
const repo='https://github.com/GrainRainAndy/omw-plugins';
const api='https://api.github.com/repos/grainrainandy/omw-plugins/releases';
const id='workbench.calendar';
const digest='b'.repeat(64);

function fixture(version,{prefix='calendar',fields={},metadata={}}={}){
  const tag=`${prefix}-v${version}`;
  const asset=name=>({name,state:'uploaded',browser_download_url:`${repo}/releases/download/${tag}/${name}`});
  const archive={...asset(`${prefix}-${version}.omwplugin`),digest:`sha256:${digest}`};
  const recordAsset=asset('release-record.json');
  const release={tag_name:tag,draft:false,prerelease:false,html_url:`${repo}/releases/tag/${tag}`,
    body:'## Release notes',assets:[archive,recordAsset],...metadata};
  const record={plugin:id,version,sha256:digest,hostApi:'^1.0.0',uiRuntime:'^1.0.0',platforms:['darwin/arm64'],tag,...fields};
  return {release,record,archive,recordAsset};
}

function updates(responses){
  const {createReleaseUpdates}=require('../../packages/host-core/src/installer/releases.cjs');
  return createReleaseUpdates({platform:'darwin/arm64',async readJson(url,{signal}){
    signal.throwIfAborted();
    assert.ok(responses.has(url),`unexpected request: ${url}`);
    return responses.get(url);
  }});
}

test('only canonical GitHub release links identify a repository and tag series',()=>{
  const {githubReleaseLocation}=require('../../packages/host-core/src/installer/releases.cjs');
  assert.deepEqual(githubReleaseLocation(`${repo}/releases/tag/calendar-v1.0.0`),{source,version:'1.0.0',asset:false});
  assert.deepEqual(githubReleaseLocation(`${repo}/releases/download/calendar-v1.0.0/calendar-1.0.0.omwplugin`),
    {source,version:'1.0.0',asset:true});
  assert.equal(githubReleaseLocation(`${repo}/releases/tag/calendar-v2.0.0-beta.1`).version,'2.0.0-beta.1');
  assert.equal(githubReleaseLocation(`${repo}/releases/tag/calendar-v2.0.0+build.1`).version,'2.0.0+build.1');
  for(const invalid of [
    `${repo}/releases/tag/calendar-v1.0.0/`,`${repo}/releases/tag/calendar-v1.0.0?`,
    `${repo}/releases/tag/calendar-v1.0.0#`,`${repo}/releases/tag/calendar-v1.0.0\n`,
    `${repo}/releases/tag/Calendar-v1.0.0`,`${repo}/releases/tag/calendar-v01.0.0`,
    `${repo}/releases/tag/v1.0.0`,`${repo}/releases/tag/calendar-v1.0`,
    `${repo}/releases/download/calendar-v1.0.0/a%2Fb.omwplugin`,
    `${repo}/releases/download/calendar-v1.0.0/release-record.json`,
    `${repo}/other/../releases/tag/calendar-v1.0.0`,
    'https://@github.com/owner/repo/releases/tag/calendar-v1.0.0',
    'https://github.com:443/owner/repo/releases/tag/calendar-v1.0.0',
    'https://github.com.example.org/owner/repo/releases/tag/calendar-v1.0.0',
    'https://github.com/owner/repo/releases/latest',
  ]) assert.equal(githubReleaseLocation(invalid),null,invalid);
});

test('an exact release candidate uses the verified asset URL and preserves manual compatibility checks',async()=>{
  const {release,record,archive,recordAsset}=fixture('2.0.0',{fields:{hostApi:'^2.0.0',platforms:['linux/x64']}});
  const service=updates(new Map([[`${api}/tags/calendar-v2.0.0`,release],[recordAsset.browser_download_url,record]]));
  assert.deepEqual(await service.release(source,'2.0.0'),{
    id,version:'2.0.0',digest,url:archive.browser_download_url,releaseNotes:'## Release notes',
  });
  assert.equal(await updates(new Map([[`${api}/tags/calendar-v2.0.0`,null]])).release(source,'2.0.0'),null);
});

test('unexpected release paths, upload state, asset counts and contradictory record fields do not produce candidates',async()=>{
  for(const [name,alter] of [
    ['draft',({release})=>{release.draft=true;}],
    ['tag page',({release})=>{release.html_url=`${repo}/releases/tag/calendar-v3.0.0`;}],
    ['archive origin',({archive})=>{archive.browser_download_url='https://example.org/calendar-2.0.0.omwplugin';}],
    ['archive path',({archive})=>{archive.browser_download_url=archive.browser_download_url.replace('calendar-v2.0.0','calendar-v3.0.0');}],
    ['archive filename',({archive})=>{archive.name='else-2.0.0.omwplugin';}],
    ['record repository',({recordAsset})=>{recordAsset.browser_download_url=recordAsset.browser_download_url.replace('omw-plugins','other');}],
    ['upload state',({recordAsset})=>{recordAsset.state='starter';}],
    ['multiple archives',({release,archive})=>{release.assets.push({...archive,name:'second.omwplugin'});}],
    ['record sha256',({record})=>{record.sha256='c'.repeat(64);}],
    ['record tag',({record})=>{record.tag='todo-v2.0.0';}],
    ['record version',({record})=>{record.version='3.0.0';}],
    ['malformed compatibility',({record})=>{record.hostApi='newest';}],
  ]){
    const metadata=fixture('2.0.0');
    const responses=new Map([[`${api}/tags/calendar-v2.0.0`,metadata.release],
      [metadata.recordAsset.browser_download_url,metadata.record]]);
    alter(metadata);
    assert.equal(await updates(responses).release(source,'2.0.0'),null,name);
  }
});

test('latest excludes unrelated and unstable releases before reading records and picks the highest compatible version',async()=>{
  const wrongPlugin=fixture('6.0.0',{fields:{plugin:'workbench.todo'}});
  const incompatibleHost=fixture('5.0.0',{fields:{hostApi:'^3.0.0'}});
  const incompatibleUi=fixture('4.0.0',{fields:{uiRuntime:'^2.0.0'}});
  const incompatiblePlatform=fixture('3.0.0',{fields:{platforms:['linux/x64']}});
  const highest=fixture('2.10.0',{fields:{uiRuntime:null}});
  const lower=fixture('2.9.0');
  const other=fixture('100.0.0',{prefix:'calendar-advanced'});
  const pre=fixture('100.0.0-beta');
  const markedPre=fixture('99.0.0',{metadata:{prerelease:true}});
  const draft=fixture('98.0.0',{metadata:{draft:true}});
  const old=fixture('1.0.0');
  const pageOne=[other,pre,markedPre,draft,old,lower,...Array.from({length:24},(_,i)=>fixture(`${i+1}.0.0`,{prefix:'todo'}))];
  const pageTwo=[incompatibleUi,highest,incompatibleHost,wrongPlugin,incompatiblePlatform];
  const responses=new Map([[`${api}?per_page=30&page=1`,pageOne.map(item=>item.release)],
    [`${api}?per_page=30&page=2`,pageTwo.map(item=>item.release)]]);
  for(const item of pageTwo)responses.set(item.recordAsset.browser_download_url,item.record);
  assert.deepEqual(await updates(responses).latest(source,id,'1.0.0'),{
    id,version:'2.10.0',digest,url:highest.archive.browser_download_url,releaseNotes:'## Release notes',
  });
});

test('latest reports when results exceed the bounded scan',async()=>{
  const unrelated=Array.from({length:30},(_,i)=>fixture(`${i+1}.0.0`,{prefix:'todo'}).release);
  const responses=new Map([1,2,3,4].map(page=>[`${api}?per_page=30&page=${page}`,unrelated]));
  await assert.rejects(updates(responses).latest(source,id,'1.0.0'),/范围|过多/);
});

test('invalid source coordinates never authorize a request',async()=>{
  const service=updates(new Map());
  await assert.rejects(service.latest({repo:'github.com/owner/repo',prefix:source.prefix},id,'1.0.0'),/来源/);
  await assert.rejects(service.release({...source,prefix:'../calendar'},'2.0.0'),/来源/);
});

test('cancellation stops release checks before requesting further data',async()=>{
  const reason=Error('cancelled');
  const {createReleaseUpdates}=require('../../packages/host-core/src/installer/releases.cjs');
  const controller=new AbortController();
  const {release}=fixture('2.0.0');
  const service=createReleaseUpdates({platform:'darwin/arm64',async readJson(url){
    assert.equal(url,`${api}/tags/calendar-v2.0.0`);
    controller.abort(reason);
    return release;
  }});
  await assert.rejects(service.release(source,'2.0.0',controller.signal),error=>error===reason);
});

test('a cancelled check settles even while the metadata reader is pending',async()=>{
  const {createReleaseUpdates}=require('../../packages/host-core/src/installer/releases.cjs');
  const controller=new AbortController();
  const reason=Error('cancelled');
  const service=createReleaseUpdates({platform:'darwin/arm64',readJson:()=>new Promise(()=>{})});
  const result=service.release(source,'2.0.0',controller.signal);
  controller.abort(reason);
  let timer;
  try{
    const watchdog=new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('release check stayed pending')),200);
    });
    await assert.rejects(Promise.race([result,watchdog]),error=>error===reason);
  }finally{clearTimeout(timer);}
});

test('the JSON transport refuses non-public HTTPS destinations before connecting',async()=>{
  const {readRemoteJson}=require('../../packages/host-core/src/installer/download.cjs');
  await assert.rejects(readRemoteJson('https://127.0.0.1/data.json'),/公开网络/);
  await assert.rejects(readRemoteJson('http://github.com/data.json'),/HTTPS/);
});

test('GitHub Release transport accepts only benchmark Fake-IP ranges on the expected HTTPS endpoints',()=>{
  const {downloadAddressAllowed}=require('../../packages/host-core/src/installer/download.cjs');
  const metadata=new URL(`${api}?per_page=30&page=1`);
  const asset=new URL(`${repo}/releases/download/calendar-v1.0.0/calendar-1.0.0.omwplugin`);
  const cdn=new URL('https://release-assets.githubusercontent.com/example');
  for(const address of ['198.18.0.1','198.19.255.254','2001:2::1']){
    assert.equal(downloadAddressAllowed(metadata,address,'api'),true);
    assert.equal(downloadAddressAllowed(asset,address,'asset'),true);
    assert.equal(downloadAddressAllowed(cdn,address,'asset'),true);
    assert.equal(downloadAddressAllowed(metadata,address,'asset'),false);
    assert.equal(downloadAddressAllowed(asset,address),false);
    assert.equal(downloadAddressAllowed(new URL('https://github.com.example.org/file'),address,'asset'),false);
  }
  for(const address of ['127.0.0.1','192.168.0.1','169.254.169.254','100.64.0.1','::1','fc00::1','::ffff:198.18.0.1','2001:2:1::1']){
    assert.equal(downloadAddressAllowed(metadata,address,'api'),false,address);
    assert.equal(downloadAddressAllowed(asset,address,'asset'),false,address);
  }
});

test('only validated release requests select GitHub metadata and assets transport',async()=>{
  const {createReleaseUpdates}=require('../../packages/host-core/src/installer/releases.cjs');
  const {release,record,recordAsset}=fixture('2.0.0');
  const requested=[];
  const updates=createReleaseUpdates({platform:'darwin/arm64',async readJson(url,options){
    requested.push([url,options.githubRelease]);
    return url===recordAsset.browser_download_url?record:[release];
  }});
  assert.equal((await updates.latest(source,id,'1.0.0')).version,'2.0.0');
  assert.deepEqual(requested,[[`${api}?per_page=30&page=1`,'api'],[recordAsset.browser_download_url,'asset']]);
});
