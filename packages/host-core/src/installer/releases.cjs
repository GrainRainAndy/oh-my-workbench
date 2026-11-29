const semver=require('semver');
const {addAbortListener}=require('node:events');
const {HOST_API,UI_RUNTIME}=require('../../../sdk/plugin-format.cjs');
const {readRemoteJson}=require('./download.cjs');

const repoPattern=/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;
const prefixPattern=/^[a-z][a-z0-9-]{0,127}$/;
const pluginIdPattern=/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const digestPattern=/^[a-f0-9]{64}$/;
const pageSize=30,maxPages=3,deadlineMs=12000;

function canonicalRepo(repo){
  if(typeof repo!=='string'||repo!==repo.trim()||!repoPattern.test(repo)||/\/\.{1,2}$/.test(repo))return null;
  return repo.toLowerCase();
}
function canonicalVersion(version){
  const parsed=semver.parse(version);
  return Boolean(parsed&&version===parsed.version+(parsed.build.length?'+'+parsed.build.join('.'):''));
}
function releasePath(input){
  if(typeof input!=='string'||input.length>1024||input!==input.trim())return null;
  const parts=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/(tag|download)\/([A-Za-z0-9.+-]+)(?:\/([A-Za-z0-9][A-Za-z0-9._+-]{0,240}))?$/.exec(input);
  if(!parts)return null;
  const [,ownerRepo,route,tag,assetName]=parts;
  const repo=canonicalRepo(ownerRepo);
  if(!repo||(route==='download')!==Boolean(assetName))return null;
  return {repo,tag,assetName};
}
function githubReleaseLocation(input){
  const location=releasePath(input);
  if(!location||location.assetName&&!location.assetName.endsWith('.omwplugin'))return null;
  const versionTag=/^([a-z][a-z0-9-]{0,127})-v(.+)$/.exec(location.tag);
  if(!versionTag||!canonicalVersion(versionTag[2]))return null;
  return {source:{repo:location.repo,prefix:versionTag[1]},version:versionTag[2],asset:Boolean(location.assetName)};
}
function sourceCoordinates(source){
  const repo=canonicalRepo(source?.repo);
  const prefix=source?.prefix;
  if(!repo||typeof prefix!=='string'||prefix!==prefix.trim()||!prefixPattern.test(prefix))throw Error('GitHub 插件来源无效');
  return {repo,prefix};
}
function matchesPath(input,repo,tag,assetName){
  const location=releasePath(input);
  return location?.repo===repo&&location.tag===tag&&location.assetName===assetName;
}
function metadataDigest(asset){
  if(asset.digest==null)return undefined;
  if(typeof asset.digest!=='string'||asset.digest.length!==71||!asset.digest.startsWith('sha256:'))return null;
  const digest=asset.digest.slice(7);
  return digestPattern.test(digest)?digest:null;
}
function range(value){return typeof value==='string'&&value.length>0&&value.length<=160&&Boolean(semver.validRange(value));}
function validRecord(record,version,tag){
  return record&&record.tag===tag&&record.version===version&&typeof record.plugin==='string'&&
    record.plugin.length<=120&&record.plugin===record.plugin.trim()&&pluginIdPattern.test(record.plugin)&&
    typeof record.sha256==='string'&&record.sha256.length===64&&digestPattern.test(record.sha256)&&range(record.hostApi)&&
    (record.uiRuntime===null||range(record.uiRuntime))&&Array.isArray(record.platforms)&&record.platforms.length>0&&
    record.platforms.every(platform=>typeof platform==='string'&&/^[a-z0-9_-]+\/[a-z0-9_-]+$/.test(platform));
}
async function withDeadline(signal,action){
  const deadline=AbortSignal.timeout(deadlineMs);
  const operation=signal?AbortSignal.any([signal,deadline]):deadline;
  operation.throwIfAborted();
  let abortListener;
  const cancelled=new Promise((_,reject)=>{
    abortListener=addAbortListener(operation,()=>reject(operation.reason));
  });
  try{return await Promise.race([action(operation),cancelled]);}
  catch(error){
    signal?.throwIfAborted();
    if(deadline.aborted)throw Error('GitHub 发布查询超时，请检查网络后重试');
    throw error;
  }finally{abortListener[Symbol.dispose]();}
}

function createReleaseUpdates({platform,readJson=readRemoteJson}){
  async function read(url,{signal,...options}){
    signal.throwIfAborted();
    const value=await readJson(url,{signal,...options});
    signal.throwIfAborted();
    return value;
  }
  async function readCandidate({repo,prefix},version,release,signal,pluginId){
    const tag=`${prefix}-v${version}`;
    if(release?.tag_name!==tag||release.draft!==false||!matchesPath(release.html_url,repo,tag)||!Array.isArray(release.assets))return null;
    const archives=release.assets.filter(asset=>typeof asset?.name==='string'&&/\.omwplugin$/i.test(asset.name));
    const records=release.assets.filter(asset=>asset?.name==='release-record.json');
    if(archives.length!==1||records.length!==1)return null;
    const [archive]=archives,[recordAsset]=records;
    if(archive.name!==`${prefix}-${version}.omwplugin`||archive.state!=='uploaded'||recordAsset.state!=='uploaded'||
      !matchesPath(archive.browser_download_url,repo,tag,archive.name)||
      !matchesPath(recordAsset.browser_download_url,repo,tag,recordAsset.name))return null;
    const archiveDigest=metadataDigest(archive),recordDigest=metadataDigest(recordAsset);
    if(archiveDigest===null||recordDigest===null)return null;
    let record;
    try{record=await read(recordAsset.browser_download_url,{signal,accept:'application/octet-stream',
      githubRelease:'asset',digest:recordDigest,maxBytes:64*1024});}
    catch(error){if(error?.code==='ERR_RELEASE_METADATA_JSON')return null;throw error;}
    if(!validRecord(record,version,tag)||archiveDigest&&archiveDigest!==record.sha256)return null;
    if(pluginId&&(record.plugin!==pluginId||!record.platforms.includes(platform)||!semver.satisfies(HOST_API,record.hostApi)||
      record.uiRuntime!==null&&!semver.satisfies(UI_RUNTIME,record.uiRuntime)))return null;
    return {id:record.plugin,version,digest:record.sha256,url:archive.browser_download_url,
      releaseNotes:typeof release.body==='string'?release.body.slice(0,8000):''};
  }
  function release(source,version,signal){
    return withDeadline(signal,async signal=>{
      const coordinates=sourceCoordinates(source);
      if(!canonicalVersion(version))throw Error('GitHub Release 版本无效');
      const tag=`${coordinates.prefix}-v${version}`;
      const metadata=await read(`https://api.github.com/repos/${coordinates.repo}/releases/tags/${encodeURIComponent(tag)}`,{signal,githubRelease:'api'});
      return readCandidate(coordinates,version,metadata,signal);
    });
  }
  function latest(source,pluginId,currentVersion,signal){
    return withDeadline(signal,async signal=>{
      const coordinates=sourceCoordinates(source);
      if(typeof pluginId!=='string'||!pluginIdPattern.test(pluginId)||!semver.valid(currentVersion))throw Error('当前插件标识或版本无效');
      const prefix=`${coordinates.prefix}-v`;
      const releases=[];
      for(let page=1;page<=maxPages+1;page++){
        const list=await read(`https://api.github.com/repos/${coordinates.repo}/releases?per_page=${pageSize}&page=${page}`,{signal,githubRelease:'api'});
        if(!Array.isArray(list)||list.length>pageSize)throw Error('无法读取 GitHub 发布列表，请确认仓库公开后重试');
        if(page>maxPages&&list.length)throw Error('GitHub 发布记录超出检查范围，请打开仓库的 Release 页面查看');
        for(const release of list){
          if(release?.draft!==false||release.prerelease!==false||typeof release.tag_name!=='string'||!release.tag_name.startsWith(prefix))continue;
          const version=release.tag_name.slice(prefix.length);
          if(canonicalVersion(version)&&!semver.prerelease(version)&&semver.gt(version,currentVersion))releases.push({version,release});
        }
        if(list.length<pageSize)break;
      }
      releases.sort((left,right)=>semver.rcompare(left.version,right.version));
      for(const {version,release} of releases){
        const candidate=await readCandidate(coordinates,version,release,signal,pluginId);
        if(candidate)return candidate;
      }
      return null;
    });
  }
  return {release,latest};
}

module.exports={githubReleaseLocation,createReleaseUpdates};
