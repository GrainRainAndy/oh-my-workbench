# 插件管理页 Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将已评审的插件列表、详情、安装任务弹窗和按能力提供的设置容器落实到 Electron/React 产品，同时保持安装、备份、迁移和恢复语义不变。

**Architecture:** `PluginManager` 持有根列表/详情导航和共享安装器状态；列表与详情复用同一插件呈现。现有 `window.pluginInstaller` 继续拥有持久化与任务生命周期，React 只负责展示和草稿。可选设置通过宿主内部注入点接入，不在本计划新增 manifest 或 SDK 字段。

**Tech Stack:** Electron 45、React 19、原生 `dialog`、现有 `--wb-*` CSS 变量、Node test runner、esbuild + headless Chrome、现有无窗口 Electron 回归。

设计依据：[插件管理页 redesign 设计规范](../specs/2026-11-28-plugin-manager-redesign-design.md)\
交互基准：[plugin-manager.html](../../demos/plugin-redesign/plugin-manager.html)

## Global Constraints

- 只修改宿主管理 UI、必要的版本元数据和相应测试；不扩展 M1 业务范围。
- 不引入新 UI 框架、npm registry、Git 安装、插件市场、自动更新或后台轮询。
- 不定义 `CalendarEvent`、`TodoItem`、`Project` 等宿主业务模型。
- 不把 demo 中的 Scratchpad、示例设置项、版本更新结果写入真实数据。
- 关闭安装对话框只隐藏任务；只有显式取消才能调用 `cancelOperation`。
- 保存、安装、启用和恢复回执必须对应真实持久化状态；unknown 不自动重放。
- 停用、卸载、视图替换和对话框关闭不得删除业务数据或结束无关后台任务。
- 无真实版本更新数据时不显示“可更新”或“重新检查”；无设置贡献时不显示“插件设置…”。
- `DesktopSettings.jsx` 和宿主侧栏设置入口保留，只移除其在插件管理页中的实例。
- 自动检查不得显示窗口、打开原生面板或抢占用户桌面焦点。
- 不自动提交或推送。每个任务结束先报告变更、验证和限制；只有用户明确要求时才创建提交。

## File Map

| 文件 | 责任 |
| --- | --- |
| `plugins/{calendar,todo,launcher}/manifest.json` | 提供随包插件的真实展示版本 |
| `packages/host-core/src/runtime/plugins.cjs` | 校验并透传可选的随包插件版本 |
| `apps/desktop/src/PluginManager.jsx` | 根/详情导航、统一列表、菜单、共享安装状态和备份 |
| `apps/desktop/src/ManagerBackButton.jsx` | 列表与详情共用的图标返回按钮 |
| `apps/desktop/src/PluginDetail.jsx` | 作者简介、版本记录、基本信息和异常 |
| `apps/desktop/src/usePluginInstaller.js` | 从现有 `PluginInstaller` 提取的订阅、草稿和调用状态 |
| `apps/desktop/src/PluginInstaller.jsx` | 改为单一安装任务对话框，不再渲染页内安装区 |
| `apps/desktop/src/PluginSettingsDialog.jsx` | 宿主模态壳和可选设置内容边界 |
| `apps/desktop/src/main.jsx` | 保持根返回及焦点恢复；不注入虚构设置贡献 |
| `apps/desktop/src/style.css` | 管理页、详情和对话框的响应式与主题样式 |
| `tests/e2e/plugin-manager-headless.mjs` | 源码组件的真实 DOM、焦点、状态和紧凑宽度检查 |
| `tests/e2e/run-headless.mjs` | 注册新的无窗口组件场景 |
| 既有 `tests/e2e/*` | 更新设置入口和插件行选择器，保留真实服务验收 |

---

### Task 1: 为随包插件提供可展示的版本

**Files:**
- Modify: `plugins/calendar/manifest.json`
- Modify: `plugins/todo/manifest.json`
- Modify: `plugins/launcher/manifest.json`
- Modify: `packages/host-core/src/runtime/plugins.cjs`
- Test: `tests/unit/plugins.test.mjs`

**Interfaces:**
- Consumes: 现有可信 manifest 发现和 `plugins.list()` 的展开返回。
- Produces: `plugin.version: string`；缺失时仍兼容旧 fixture，非空字符串以外的显式版本使该 manifest 进入诊断。

- [x] **Step 1: 写版本透传与非法版本测试**

在 `tests/unit/plugins.test.mjs` 增加独立临时目录，不修改 `references/` 中的任何文件：

```js
test('passes through a declared display version and rejects an invalid one',t=>{
  const root=mkdtempSync(join(tmpdir(),'workbench-plugin-version-'));
  t.after(()=>rmSync(root,{recursive:true}));
  for(const [folder,version] of [['valid','1.0.0'],['invalid',' ']]){
    const dir=join(root,folder);mkdirSync(dir);
    writeFileSync(join(dir,'manifest.json'),JSON.stringify({id:folder,name:folder,version,views:[]}));
  }
  const registryState=registry.openPlugins(root,':memory:');
  t.after(()=>registryState.close());
  assert.equal(registryState.list().find(plugin=>plugin.id==='valid')?.version,'1.0.0');
  assert.equal(registryState.list().some(plugin=>plugin.id==='invalid'),false);
  assert.deepEqual(registryState.issues().map(issue=>issue.folder),['invalid']);
});
```

同时在 `tests/unit/plugins.test.mjs` 直接读取真实随包清单，避免只验证临时 fixture：

```js
test('bundled plugins expose their display versions',t=>{
  const registryState=registry.openPlugins(join(process.cwd(),'plugins'),':memory:');
  t.after(()=>registryState.close());
  const versions=Object.fromEntries(registryState.list()
    .filter(plugin=>['workbench.calendar','workbench.todo','workbench.launcher'].includes(plugin.id))
    .map(plugin=>[plugin.id,plugin.version]));
  assert.deepEqual(versions,{
    'workbench.calendar':'1.0.0',
    'workbench.todo':'1.0.0',
    'workbench.launcher':'1.0.0'
  });
});
```

- [x] **Step 2: 运行测试并确认先失败**

Run: `node --test tests/unit/plugins.test.mjs`\
Expected: FAIL，当前运行时没有拒绝空白版本，测试中的 `invalid` 仍出现在列表。

- [x] **Step 3: 实现最小校验并声明随包版本**

在 `plugins.cjs` 的名称校验后加入：

```js
if(manifest.version!==undefined&&(typeof manifest.version!=='string'||!manifest.version.trim()))
  throw Error('插件版本无效');
```

在三个随包 manifest 的 `id` 后加入评审稿使用的 `"version":"1.0.0"`。不得把服务接口版本当作插件包版本。

- [x] **Step 4: 运行单元测试**

Run: `node --test tests/unit/plugins.test.mjs tests/integration/bundled-plugin.test.mjs`\
Expected: 全部 PASS；三个随包插件的 `list()` 结果均包含 `version:'1.0.0'`，旧的无版本 fixture 继续可读。

- [x] **Step 5: 检查任务边界**

Run: `git diff --check -- plugins packages/host-core/src/runtime/plugins.cjs tests/unit/plugins.test.mjs`\
Expected: 无空白错误。汇报实际版本来源；若维护者已有其他包版本来源，停止并用该来源替换演示值后再继续。

---

### Task 2: 建立统一列表、详情和返回导航

**Files:**
- Create: `apps/desktop/src/ManagerBackButton.jsx`
- Create: `apps/desktop/src/PluginDetail.jsx`
- Create: `tests/e2e/plugin-manager-headless.mjs`
- Modify: `apps/desktop/src/PluginManager.jsx`
- Modify: `apps/desktop/src/main.jsx`
- Modify: `apps/desktop/src/style.css`
- Modify: `tests/e2e/run-headless.mjs`

**Interfaces:**
- Consumes: 现有 `plugins`、`safeMode`、`busy`、`pluginChange`、`toggle`、`returnButton` 和备份行为。
- Produces:

```jsx
<ManagerBackButton label="返回插件管理" onClick={closeDetail}/>

<PluginDetail
  plugin={selectedPlugin}
  safeMode={safeMode}
  busy={busy}
  pluginChange={pluginChange}
  onMenu={pluginMenu}
  onInstall={()=>setInstallOpen(true)}
/>
```

`PluginManager` 内部使用 `selectedPluginId: string|null`；根页面为 `null`，不修改工作区或 URL。

- [x] **Step 1: 建立失败的无窗口组件场景**

用 esbuild 打包真实 `PluginManager`，并用 Chrome `--headless --dump-dom` 执行。测试桥只提供内存 fixture：

```jsx
const fixtures=[
  {id:'workbench.calendar',folder:'calendar',name:'日程',version:'1.0.0',publisher:'Oh My Workbench',
   description:'作者完整简介',enabled:true,available:true,views:[{type:'agenda',title:'日程',icon:'calendar'}]},
  {id:'workbench.todo',folder:'todo',name:'待办',version:'1.0.0',publisher:'Oh My Workbench',
   description:'待办简介',enabled:true,available:true,views:[{type:'items',title:'待办',icon:'checklist'}]}
];
window.plugins={issues:async()=>[],watchIssues:()=>()=>{},upgrade:async()=>'当前插件数据已是最新版本'};
window.backups={list:async()=>[]};
```

测试断言：

```js
assert.equal(document.querySelectorAll('.manager-list .plugin-open').length,2);
assert.equal(document.querySelector('.manager .desktop-settings'),null);
document.querySelector('.plugin-open').click();
assert.match(document.querySelector('.plugin-detail .detail-copy').textContent,/作者完整简介/);
assert.equal(document.querySelector('#manager-back').getAttribute('aria-label'),'返回插件管理');
document.querySelector('#manager-back').click();
assert.equal(document.activeElement,document.querySelector('.plugin-open'));
assert.equal(document.querySelector('#manager-back').getAttribute('aria-label'),'返回工作区');
```

- [x] **Step 2: 运行场景并确认先失败**

Run: `node tests/e2e/plugin-manager-headless.mjs`\
Expected: FAIL，当前没有 `.plugin-open`、`.plugin-detail` 和详情返回导航。

- [x] **Step 3: 实现共享返回按钮和统一插件行**

`ManagerBackButton` 使用原生按钮，不在 SVG 内嵌交互：

```jsx
import React from 'react';
import {ViewIcon} from '../../../packages/ui-kit/src/index.jsx';

export default function ManagerBackButton({label,onClick}){
  return <button type="button" id="manager-back" className="back-button"
    aria-label={label} title={label} onClick={onClick}>
    <ViewIcon kind="left"/>
  </button>;
}
```

每行使用三个独立控件：`.plugin-open`、现有语义的 `role="switch"` 和 `···`。列表不渲染简介、来源、后台小字或详情 chevron。图标取 `plugin.views[0]?.icon`，缺失时使用通用插件图标。

- [x] **Step 4: 实现基本详情和焦点恢复**

`PluginDetail` 先渲染作者 `description`、发布者、视图、后台行为及 `dependencyIssue`。点击返回只把 `selectedPluginId` 设为 `null`，然后对原 `.plugin-open` 调用 `focus({preventScroll:true})`。根返回继续执行 `returnButton` 的原有工作区返回逻辑。

从 `PluginManager` 删除 `DesktopSettings` import 和 JSX；不得删除全局 `SettingsDialog`。

- [x] **Step 5: 加入视觉规则并通过场景**

实现规范中的 768 px 内容宽度、62 px 行高、40/56 px 图标、30 px 返回按钮和 14 px 分组圆角。注册：

```js
['源码组件：插件管理列表与详情',['tests/e2e/plugin-manager-headless.mjs']]
```

Run: `node tests/e2e/plugin-manager-headless.mjs`\
Expected: PASS；无 `data-test-error`，详情返回后焦点回到原行。

---

### Task 3: 共享安装状态并把版本记录归入详情

**Files:**
- Create: `apps/desktop/src/usePluginInstaller.js`
- Modify: `apps/desktop/src/PluginManager.jsx`
- Modify: `apps/desktop/src/PluginDetail.jsx`
- Modify: `apps/desktop/src/PluginInstaller.jsx`
- Test: `tests/e2e/plugin-manager-headless.mjs`

**Interfaces:**
- Consumes: 现有 `listInstalled`、`watchOperations`、`cancelPending`、`prepareRollback`、`requestRemoval`。
- Produces:

```js
const installer=usePluginInstaller();
// {api,state,busy,error,url,setUrl,setError,run,download}
```

`PluginDetail` 通过 `record=installer.state?.installed.find(item=>item.id===plugin.id)` 读取当前、待生效、上一版本和问题记录。

- [x] **Step 1: 写共享订阅与详情版本测试**

测试桥提供：

```js
const installed={
  revision:7,safeMode:false,operations:[],installed:[{
    id:'workbench.calendar',name:'日程',activeVersion:'1.0.0',pendingVersion:'1.1.0',
    pendingKind:'update',previousVersion:'0.9.0',verified:true
  }]
};
window.pluginInstaller={
  listInstalled:async()=>installed,
  watchOperations:()=>()=>{},
  cancelPending:async(id,revision)=>({id,revision}),
  prepareRollback:async(id,revision)=>({id,revision}),
  requestRemoval:async(id,revision)=>({id,revision})
};
```

断言详情包含 `当前版本`、`1.0.0`、`待生效版本`、`1.1.0`，列表版本位置为 `1.0.0 → 1.1.0`，页面不存在“独立插件版本”分组。

- [x] **Step 2: 运行并确认当前结构失败**

Run: `node tests/e2e/plugin-manager-headless.mjs`\
Expected: FAIL，版本记录仍在 `PluginInstaller` 的独立列表中。

- [x] **Step 3: 提取 hook，保持现有 API 调用不变**

把 `state/url/busy/error`、防迟到响应、`watchOperations` 订阅和 `run` 移到 `usePluginInstaller.js`。`download` 成功后不得清空 `url`；继续以 `crypto.randomUUID()` 生成请求 ID。`api` 不存在时返回 `state:null` 和 no-op 订阅，安装入口显示不可用说明，不得在渲染时抛错。

`PluginManager` 只调用一次 hook，并把同一个 `installer` 传给详情和后续对话框，避免两个订阅或两份草稿。

- [x] **Step 4: 在详情中实现版本状态**

显示 `activeVersion`、`pendingVersion/pendingKind`、`issue/blocker`。待生效操作和回退、卸载继续使用 `state.revision`。卸载必须增加明确确认，说明业务数据和工作区身份保留。

只有记录存在真实更新数据时才显示“更新…”；只有宿主提供真实检查方法时才显示“重新检查”。本任务不得从 `previousVersion` 推断可更新版本。

- [x] **Step 5: 运行组件与既有安装器单元回归**

Run: `node tests/e2e/plugin-manager-headless.mjs && node --test tests/unit/independent-plugin.test.mjs`\
Expected: 组件场景 PASS；安装器持久化、更新、回退和卸载用例全部 PASS。

---

### Task 4: 将安装流程迁移到右上角单一任务对话框

**Files:**
- Modify: `apps/desktop/src/PluginInstaller.jsx`
- Modify: `apps/desktop/src/PluginManager.jsx`
- Modify: `apps/desktop/src/style.css`
- Test: `tests/e2e/plugin-manager-headless.mjs`

**Interfaces:**
- Consumes: Task 3 的 `installer`、`plugins`、`beforeRestart`。
- Produces:

```jsx
<PluginInstaller
  installer={installer}
  plugins={plugins}
  open={installOpen}
  onClose={()=>setInstallOpen(false)}
  beforeRestart={beforeRestart}
/>
```

`onClose` 只改变可见性，不调用安装器取消。对话框内以操作 ID 选择任务；默认选择最新未结束任务。

- [x] **Step 1: 写对话框生命周期测试**

在测试桥中让 `prepareDownload` 把操作推进到 `receiving`，随后可控地推进到 `awaitingConfirmation`：

```js
document.querySelector('#install-open').click();
assert.equal(document.activeElement.id,'plugin-asset-url');
document.querySelector('#plugin-asset-url').value='https://example.com/plugin.omwplugin';
document.querySelector('#plugin-asset-url').dispatchEvent(new Event('input',{bubbles:true}));
document.querySelector('.install-source-form').requestSubmit();
document.querySelector('#install-dialog').close();
assert.equal(cancelCalls,0);
assert.equal(document.querySelector('#install-open-label').textContent,'查看安装任务');
document.querySelector('#install-open').click();
assert.equal(document.querySelector('#plugin-asset-url').value,'https://example.com/plugin.omwplugin');
```

再覆盖确认、待重启、失败重试、信任未配置、安全模式、两个历史操作 ID 的任务选择，以及 unknown 只提供“核对安装状态”。

- [x] **Step 2: 运行并确认失败**

Run: `node tests/e2e/plugin-manager-headless.mjs`\
Expected: FAIL，当前安装器仍是页内 `section`，没有 `#install-dialog`。

- [x] **Step 3: 实现单一模态任务界面**

用原生 `dialog` 和 `showModal()`。来源编辑、进度、确认、保存结果和失败都替换对话框内容，不叠加第二个安装确认框。Escape 和遮罩只执行 `onClose`。

取消失效的阶段不得显示取消按钮；`committing/applying` 只能隐藏并等待结果。`pendingRestart` 的重启仍调用 `beforeRestart`，保留草稿预检。

- [x] **Step 4: 实现更新确认与外部文本边界**

根据 `operation.plugin.id` 在 `plugins` 中的当前版本显示 `当前 → 目标`。只显示接口实际提供的发布者、能力、后台、兼容和迁移字段；缺失字段不编造。更新说明以 React 文本节点渲染，不使用 `dangerouslySetInnerHTML`。

- [x] **Step 5: 验证任务恢复和安装器回归**

Run: `node tests/e2e/plugin-manager-headless.mjs && node --test tests/unit/independent-plugin.test.mjs`\
Expected: 全部 PASS；隐藏对话框的 `cancelCalls===0`，显式取消只调用一次，操作 ID 不变。

---

### Task 5: 增加可选插件设置容器，不预设 SDK 字段

**Files:**
- Create: `apps/desktop/src/PluginSettingsDialog.jsx`
- Modify: `apps/desktop/src/PluginManager.jsx`
- Test: `tests/e2e/plugin-manager-headless.mjs`

**Interfaces:**
- Consumes: 宿主内部可选注入 `getPluginSettings(plugin)`；生产默认返回 `null`。
- Produces:

```jsx
const settings=getPluginSettings?.(plugin)??null;
// null 或 {Component, prepareClose}

<PluginSettingsDialog
  plugin={plugin}
  Component={settings.Component}
  prepareClose={settings.prepareClose}
  onClose={closeSettings}
/>
```

`prepareClose()` 返回 `true` 才允许关闭；false 时保持对话框和插件草稿。该接口只属于宿主组件组合，不写入 manifest。

- [x] **Step 1: 写按需提供和草稿保护测试**

无贡献插件的菜单不得出现“插件设置…”。注入 fixture 后应出现菜单项，打开后标题为“日程设置”，Escape 调用 `prepareClose`。令其第一次返回 false、第二次返回 true，断言第一次保持打开，第二次关闭并恢复菜单触发点焦点。

- [x] **Step 2: 运行并确认失败**

Run: `node tests/e2e/plugin-manager-headless.mjs`\
Expected: FAIL，当前没有设置容器或草稿预检。

- [x] **Step 3: 实现宿主对话框壳**

宿主负责 `aria-labelledby`、模态焦点、错误边界和关闭行为；`Component` 只渲染设置内容。禁止在宿主中判断“日程提醒”或“恢复编辑位置”等业务字段。生产 `main.jsx` 不提供 `getPluginSettings`，因此现有插件不会出现虚假设置入口。

- [x] **Step 4: 运行组件与依赖边界检查**

Run: `node tests/e2e/plugin-manager-headless.mjs && npm run check:boundaries`\
Expected: PASS；fixture 设置容器通过，依赖边界没有新增宿主业务分支。

---

### Task 6: 完成响应式、既有测试迁移和产品验收

**Files:**
- Modify: `apps/desktop/src/style.css`
- Modify: `tests/e2e/release-renderer-headless.mjs`
- Modify: `tests/e2e/desktop.cjs`
- Modify: `tests/e2e/no-window.cjs`
- Modify: `tests/e2e/packaged.mjs`
- Modify: `tests/e2e/compact-window.cjs`
- Modify: `tests/e2e/future-plugin-data.cjs`
- Modify: `tests/e2e/shortcut-settings.cjs`
- Modify: `docs/plans/frontend-redesign.md`
- Modify: `docs/qa/traceability.md`
- Modify: `docs/qa/evidence/runtime-progress.md`

**Interfaces:**
- Consumes: Tasks 1–5 的最终组件和选择器。
- Produces: 可重复的源码、打包和原生验收记录；不以 demo 结果替代产品证据。

- [x] **Step 1: 先迁移会受结构变化影响的测试**

桌面设置测试先点击宿主侧栏 `settings-link`，再在 `settings-dialog .desktop-settings` 中断言。插件启停使用 `[data-plugin-id="workbench.calendar"] .plugin-switch`，不再依赖行内 `h2`。升级回执先打开对应详情。保留 `.backup-card>button` 和 `.backup-history summary`，避免无关备份选择器改动。

- [x] **Step 2: 添加响应式与可访问性断言**

在源码场景中分别用三个 `--window-size` 启动无窗口 Chrome，不依赖在页面里调用 `window.resizeTo`：

```js
for(const [width,height] of [[1440,1000],[660,460],[390,760]]){
  const output=execFileSync(browser,[
    '--headless','--disable-gpu','--no-first-run','--disable-background-networking',
    '--user-data-dir='+join(dir,'profile-'+width),
    '--window-size='+width+','+height,'--virtual-time-budget=1000','--dump-dom',pageUrl
  ],{encoding:'utf8',timeout:30000});
  assert.notEqual(output.match(/data-layout-overflow="([^"]*)"/)?.[1],'true');
  assert.ok(output.includes('data-install-visible="true"'));
}
```

页面脚本在同一帧计算并写入证据属性：

```js
document.documentElement.dataset.layoutOverflow=
  document.documentElement.scrollWidth>innerWidth||
  document.querySelector('#main').scrollWidth>document.querySelector('#main').clientWidth+1;
document.documentElement.dataset.installVisible=
  document.querySelector('#install-open').getBoundingClientRect().width>0;
```

另测长中文名称、长发布者、长 URL、深浅主题、键盘 Tab/Shift+Tab、菜单方向键、Escape、焦点恢复及 reduced motion。不能用调整断点来掩盖溢出。

- [x] **Step 3: 运行完整源码检查**

Run: `npm test && npm run build && node tests/e2e/plugin-manager-headless.mjs`\
Expected: 类型、单元、集成、边界、构建和插件管理场景全部 PASS；记录实际数量与失败，不把未执行项写成通过。

- [x] **Step 4: 执行同一源码的打包无窗口回归**

使用现有打包脚本生成新 `.app`，保留旧包：

Run: `npm run package:mac -- --keep-previous`\
Run: `npm run test:headless -- "<本次生成的 .app 绝对路径>"`\
Expected: 命令实际报告的全部场景通过。记录包路径、源码 revision、机器、macOS 和架构；包内失败不得用源码通过替代。

- [x] **Step 5: 登记原生未执行项和最终限制**

原生文件选择器、真实重启、真实 Release 下载、VoiceOver 和实体窗口焦点只在独立图形会话或用户安排的时段执行。未安排时在 QA 中明确写“未执行”，附上对应手工步骤。

更新 `frontend-redesign.md`、`traceability.md` 和 `runtime-progress.md`，链接本规范、demo 和实际测试输出。最后运行 `git diff --check`，汇总变更文件、测试命令、结果和剩余限制；不自动提交。

## 实施记录

| 任务 | 先失败的检查 | 修正后结果 |
| --- | --- | --- |
| 1 | 插件发现测试识别缺失的随包版本和错误接受的空白版本 | 插件发现和构建集成 8 项通过 |
| 2 | 无窗口 DOM 找不到统一列表行 | 列表、详情与原行焦点恢复通过 |
| 3 | 列表没有真实待生效版本 | 共享订阅和详情版本通过，安装器回归通过 |
| 4 | 找不到右上角安装按钮 | 安装任务对话框、隐藏恢复、重试、多操作 ID 与待重启通过 |
| 5 | 有设置贡献的测试插件缺少设置动作 | 按贡献显示菜单，草稿关闭保护、焦点恢复和依赖边界通过 |
| 6 | 缺少零条备份时的记录行，减少动态效果仍执行对话框动画 | 三种尺寸和主题的实际 DOM、无页面横向溢出、原生键盘事件和 reduced motion 通过 |
| 最终评审修复 | 取消直接执行，超过 30 条后遗漏真实待重启记录，无法按下载请求核对回执 | DOM 任务回归通过，真实安装器单元测试 12 项通过 |

- 用户此前取消发布者验签和公钥配置。界面显示插件声明的发布者。主进程保留现有系统确认授权，渲染器在同一安装任务弹窗内呈现确认内容。
- 三种精确视口与真实 Tab、Shift+Tab、方向键和 Escape 通过 Chrome 调试协议运行。UI 状态测试使用受控桥接，包内安装和业务数据保留使用真实插件包与临时 SQLite 验证。
- 保留原有工作树与旧构建。迁移受影响的测试路径，处于独立图形会话验收范围的测试仅做语法检查。实际构建、运行结果和未执行清单见[产品 QA](../../qa/evidence/runtime-progress.md#插件管理页-redesign)。

## Completion Criteria

只有同时满足以下条件，产品实施才可称为完成：

- 三个随包插件与其他插件共用列表和详情，版本来自真实 manifest 或安装记录。
- 页内桌面设置、独立插件版本区和页内安装区全部移除，全局桌面设置仍可用。
- 安装任务可隐藏和恢复，取消只由显式操作触发，所有阶段与操作 ID 保持可追踪。
- 更新、回退、卸载和待重启归属对应插件，数据升级不被描述为版本更新。
- 设置入口只由真实贡献触发，未提交草稿受保护。
- 浅色、深色、跟随系统、660 × 460、长内容、键盘和 reduced motion 通过产品验证。
- 源码与打包结果分别记录；原生未执行项明确列出，没有未经实测的性能或完成声明。
