import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';

const dir=mkdtempSync(join(tmpdir(),'workbench-plugin-manager-'));
const browser=process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const viewports=[
  {width:1440,height:1000,appearance:'light',system:'dark',reduced:false},
  {width:660,height:460,appearance:'dark',system:'light',reduced:false},
  {width:390,height:760,appearance:'system',system:'dark',reduced:true}
];

async function verifyViewport({width,height,appearance,system,reduced}){
  const child=spawn(browser,[
    '--headless','--disable-gpu','--disable-extensions','--disable-background-networking','--no-first-run',
    '--remote-debugging-pipe','--user-data-dir='+join(dir,'profile-'+width),'about:blank'
  ],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  const exit=once(child,'exit');
  const pending=new Map();
  let buffer='',sequence=0;
  child.stdio[4].setEncoding('utf8').on('data',part=>{
    buffer+=part;
    let end;
    while((end=buffer.indexOf('\0'))>=0){
      const reply=JSON.parse(buffer.slice(0,end));
      buffer=buffer.slice(end+1);
      pending.get(reply.id)?.(reply);
    }
  });
  child.stdio[3].on('error',()=>{});
  let sessionId;
  function send(method,params={}){
    const id=++sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timed out'));},8000);
      pending.set(id,reply=>{
        clearTimeout(timer);
        pending.delete(id);
        if(reply.error)reject(Error(reply.error.message));else resolve(reply.result);
      });
      child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
    });
  }
  async function evaluate(expression){
    const result=await send('Runtime.evaluate',{expression,returnByValue:true});
    if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description??result.exceptionDetails.text);
    return result.result.value;
  }
  async function until(expression){
    for(let i=0;i<140;i++){
      const result=await evaluate(expression);
      if(result)return result;
      await delay(25);
    }
    throw Error('Missing '+expression);
  }
  async function key(key,code,modifiers=0){
    const params={key,code:key,windowsVirtualKeyCode:code,nativeVirtualKeyCode:code,modifiers};
    await send('Input.dispatchKeyEvent',{...params,type:'keyDown'});
    await send('Input.dispatchKeyEvent',{...params,type:'keyUp'});
  }
  async function assertLayout(selector){
    const layout=await evaluate(`(()=>{
      const node=document.querySelector(${JSON.stringify(selector)}), rect=node.getBoundingClientRect();
      const main=document.querySelector('#main');
      return {width:innerWidth,height:innerHeight,viewportOverflow:document.documentElement.scrollWidth>innerWidth,
        mainOverflow:main.scrollWidth>main.clientWidth+1,contentOverflow:node.scrollWidth>node.clientWidth+1,
        visible:rect.width>0&&rect.left>=0&&rect.right<=innerWidth};
    })()`);
    assert.deepEqual(layout,{width,height,viewportOverflow:false,mainOverflow:false,contentOverflow:false,visible:true},selector);
  }
  try{
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    ({sessionId}=await send('Target.attachToTarget',{targetId,flatten:true}));
    await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await send('Emulation.setEmulatedMedia',{features:[
      {name:'prefers-color-scheme',value:system},{name:'prefers-reduced-motion',value:reduced?'reduce':'no-preference'}
    ]});
    await send('Page.navigate',{url:pathToFileURL(join(dir,'index.html')).href+'?appearance='+appearance});
    const {testPass,testError}=await until(`(()=>{
      const {testPass,testError}=document.documentElement?.dataset??{};
      return (testPass||testError)&&{testPass,testError};
    })()`);
    assert.equal(testPass,'true',testError);
    const surface=appearance==='light'?'rgb(255, 255, 255)':'rgb(43, 43, 46)';
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.manager-list')).backgroundColor"),surface);
    assert.equal(await evaluate("document.querySelector('.backup-history summary')?.textContent"),'备份记录（0）');
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.manager')).paddingLeft"),'12px');
    await assertLayout('.manager');
    await assertLayout('#install-open');

    const row='[data-plugin-id="workbench.calendar"]';
    const focus=()=>evaluate('document.activeElement.className');
    await evaluate(`document.querySelector('${row} .plugin-open').focus()`);
    await key('Tab',9);
    assert.match(await focus(),/\bplugin-switch\b/);
    assert.equal(await evaluate("getComputedStyle(document.activeElement).outlineStyle"),'solid');
    await key('Tab',9,8);
    assert.equal(await focus(),'plugin-open');
    await evaluate(`document.querySelector('${row} .plugin-menu').click()`);
    await until("Boolean(document.querySelector('.action-menu:modal'))");
    const activeText=()=>evaluate('document.activeElement.textContent');
    assert.equal(await activeText(),'停用插件');
    await key('ArrowDown',40);
    assert.equal(await activeText(),'插件设置…');
    await key('ArrowUp',38);
    assert.equal(await activeText(),'停用插件');
    await key('Escape',27);
    await until("!document.querySelector('.action-menu[open]')");
    assert.equal(await focus(),'plugin-menu');

    await evaluate("document.querySelector('[data-plugin-id=\"personal.note\"] .plugin-open').click()");
    await until("Boolean(document.querySelector('.plugin-detail'))");
    await assertLayout('.plugin-detail');
    await evaluate("document.body.dataset.input='pointer';document.querySelector('#install-open').click()");
    await until("Boolean(document.querySelector('#plugin-asset-url'))");
    await assertLayout('#install-dialog');
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#install-dialog')).animationName"),reduced?'none':'wb-open');
    assert.equal(await evaluate("document.activeElement.id"),'plugin-asset-url');
    await key('Tab',9);
    assert.match(await focus(),/\bplugin\b/);
    await key('Tab',9,8);
    assert.equal(await evaluate("document.activeElement.id"),'plugin-asset-url');
    await key('Escape',27);
    await until("!document.querySelector('#install-dialog[open]')");
    assert.equal(await evaluate("document.activeElement.id"),'install-open');
    console.log('Plugin manager DOM, keyboard and layout passed at '+width+' × '+height+' ('+appearance+')');
  }finally{
    child.kill();
    if(child.pid)await exit;
  }
}

try{
  copyFileSync('apps/desktop/src/style.css',join(dir,'style.css'));
  writeFileSync(join(dir,'index.html'),'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="style.css"><div class="app"><aside>工作台</aside><main id="main"><div id="root"></div></main></div><script src="app.js" defer></script></html>');
  await build({stdin:{loader:'jsx',resolveDir:process.cwd(),contents:`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import PluginManager from './apps/desktop/src/PluginManager.jsx';
    document.documentElement.dataset.appearance=new URLSearchParams(location.search).get('appearance');
    if(innerWidth===390){document.querySelector('.app').dataset.sidebarHidden='';document.querySelector('aside').hidden=true;}
    const plugins=[
      {id:'workbench.calendar',folder:'calendar',name:'日程',version:'1.0.0',publisher:'发布者',description:'作者完整简介\\n\\n第二段',
        enabled:true,available:true,views:[{type:'agenda',title:'日程',icon:'calendar'}]},
      {id:'personal.note',folder:'note',source:'installed',name:'很长的中文插件名称'.repeat(12),version:'2.7.1',publisher:'长发布者'.repeat(32),
        enabled:true,available:true,views:[{type:'note',title:'笔记',icon:'note'}]},
      {id:'personal.calendar',folder:'personal-calendar',source:'installed',name:'日程',version:'1.0.0',enabled:true,available:true}
    ];
    window.plugins={issues:async()=>[],watchIssues:()=>()=>{}};
    window.backups={list:async()=>[]};
    let watchCalls=0,notify,cancelCalls=0,downloadCalls=0,confirmCalls=0,removalCalls=0,checkCalls=0,updateCalls=0,updateRequestId;
    const updateSource={repo:'owner/calendar',prefix:'calendar-v'};
    const installed={revision:7,safeMode:false,operations:[],updateSources:[{id:'workbench.calendar',source:updateSource}],installed:[{
      id:'workbench.calendar',name:'日程',activeVersion:'1.0.0',pendingVersion:'1.1.0',
      pendingKind:'install',previousVersion:'0.9.0',verified:true
    }]};
    const op={id:'op-1',kind:'install',source:{type:'https',host:'example.com'},
      previousUpdateSource:updateSource,updateSource:{repo:'new-owner/new-calendar',prefix:'release-v'},updateSourceChanged:true,
      plugin:{id:'workbench.calendar',name:'日程',version:'1.1.0',publisher:'作者',entrypoints:{view:'view.js'}}};
    const releaseNotes='修复同步问题\\n<strong>发布说明</strong>';
    const onlineUpdate={...op,id:'online-update',plugin:{...op.plugin,version:'1.2.0'},phase:'awaitingConfirmation',onlineUpdate:true,
      updateSource,updateSourceChanged:false,releaseNotes};
    const publish=operations=>{installed.operations=operations;notify?.();};
    window.pluginInstaller={
      listInstalled:async()=>structuredClone(installed),
      watchOperations:callback=>{watchCalls++;notify=callback;return ()=>{};},
      prepareDownload:async()=>{downloadCalls++;publish([{...op,phase:'receiving'}]);return {id:op.id};},
      cancelOperation:async id=>{cancelCalls++;publish([{...op,id,phase:'cancelled'}]);},
      confirmInstall:async id=>{
        confirmCalls++;
        const operation=installed.operations.find(item=>item.id===id);
        if(id===onlineUpdate.id)installed.installed.push({
          id:op.plugin.id,name:op.plugin.name,activeVersion:'1.0.0',pendingVersion:'1.2.0',
          pendingKind:'install',operationId:id
        });
        publish([{...operation,phase:'pendingRestart'}]);
      },
      inspectOperation:async id=>installed.operations.find(item=>item.id===id),
      checkUpdate:async pluginId=>{
        equal(pluginId,'workbench.calendar','check scoped to selected plugin');
        checkCalls++;
        if(checkCalls===2)throw Error('无法访问更新源');
        return {currentVersion:'1.0.0',update:checkCalls===1?null:{version:'1.2.0',releaseNotes,token:'verified-release'}};
      },
      prepareUpdate:async (pluginId,token,requestId)=>{
        equal(pluginId,'workbench.calendar','update scoped to selected plugin');
        equal(token,'verified-release','update uses host receipt');
        equal(typeof requestId,'string','update has a reconciliation id');
        updateRequestId=requestId;
        updateCalls++;
        if(updateCalls===2)throw Object.assign(Error('IPC channel closed'),{code:'ERR_IPC_CHANNEL_CLOSED'});
        const id='failed-update';
        publish([{...onlineUpdate,id,expectedPluginId:pluginId,plugin:undefined,phase:'failed',reason:'插件包校验失败'}]);
        return {id};
      },
      inspectDownloadRequest:async requestId=>{
        equal(requestId,updateRequestId,'reconciliation uses the original update request ID');
        publish([onlineUpdate]);
        return onlineUpdate;
      },
      requestRemoval:async()=>{removalCalls++;throw Object.assign(Error('IPC channel closed'),{code:'ERR_IPC_CHANNEL_CLOSED'});}
    };
    const root=createRoot(document.querySelector('#root'));
    let allowSettingsClose=false,settingsPreflights=0;
    function TestSettings(){return <label>测试草稿<input id="test-setting-draft" defaultValue="未提交的输入"/></label>;}
    const getPluginSettings=plugin=>plugin.id==='workbench.calendar'?{
      Component:TestSettings,prepareClose(){settingsPreflights++;return allowSettingsClose;}
    }:null;
    const query=selector=>document.querySelector(selector);
    function equal(actual,expected,label){if(actual!==expected)throw Error(label+': '+actual+' expected '+expected);}
    async function until(pred){
      for(let i=0;i<70;i++){const value=pred();if(value)return value;await new Promise(done=>setTimeout(done,10));}
      throw Error('Missing '+pred);
    }
    async function run(){
      root.render(<PluginManager plugins={plugins} busy={false} safeMode={false} toggle={()=>{}} onReturn={()=>{}} getPluginSettings={getPluginSettings}/>);
      await until(()=>query('.manager-list'));
      equal(document.querySelectorAll('.manager-list .plugin-open').length,3,'unified rows');
      equal(query('.manager .desktop-settings'),null,'host settings instance');
      const open=query('[data-plugin-id="workbench.calendar"] .plugin-open');
      equal(open.textContent.includes('workbench.calendar'),true,'duplicate name shows bundled plugin ID');
      equal(query('[data-plugin-id="personal.calendar"] .plugin-open').textContent.includes('personal.calendar'),true,'duplicate name shows separate plugin ID');
      equal(open.textContent.includes('1.0.0'),true,'manifest version');
      equal(open.textContent.includes('作者完整简介'),false,'list description');
      await until(()=>open.textContent.includes('1.0.0 → 1.1.0'));
      equal(watchCalls,1,'shared watch');
      equal(query('[aria-label="独立插件版本"]'),null,'separate version group');
      open.click();
      const info=await until(()=>query('.plugin-detail .detail-copy'));
      equal(info.textContent,'作者完整简介\\n\\n第二段','complete author description');
      equal(query('.plugin-detail').textContent.includes('workbench.calendar'),true,'detail identifies the plugin');
      equal(query('#manager-back').getAttribute('aria-label'),'返回插件管理','detail back');
      equal(query('.plugin-detail').textContent.includes('待生效版本'),true,'detail pending version');
      equal(query('.plugin-detail').textContent.includes('1.1.0'),true,'detail target version');
      query('#manager-back').click();
      const restored=await until(()=>query('[data-plugin-id="workbench.calendar"] .plugin-open'));
      equal(document.activeElement,restored,'restored focus');
      equal(query('#manager-back').getAttribute('aria-label'),'返回工作区','root back');
      const openInstall=await until(()=>query('#install-open'));
      openInstall.click();
      const input=await until(()=>query('#install-dialog[open] #plugin-asset-url'));
      equal(document.activeElement,input,'initial source focus');
      const url='https://example.com/'+('a'.repeat(8159))+'.omwplugin';
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,url);
      input.dispatchEvent(new Event('input',{bubbles:true}));
      await until(()=>!query('.install-source-form button').disabled);
      query('.install-source-form').requestSubmit();
      await until(()=>query('#install-dialog [data-operation-id="op-1"]'));
      equal(downloadCalls,1,'created one download');
      query('#install-dialog').dispatchEvent(new Event('cancel',{cancelable:true}));
      await until(()=>!query('#install-dialog[open]'));
      equal(cancelCalls,0,'escape only hides');
      equal(document.activeElement,openInstall,'install focus restoration');
      equal(query('#install-open-label').textContent,'查看安装任务','entry resumes task');
      openInstall.click();
      await until(()=>query('#install-dialog[open] [data-operation-id="op-1"]'));
      query('#cancel-install-operation').click();
      equal(cancelCalls,0,'cancel awaits a deliberate confirmation');
      (await until(()=>query('#confirm-install-cancellation'))).click();
      const restoredInput=await until(()=>query('#install-dialog[open] #plugin-asset-url'));
      equal(cancelCalls,1,'explicit cancel');
      equal(restoredInput.value,url,'URL draft survives cancel');
      publish([{...op,phase:'awaitingConfirmation'},{...op,id:'old-op-2',phase:'committing'}]);
      query('.install-close').click();
      await until(()=>!query('#install-dialog[open]'));
      openInstall.click();
      await until(()=>query('#install-dialog [data-task-id="op-1"]'));
      equal(!!query('#install-dialog [data-task-id="old-op-2"]'),true,'second task retained');
      query('#install-dialog [data-task-id="old-op-2"]').click();
      await until(()=>query('#install-dialog [data-operation-id="old-op-2"]'));
      equal(query('#cancel-install-operation'),null,'commit cannot cancel');
      query('#show-install-history').click();
      (await until(()=>query('#install-dialog [data-task-id="op-1"]'))).click();
      await until(()=>query('#confirm-install-operation'));
      equal(query('#install-dialog').textContent.includes('1.0.0 → 1.1.0'),true,'same-ID update');
      equal(query('#install-dialog').textContent.includes('workbench.calendar'),true,'confirmation identifies the plugin');
      equal(query('#install-dialog').textContent.includes('owner/calendar · calendar-v'),true,'previous update source');
      equal(query('#install-dialog').textContent.includes('new-owner/new-calendar · release-v'),true,'replacement update source');
      equal(query('#confirm-install-operation').textContent.includes('更换更新源'),true,'source change requires explicit confirmation');
      query('#confirm-install-operation').click();
      await until(()=>query('#install-dialog').textContent.includes('重启后生效'));
      equal(confirmCalls,1,'confirmed once');
      publish([{...op,phase:'failed',reason:'读取包失败'},{...op,id:'old-op-2',phase:'committing'}]);
      await until(()=>query('#install-dialog [role=alert]')?.textContent==='安装未完成');
      equal(query('#retry-install-operation'),null,'no new source while another task commits');
      equal(query('#plugin-asset-url'),null,'no source while another task commits');
      publish([{...op,phase:'failed',reason:'读取包失败'},{...op,id:'old-op-2',phase:'active'}]);
      await until(()=>query('#retry-install-operation'));
      equal(query('#install-dialog').textContent.includes('op-1'),true,'failed operation ID');
      query('#retry-install-operation').click();
      equal((await until(()=>query('#plugin-asset-url'))).value,url,'failure preserves source');
      equal(downloadCalls,1,'retry opens editor before sending');
      query('#install-dialog').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:0,clientY:0}));
      await until(()=>!query('#install-dialog[open]'));
      equal(cancelCalls,1,'backdrop only hides');
      publish([{...op,phase:'unknown'}]);
      openInstall.click();
      await until(()=>query('#install-dialog[open]'));
      query('#show-install-history')?.click();
      const unknownTask=await until(()=>query('#install-dialog [data-task-id="op-1"]')||
        query('#install-dialog').textContent.includes('结果待核对'));
      if(unknownTask instanceof HTMLElement)unknownTask.click();
      await until(()=>query('#install-dialog').textContent.includes('结果待核对'));
      equal(query('.install-source-form'),null,'unknown has no new submission');
      equal(query('#cancel-install-operation'),null,'unknown has no cancellation');
      query('#install-dialog [data-task-focus]').click();
      await until(()=>query('#install-dialog').textContent.includes('结果待核对'));
      equal(downloadCalls,1,'reconcile never replays');
      equal(confirmCalls,1,'reconcile never confirms');
      query('.install-close').click();
      await until(()=>!query('#install-dialog[open]'));
      const ordinaryMenu=query('[data-plugin-id="personal.note"] .plugin-menu');
      ordinaryMenu.click();
      const menu=await until(()=>query('.action-menu[open]'));
      equal(menu.textContent.includes('插件设置'),false,'no fabricated settings entry');
      menu.dispatchEvent(new Event('cancel',{cancelable:true}));
      await until(()=>!query('.action-menu[open]'));
      const settingsTrigger=query('[data-plugin-id="workbench.calendar"] .plugin-menu');
      settingsTrigger.click();
      const settingsAction=await until(()=>[...document.querySelectorAll('button[role=menuitem]')]
        .find(button=>button.textContent==='插件设置…'));
      settingsAction.click();
      const settings=await until(()=>query('.plugin-settings-dialog[open]'));
      equal(settings.querySelector('h2').textContent,'日程设置','settings title');
      settings.dispatchEvent(new Event('cancel',{cancelable:true}));
      equal(settings.open,true,'draft blocked escape');
      equal(query('#test-setting-draft').value,'未提交的输入','draft retained');
      allowSettingsClose=true;
      settings.dispatchEvent(new Event('cancel',{cancelable:true}));
      await until(()=>!query('.plugin-settings-dialog[open]'));
      equal(settingsPreflights,2,'both closes preflighted');
      equal(document.activeElement,settingsTrigger,'settings restored focus');
      const newPlugin={id:'personal.pending',name:'新插件',version:'3.0.0'};
      installed.installed.push({id:newPlugin.id,name:newPlugin.name,pendingVersion:newPlugin.version,pendingKind:'install',operationId:'pending-3'});
      publish([{...op,phase:'active'},{...op,id:'old-op-2',phase:'active'},
        {id:'pending-3',kind:'install',phase:'pendingRestart',plugin:newPlugin}]);
      (await until(()=>query('[data-plugin-id="personal.pending"] .plugin-open'))).click();
      await until(()=>query('.plugin-detail'));
      const versionFields=[...document.querySelectorAll('.plugin-detail dd')].map(field=>field.textContent);
      equal(versionFields[0],'未安装','pending package is not the current version');
      equal(versionFields[1],'3.0.0','pending target is shown');
      query('#manager-back').click();
      installed.installed.splice(1,1);
      Object.assign(installed.installed[0],{pendingKind:null,pendingVersion:null});
      publish([{...op,phase:'active'},{...op,id:'old-op-2',phase:'active'},
        {id:'pending-3',kind:'install',phase:'active',plugin:newPlugin}]);
      (await until(()=>query('[data-plugin-id="workbench.calendar"] .plugin-open'))).click();
      (await until(()=>query('.plugin-detail .plugin-menu'))).click();
      (await until(()=>[...document.querySelectorAll('.action-menu button')].find(button=>button.textContent==='卸载…'))).click();
      await until(()=>query('#install-open-label').textContent==='查看安装任务');
      openInstall.click();
      await until(()=>query('#install-dialog [role=status]')?.textContent.includes('结果待核对'));
      equal(query('#plugin-asset-url'),null,'uncertain removal only offers reconciliation');
      installed.installed[0].operationId='remove-4';
      installed.installed[0].pendingKind='remove';
      installed.operations.unshift({id:'remove-4',kind:'remove',phase:'pendingRestart',plugin:op.plugin});
      query('#install-dialog [data-task-focus]').click();
      await until(()=>query('#install-dialog [data-operation-id="remove-4"]'));
      equal(removalCalls,1,'unknown removal never resubmits');
      query('.install-close').click();
      await until(()=>!query('#install-dialog[open]'));
      query('#manager-back').click();
      Object.assign(installed.installed[0],{pendingKind:null,operationId:null});
      publish(installed.operations.map(item=>item.id==='remove-4'?{...item,phase:'removed'}:item));
      await until(()=>query('#install-open-label').textContent==='安装插件');
      (await until(()=>query('[data-plugin-id="personal.note"] .plugin-open'))).click();
      const unsupported=await until(()=>query('.plugin-detail .plugin-detail-group'));
      equal(unsupported.textContent.includes('未关联更新源'),true,'unsupported plugin shows missing source');
      equal(unsupported.textContent.includes('检查更新'),false,'unsupported plugin exposes no check');
      query('#manager-back').click();
      installed.installed.length=0;
      publish(installed.operations);
      (await until(()=>query('[data-plugin-id="workbench.calendar"] .plugin-open'))).click();
      const versionActions=()=>[...document.querySelectorAll('.plugin-detail .plugin-version-actions button')];
      const checkButton=()=>versionActions().find(button=>button.textContent.includes('检查更新'));
      const bundledSource=await until(()=>query('.plugin-detail')?.textContent.includes('owner/calendar · calendar-v'));
      equal(bundledSource,true,'bundled plugin shows source without installed row');
      equal(checkCalls,0,'entering detail does not check for updates');
      (await until(checkButton)).click();
      await until(()=>query('.plugin-detail [role=status]')?.textContent.includes('已是最新版本'));
      checkButton().click();
      await until(()=>query('.plugin-detail [role=alert]')?.textContent.includes('无法访问更新源'));
      checkButton().click();
      await until(()=>query('.plugin-detail [role=status]')?.textContent.includes('1.2.0'));
      const updateButton=()=>versionActions().find(button=>button.textContent==='更新…');
      equal(query('.plugin-detail').textContent.includes('修复同步问题'),true,'author notes in detail');
      equal(query('.plugin-detail .installation-notes strong'),null,'author notes render as text');
      (await until(updateButton)).click();
      await until(()=>query('#install-dialog[open] [data-operation-id="failed-update"] #retry-install-operation'));
      equal(query('#install-dialog [role=alert]').textContent,'安装未完成','failed update opens its task directly');
      query('#retry-install-operation').click();
      await until(()=>!query('#install-dialog[open]'));
      equal(document.activeElement,checkButton(),'return to the update check after a failed download');
      equal(updateButton(),undefined,'a failed update requires a fresh check');
      checkButton().click();
      (await until(updateButton)).click();
      await until(()=>query('#install-open-label').textContent==='查看安装任务');
      openInstall.click();
      await until(()=>query('#install-dialog [role=status]')?.textContent.includes('结果待核对'));
      query('#install-dialog [data-task-focus]').click();
      await until(()=>query('#install-dialog [data-operation-id="online-update"] #confirm-install-operation'));
      equal(updateCalls,2,'reconcile never downloads the update again');
      equal(query('#install-dialog .installation-notes').textContent,releaseNotes,'author notes in confirmation');
      query('#confirm-install-operation').click();
      await until(()=>query('#install-dialog').textContent.includes('重启后生效'));
      query('.install-close').click();
      await until(()=>!query('#install-dialog[open]'));
      await until(()=>query('.plugin-detail').textContent.includes('1.2.0')&&query('.plugin-detail').textContent.includes('待生效版本'));
      query('#manager-back').click();
      installed.installed.length=0;
      publish([{...onlineUpdate,phase:'active'}]);
      await until(()=>query('#install-open-label').textContent==='安装插件');
      document.documentElement.dataset.testPass='true';
    }
    run().catch(error=>document.documentElement.dataset.testError=error.stack);
  `},bundle:true,outfile:join(dir,'app.js'),define:{'process.env.NODE_ENV':'"production"'}});
  for(const viewport of viewports)await verifyViewport(viewport);
}finally{rmSync(dir,{recursive:true,force:true});}
