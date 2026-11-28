const {closeSync,fsyncSync,mkdirSync,openSync,readdirSync}=require('node:fs');
const {dirname,join}=require('node:path');

function syncPath(path){
  const fd=openSync(path,'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function makeDurableDirectory(directory){
  const created=mkdirSync(directory,{recursive:true,mode:0o700});
  if(created!==undefined){
    for(let current=directory;current!==created;current=dirname(current))syncPath(current);
    syncPath(created);
    syncPath(dirname(created));
  }
}
function syncTree(directory){
  for(const entry of readdirSync(directory,{withFileTypes:true})){
    const target=join(directory,entry.name);
    if(entry.isDirectory())syncTree(target);
    else if(entry.isFile())syncPath(target);
    else throw Error('待保存目录包含无效文件');
  }
  syncPath(directory);
}
module.exports={syncPath,syncTree,makeDurableDirectory};
