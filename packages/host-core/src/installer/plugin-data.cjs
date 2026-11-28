const {existsSync,lstatSync}=require('node:fs');
const {join}=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {makeDurableDirectory,syncTree}=require('./durability.cjs');

function databaseVersion(directory,name){
  const path=join(directory,name);
  if(!existsSync(path))return null;
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.nlink!==1)throw Error('插件数据库位置无效');
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('插件数据库完整性校验失败');
    return db.prepare('PRAGMA user_version').get().user_version;
  }finally{db.close();}
}
function copyDatabase(from,to,name){
  makeDurableDirectory(to);
  const db=new DatabaseSync(join(from,name),{readOnly:true});
  try{db.prepare('VACUUM INTO ?').run(join(to,name));}finally{db.close();}
  syncTree(to);
}
function prepareData({pack,previous,from,candidate,snapshot,migrate,rollback}){
  const {manifest}=pack;
  const name=manifest.backupDatabase;
  if(previous?.backupDatabase&&name!==previous.backupDatabase)
    throw Error('更新需要沿用已登记的 SQLite 文件');
  if(!name)return false;
  const version=databaseVersion(from,name);
  if(version===null||version===manifest.databaseVersion)return false;
  if(version>manifest.databaseVersion||rollback)throw Error('当前数据库与目标版本不兼容，请选择兼容版本或恢复历史备份');
  copyDatabase(from,snapshot,name);
  copyDatabase(snapshot,candidate,name);
  migrate(join(pack.directory,manifest.entrypoints.migrate),candidate);
  if(databaseVersion(candidate,name)!==manifest.databaseVersion)throw Error('迁移后的数据库版本与插件声明不符');
  syncTree(candidate);
  return true;
}
module.exports={databaseVersion,copyDatabase,prepareData};
