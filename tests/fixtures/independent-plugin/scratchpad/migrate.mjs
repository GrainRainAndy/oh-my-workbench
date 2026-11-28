import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
export function migrate({dataDirectory}){
  const db=new DatabaseSync(join(dataDirectory,'notes.sqlite'));
  try{db.exec('PRAGMA user_version=1');}finally{db.close();}
}
