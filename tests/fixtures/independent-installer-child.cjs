const {readFileSync}=require('node:fs');
const {spawnSync}=require('node:child_process');
const {openInstaller}=require('../../packages/host-core/src/installer/registry.cjs');
const [config,phase,operation]=process.argv.slice(2);
const options=JSON.parse(readFileSync(config));
const store=openInstaller({...options,migrate(entry,directory){
  const run=spawnSync(process.execPath,['apps/desktop/migration-worker.mjs',entry,directory]);
  if(run.status!==0)throw Error('Migration worker failed');
},checkpoint(current){if(current===phase)process.kill(process.pid,'SIGKILL');}});
(async()=>{
  if(operation){
    const plan=await store.receiveLocal(operation);
    await store.confirm(plan.id,plan.revision);
  }else await store.startup();
  store.close();
})().catch(error=>{console.error(error);process.exitCode=1;});
