import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

let db;
export function activate({dataDirectory}){
  db=new DatabaseSync(join(dataDirectory,'notes.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS notes (text TEXT); PRAGMA user_version=1');
  return ()=>db.close();
}
export async function call(_service,method,input,context){
  if(method==='append'){
    db.prepare('INSERT INTO notes VALUES (?)').run(input);
    return input;
  }
  context.reportProgress(25);
  await delay(75,undefined,{signal:context.signal}).catch(()=>context.confirmCancelled());
  return db.prepare('SELECT text FROM notes').all().map(row=>row.text).join('\n');
}
