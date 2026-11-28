import {execFileSync} from 'node:child_process';
import {cp,mkdir,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

if(!process.argv[2])throw Error('Pass the path of a new omw-plugins template directory.');
const root=fileURLToPath(new URL('../',import.meta.url));
const output=resolve(process.argv[2]);
const fromGit=path=>execFileSync('git',['show','HEAD:'+path],{cwd:root,encoding:'utf8'});
await mkdir(output);
await cp(join(root,'templates/omw-plugins'),output,{recursive:true});

for(const [directory,summary,capabilities] of [
  ['calendar','本地日程、重复会议与提醒。',['services.call','notifications.show']],
  ['launcher','管理视图快捷入口及用户授权的应用和文件夹。',['services.call','launcher.desktop']],
  ['todo','本地待办列表、完成状态和事项详情。',['services.call']]
]){
  const prefix='plugins/'+directory+'/';
  const sourceFiles=execFileSync('git',['ls-tree','-r','--name-only','-z','HEAD','--',prefix],{cwd:root,encoding:'utf8'});
  for(const path of sourceFiles.split('\0')){
    if(!path.startsWith(prefix)||!/\.(mjs|jsx|css)$/.test(path))continue;
    const destination=join(output,path);
    await mkdir(dirname(destination),{recursive:true});
    const source=fromGit(path).replaceAll('../../packages/ui-kit/src/index.jsx','@omw/ui-kit');
    await writeFile(destination,source);
  }
  const {notifications,desktopLauncher,independentPackage,...manifest}=JSON.parse(fromGit(prefix+'manifest.json'));
  const destination=join(output,prefix);
  await writeFile(join(destination,'manifest.json'),JSON.stringify({
    ...manifest,schemaVersion:1,packageFormat:1,version:'1.0.0',publisher:'GrainRainAndy',
    hostApi:'^1.1.0',uiRuntime:'^1.0.0',platforms:['darwin/arm64'],
    entrypoints:{view:'view.jsx',backend:'backend.mjs',migrate:'migrate.mjs'},requestedCapabilities:capabilities
  },null,2)+'\n');
  await cp(join(output,'LICENSE'),join(destination,'LICENSE'));
  await writeFile(join(destination,'README.md'),`# ${manifest.name}\n\n${summary}\n\n需要宿主 API 1.1，保留原插件 ID 和数据库格式。\n`);
  await writeFile(join(destination,'CHANGELOG.md'),`# 1.0.0\n\n${manifest.name}的首个独立版本。沿用原插件 ID、视图类型及数据库版本 ${manifest.databaseVersion}。\n`);
}
for(const name of ['calendar','calendar-time-grid','todo']){
  const path='tests/unit/'+name+'.test.mjs';
  await mkdir(dirname(join(output,path)),{recursive:true});
  await writeFile(join(output,path),fromGit(path));
}
execFileSync(process.execPath,[join(root,'scripts/export-plugin-tools.mjs'),join(output,'vendor')],{stdio:'inherit'});
execFileSync('npm',['install','--package-lock-only','--ignore-scripts','--no-audit','--no-fund'],{cwd:output,stdio:'inherit'});
