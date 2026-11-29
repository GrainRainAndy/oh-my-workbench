# ADR-010 独立插件与安装器技术选型

日期 2026-11-26。状态为已实现的技术验证基线，正式发布验收待完成。配套 [独立插件 PRD](../product/plugin-installation-prd.md)。配套 PRD 已于 2026-11-26 经用户审阅通过。C 包括个人插件仓库 `omw-plugins`、用户指定的 GitHub 地址及 CI 自动编译需求；PI-T00 实测确认下文记录的包格式和加载契约。2026-11-28 用户确认取消发布者验签与公钥配置。发布渠道和发布环境仍按验收状态处理。承接 ADR-002 的可信范围、ADR-004 的进程模型、ADR-006 的升级保护及 ADR-007 的公开 SDK。

## 决策背景与调研

现有宿主通过 Vite glob 收录 JSX，并按目录查找 React.lazy 加载器；插件注册表接收单个根目录。后台已通过 utilityProcess 加载，公开 ViewProps、BackendHandler、服务路由、Job 和数据库快照可复用。外部包安装需要新增发布契约、运行时模块解析及持久化安装事务。[当前 SDK](../architecture/sdk.md) · [插件注册表](../../packages/host-core/src/runtime/plugins.cjs)

DSH 使用 npm 包描述 bundle，patch 描述运行贡献，支持 npm、Git 以及本地产物安装。源码安装可通过 prepare 构建，预编译产物可在发布前生成。本文借鉴独立包与宿主加载契约、兼容范围和作者自主发布。[DSH 发布教程](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)

DSH 将索引作为单独的 JSON 发布物，可指向 npm 版本或 Git commit。用户最新要求聚焦个人源码仓库及 CI，因此 OMW 本阶段通过 Release 页面和资产地址共享插件。[DSH 插件索引](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.md)

Vite 提供库构建和外部依赖处理。Electron 可通过自定义协议提供本地资源，协议绑定具体 session，注册时点和 scheme 能力需要明确。在线文档可能领先于当前依赖，PI-T00 必须用仓库锁定的 Vite 与 Electron 实测。[Vite 构建](https://vite.dev/guide/build#library-mode) · [Electron protocol](https://www.electronjs.org/docs/latest/api/protocol)

## 选型比较

| 选择 | 收益 | 代价与适用性 | 本阶段结论 |
|---|---|---|---|
| CI 预编译 ZIP 包，宿主自有安装事务 | 用户直接安装；离线可验包；分发文件及版本明确 | 需维护包格式、工具和加载器 | 推荐，匹配桌面使用及现有 JS/React 技术栈 |
| Git/npm 包由宿主包管理器安装 | 复用依赖解析和 Git 共享方式 | 引入包管理器、安装脚本、锁文件和构建环境的生命周期 | 留作开发者流程候选 |
| 所有 UI 使用独立 iframe 或 WebContents | 可独立选择前端运行时，提供进一步隔离基础 | 新增跨 UI 边界协议、焦点、主题、布局及资源成本 | Q3-C 或更强故障隔离需求下重新评审 |

推荐以 ZIP 容器命名 `.omwplugin`，视图为预编译 ESM，后台为 Node ESM，保留可信 React UI 与每插件后台进程。格式可独立共享，宿主使用稳定插件 ID 关联业务数据。Electron 及现有桌面默认行为承接已经确认的决策。

## 个人仓库及宿主 SDK 的职责

C 个人插件仓库名称为 `omw-plugins`，用户于 2026-11-26 提供下述 GitHub 空仓库。该仓库承载个人插件源码、测试、CI 自动编译及发布工作流；后续初始化采用此仓库。[GrainRainAndy/omw-plugins](https://github.com/GrainRainAndy/omw-plugins)

```text
omw-plugins/
  plugins/
    calendar/
    launcher/
    todo/
      package.json
      manifest.json
      src/view.tsx
      src/backend.ts
      tests/
      README.md
      LICENSE
  scripts/
    publish-plugin.sh
  .github/workflows/
    check.yml
    release-plugin.yml
  package.json
  package-lock.json
```

目录为建议形态，每个插件独立版本。根锁文件统一构建依赖，共享依赖变更要检测受影响插件。公共 SDK 类型、清单 Schema、ABI 适配器、构建及验证工具由宿主仓库维护，按精确版本作为开发依赖交付给插件仓库。初期可使用发布的工具 tarball，后续可发布 npm 包；包名和发布渠道在 PI-T00 固定。插件只引用公开入口，CI 执行依赖边界检查。

建议作者流程为修改插件、更新版本、推送 `calendar-v1.0.0` 标签。CI 校验目录及版本一致，执行 `npm ci`、类型检查、边界检查、测试、构建和验包，然后在 `GrainRainAndy/omw-plugins` 创建 draft Release、上传完整资产、下载复核并发布。正式产物只从受保护的发布任务生成；工作流第三方 action 固定提交，发布记录保存源码提交、锁文件摘要、工具版本、目标平台和测试结果。

Release 包含 `.omwplugin`、SHA256SUMS、发布记录及变更说明。失败发布可重试原产物上传，同一版本不可用不同字节替换。CI 重跑产生不同产物时应发布新版本。作者分享 Release 页面及具体资产链接即可完成传播。

## 更新来源与在线更新

C 2026-11-29 确认安装和更新均使用 `.omwplugin`。更新来源按插件 ID 绑定，来源由 GitHub 仓库及该插件的标签前缀组成。同仓库的多个插件各自查询和升级。随包的 `workbench.calendar`、`workbench.launcher`、`workbench.todo` 预设仓库为 `GrainRainAndy/omw-plugins`，标签前缀分别为 `calendar-v`、`launcher-v`、`todo-v`。

直接导入公开 HTTPS GitHub Release 资产时，主进程从资产所属 Release 读取 `release-record.json`，核对标签与包版本，且记录中的 `plugin`、`version`、`sha256` 必须与已校验包相符，才可据此绑定来源。导入本地文件时，主进程在已绑定或官方内置的来源查找同版本发布，并核对完整包摘要。没有可验证匹配的本地文件或直接资产可按未绑定包手动安装。导入带版本标签的 GitHub Release 页面时，由主进程根据发布记录选择 `.omwplugin` 资产并严格核对发布记录与包的一致性。每个请求沿用主进程的公开 HTTPS 地址和重定向校验。

用户发起检查时，主进程从已绑定来源读取 Release 列表，在同一标签前缀下按版本从高到低检查已发布的稳定版本。候选必须高于当前版本，并通过发布记录的 Host API、UI Runtime 和平台兼容检查。检查过程中只读发布元数据；用户选定后才下载对应 `.omwplugin`，复核 SHA-256、插件 ID、版本和包内容，再使用现有安装预检和重启事务。

主进程保存短时有效的更新候选，绑定插件 ID、来源、目标版本、资产地址和 SHA-256。渲染器提交插件 ID 查询更新，并以宿主签发的候选标识发起下载。下载时验证候选仍然有效，安装确认继续绑定操作、摘要和注册表版本。支持的在线更新入口为已验证的 GitHub Release 绑定，包执行边界沿用 ADR-002 的可信范围。

显示名称用于展示，身份及绑定按插件 ID 管理。同名不同 ID 各有独立记录。安装或回退导致同 ID 插件的既有来源变更或解除时，主进程单独弹出原生确认，展示当前和候选来源。来源随待生效操作，并在激活时写入目标版本记录。取消或升级失败保留已提交的绑定，回退成功时恢复目标版本记录的来源。

## 包格式与版本契约

```text
calendar-1.0.0.omwplugin
  manifest.json
  integrity.json
  dist/ui/view.js
  dist/ui/view.css
  dist/node/backend.mjs
  dist/node/migrate.mjs
  assets/...
  LICENSE
```

可选入口按实际贡献出现。JSON 为 UTF-8。每份包只含一个插件；版本化依赖由宿主注册表解析，首期提示用户分别安装缺失的提供者。普通 JS 第三方依赖在 CI 内打包，运行机器直接读取编译产物。原生模块与额外可执行文件在本轮包格式支持范围之外。

清单字段提案如下，字段版本随 Schema 一起冻结。

| 字段 | 约束 |
|---|---|
| schemaVersion / packageFormat | 分别表示清单与容器版本，首版为 1，未知较新版本拒绝 |
| id / name / version | 稳定小写点分 ID、显示名称、SemVer；workbench.* 与 fixture.* 保留给宿主。随包清单可以显式允许同一 ID 的独立更新 |
| publisher | 插件清单声明的作者名称，用于安装确认和详情展示 |
| hostApi / uiRuntime | 独立兼容范围；uiRuntime 仅有 UI 时必填，避免将 React 版本等同 SDK 版本 |
| platforms | 初始只接受经验证的 darwin/arm64 组合 |
| entrypoints / styles / uiResources | UI、后台、迁移入口及 CSS，均为包内相对路径。仅清单列入 uiResources 且内容校验通过的 UI 文件可经协议请求 |
| views / services / usesServices / jobs | 延续当前实际支持的贡献，服务 ID 与版本按现有规则精确匹配 |
| backgroundMode / activationEvents | 延续 on-demand/resident 及启动激活语义 |
| requestedCapabilities | 安装界面披露所请求的 SDK 能力，声明对应实际存在的 SDK 方法 |
| databaseVersion / backupDatabase | 首期沿用单 SQLite 文件迁移协议 |

业务模型留在插件私有库；工作区只存 pluginId、viewType、版本化配置和恢复状态。包版本、hostApi、服务版本、配置/状态版本及数据库版本分别演进。旧随包清单经过内部适配器补入来源和兼容描述，适配器不为任意外部旧清单提供宽松默认。

## 安装确认与资源检查

C 安装时核对包格式、内容、宿主兼容性和文件路径。确认窗口展示本地来源或下载地址的主机、包内声明的发布者、版本和运行能力。用户确认后，安装授权绑定到包摘要。

`integrity.json` 列出 manifest、入口和资源的路径、长度及 SHA-256。`SHA256SUMS` 用于整包下载复核。旧 v1 包中的 `signature.json` 作为旧格式元数据兼容读取，无需作者重新打包，也不执行验签。

ZIP 解析采用维护中的流式库，具体库和锁定版本在 PI-T00 比较后冻结。所有条目先验证再落盘，拒绝绝对路径、父目录穿越、反斜线混淆、符号链接、硬链接、大小写及 Unicode 规范化后的重复路径、设备文件、加密和不支持的压缩形式。限制下载、解压总量、单文件量、文件数、压缩比及耗时，超限删除本操作暂存并保留失败记录。起始建议上限为压缩包 100 MiB、解压后 300 MiB、单文件 50 MiB、5000 条目，阈值均为 P，按样例与设备验证冻结。

URL 入口接收公开 HTTPS `.omwplugin` 资产地址和带版本标签的 GitHub Release 页面。请求在主进程的下载组件完成，每次重定向重新检查协议与目标，拒绝带凭据 URL、本机与私网目标，限制跳转次数和超时。GitHub Release 的正常资产重定向须实测通过。无网络时保持已安装插件可用。

受控的 GitHub Release 请求支持代理 DNS 使用的基准测试网段 `198.18.0.0/15` 和 `2001:2::/48`。此兼容规则仅适用于主进程生成的 GitHub API URL、已识别的 GitHub Release 资产 URL 及允许的 GitHub 资产 CDN 跳转。连接使用经过校验的解析结果并强制校验 TLS 证书及主机名。普通资产 URL 继续要求公网地址，环回、私网及链路本地地址仍被拒绝。[IANA 特殊地址登记](https://www.iana.org/help/nameserver-requirements)

## UI 与后台加载

P 使用 `omw://app/` 为宿主和已安装 UI 资源提供同源本地入口。宿主启动前注册 standard/secure scheme，在实际窗口 session 上设置 handler；保持 sandbox、contextIsolation、nodeIntegration=false 及 CSP。handler 仅映射当前激活包中清单列出的 UI 资源，核对规范化路径、realpath、MIME、方法及包版本。插件私有数据、凭据、迁移代码和 Node 后台文件不属于 UI 资源路径。协议与 IPC 验证通过真实 Electron 包测试。[Electron 协议 API](https://www.electronjs.org/docs/latest/api/protocol)

外部 `view.js` 动态 import 返回默认 React 组件，继续接收 ViewProps。插件构建将 react、react-dom、react/jsx-runtime 及公开 SDK 运行时声明为外部依赖，由固定的 import map 映射到宿主提供的模块。宿主入口与插件入口必须共享同一 React 实例；宿主构建也要采用这套解析约定。仅在插件端配置 external 无法完成此契约。PI-T00 覆盖 Hooks、多个实例、动态 chunk、CSS、资源及生产压缩构建；共享实例失败则调整加载适配器后再次验证。[React 重复实例说明](https://react.dev/warnings/invalid-hook-call-warning#duplicate-react)

uiRuntime v1 对应一组确定的 React 运行时和 SDK UI 适配器，宿主公布实际版本。插件第三方库经构建工具排除重复 React 并打包其余依赖。UI Kit 使用公开发布入口，CSS 限定插件容器，安装时校验 styles；卸载视图按引用计数释放插件样式。共享 UI 仍可访问同页面对象，样式约束和 ID 路由只适用于可信代码。

后台继续使用 service-worker.cjs 和 utilityProcess，从激活记录解析 entrypoints.backend。配置确认后才允许按需或 resident 激活，数据目录由宿主按稳定 ID 分配。后台世代绑定插件 ID、版本和安装摘要，旧世代返回及订阅不得更新新世代视图。

## 安装记录、事务及恢复

建议在 userData 下新增安装存储，独立于工作区数据库与插件业务目录。

```text
plugin-store/
  staging/<operationId>/
  packages/<pluginId>/<version>/<sha256>/
  registry.sqlite
```

安装记录包含来源类型、脱敏来源地址、版本、摘要、授权时间、启用偏好、active/pending/previous 版本和操作状态。业务数据继续由现有活动数据目录及 pluginDirectory 管理，凭据继续使用现有独立存储。

建议状态为 `receiving → validated → awaitingConfirmation → staged → pendingRestart → applying → active`，失败与取消写明发生阶段和可重试条件。显示“待重启”之前，包及记录已落盘；新插件默认加入待启用列表，既有插件更新保留启停偏好。安全模式可检视和取消计划，延后执行迁移及激活。

每个插件串行执行安装变更，操作使用 requestId 去重。确认绑定 operationId、插件 ID、目标版本、摘要与当前注册表 revision，提交时重新验证；过期确认要求重新展示。不同插件下载可以并行，依赖校验和最终版本提交由协调器串行处理。

文件系统与 SQLite 无法用单个事务提交。实现先在同卷暂存完整包、fsync 文件和目录、原子 rename 至不可变安装目录，再在 SQLite 提交 pending 记录。崩溃后无引用目录视为待回收，记录指向缺失或摘要错误的文件则不激活。磁盘写入或同步失败不得发成功回执。

重启时先恢复未完成的协调日志，再启动普通插件。需要迁移时，阻止新写入、等待现有写操作完成，创建一致快照，在候选数据目录执行迁移及完整性检查。将安装激活记录与活动数据指针作为同一协调操作记录旧/新值及提交阶段，逐步持久化。恢复器按日志选择成对的代码版本和数据版本，完成或撤回尚未提交的切换，测试覆盖每个持久化边界。

P 首期更新门槛要求所有已保存工作区中该插件实例的 viewType 仍存在，configVersion 和 stateVersion 与目标声明一致，包括当前未打开的工作区。安装预检与重启提交前都扫描验证，版本不兼容则保持旧代码和数据并给出诊断。首期更新不运行配置或恢复状态迁移；需迁移此类字段的插件版本等待后续实例迁移协议。此规则使本轮代码/数据库切换不改写工作区实例内容。恢复历史业务库或重新安装旧包时仍重新检查全部实例版本。后续迁移协议须记录实例 ID、旧值、候选值和 workspace revision，按实例条件提交，避免覆盖后来编辑及其他插件内容。

P 依赖预检以 active 版本叠加全部 pending 安装、更新、卸载形成的目标集合为准。缺少目标依赖时可保留已验证的暂存包并显示阻塞原因，补齐依赖后重算；存在冲突或必需环时拒绝安排切换。确认、取消 pending 和实际重启前均重新计算，安装和升级只有在目标依赖无阻塞时进入 applying；用户已确认的提供者卸载可携带明确列出的消费者降级结果提交。启动时按必需依赖顺序处理提供者，再处理消费者；提供者失败时暂缓依赖它的消费者迁移和激活，消费者保留旧代码与数据，重新解析实际已提交集合。若旧消费者在实际集合中缺少兼容服务，则显示不可用占位。每个插件的代码/数据切换各自可恢复，跨插件失败通过明确的阻塞及降级状态呈现。卸载提供者同样预先列出受影响消费者，用户确认后由实际集合决定其可用状态。

成功提交后才激活正常后台。运行期 activate 或业务调用失败时，保留已提交的数据和快照，停用故障版本并显示诊断。激活代码可能已产生外部副作用，恢复器不自动重新执行或盲目切回旧库。回退代码先验证数据兼容性，需要恢复历史数据时走明确确认的恢复流程。

卸载首先写入 pendingRemove，重启后撤销贡献和活动版本。保留包目录直到没有进程、挂载视图、待生效操作或恢复记录引用，再回收；私有数据和 Job 历史保留。整机备份记录插件 ID、版本、摘要及数据快照，恢复时缺少代码则显示缺失占位，恢复过程不自动下载执行插件。

## 主进程接口提案

接口采用独立版本 `pluginInstaller.v1`。以下为语义定义，类型和 JSON Schema 在 PI-T00 一起冻结。所有请求做来源、长度和字段校验，响应仅含可序列化数据。

| 接口 | 输入与回执 |
|---|---|
| chooseLocalPackage | 主进程打开原生选择器，返回操作 ID 或用户取消；渲染器不提交任意文件路径 |
| prepareDownload | HTTPS `.omwplugin` 资产或带版本标签的 GitHub Release 页面地址、requestId，返回操作 ID；后台下载、校验并生成安装计划 |
| checkUpdate | pluginId，读取已绑定来源的兼容发布元数据，返回当前版本和有效期内的候选标识 |
| prepareUpdate | pluginId、候选标识、requestId，后台下载主进程保存的候选资产并生成安装计划 |
| inspectOperation | operationId，返回阶段、进度、名称、版本、验证结果、差异、阻塞原因及 plan revision |
| confirmInstall | operationId、plan revision；主进程展示绑定具体包的确认并持久化 pending，返回 pendingRestart |
| cancelOperation | operationId；确认下载终止且暂存与记录协调完成才返回 cancelled；提交期间返回当前阶段 |
| requestRemoval | pluginId、registry revision；核对使用中的视图、任务和依赖，确认后记录待卸载 |
| cancelPending | pluginId、registry revision；撤回尚未执行的安装、更新或卸载计划 |
| listInstalled / watchOperations | 返回版本状态及变更通知；订阅先建立再读快照，断线重读 |
| requestRestart | 复用草稿、任务和退出预检，通过后才重启 |

管理 API 不作为插件业务 SDK 导出。当前共享 renderer 无法用调用者自报标识区分宿主组件和插件，因此安装确认须在主进程发起的原生对话框或隔离管理页面完成；仅检查同窗口 IPC 来源不足以建立插件级授权。首期推荐原生确认。插件视图继续使用受宿主管理的 ViewProps，远端页面与说明文本保持数据展示。

## 现有代码改动范围

| 位置 | 改动 |
|---|---|
| packages/sdk | 发布清单 Schema、版本契约与类型，保持现有 ViewProps/BackendHandler 兼容 |
| packages/host-core/src/runtime/plugins.cjs | 将发现和运行注册解耦，合并随包描述与已安装描述，检测冲突、依赖及兼容性 |
| 新增 host-core 安装模块 | 包校验、下载、安装记录、协调日志及恢复，不引入业务模型 |
| apps/desktop/main.cjs / preload.cjs | 本地资源协议、原生选择和确认、有限安装桥接、启动恢复及重启协调 |
| apps/desktop/src/main.jsx | 外部视图入口加载器及版本化缓存键，保留随包组件适配 |
| apps/desktop/src/PluginManager.jsx | 安装与版本状态、进度、错误恢复、待重启操作 |
| 构建配置及 scripts | React/SDK 共享运行时、独立打包工具和样例；现有应用打包仍验证随包入口 |
| 持久化与备份模块 | 代码和数据联合切换恢复、代码引用随备份记录、缺包占位 |

## 技术验证与放行条件

| 任务 | 关键证据 | 失败处理 |
|---|---|---|
| PI-T00 | 先生成宿主发布包，后构建三个独立 fixture；Hooks、主题、资产、后台及安装协议测试 | 修订 ABI 或协议方案，冻结前保持 P |
| PI-T01 | 实际本地安装、重启和离线运行；错误摘要、路径逃逸、重复 ID、低磁盘、并发重试 | 阻断安装发布，保留旧运行版本 |
| PI-T02 | 强杀覆盖 rename、数据库提交、数据指针和激活边界；检查多实例及未打开工作区的版本；提供者失败及取消 pending 后的依赖恢复 | 修复恢复协议后重跑对应故障点 |
| PI-T03 | CI 从标签生成产物；验证 Release 记录与包摘要、按插件查询和安装更新、异源确认，以及同一个 .app 的真实 Release 路径 | 定位构建、分发、来源识别和安装阶段，记录失败原因，失败产物保持 draft |
| PI-T04 | 随包回归、多实例、Job、关窗后台、原生确认及焦点恢复 | 记录已执行、未执行和阻塞，原生测试安排独立图形会话 |

首轮发布构建验证见 [PI 实测记录](../qa/evidence/plugin-installation.md)。本次实施基线采用以下契约。

- Host API 为 1.1.0，UI Runtime 为 1.0.0。UI Runtime 使用 React 与 React DOM 19.2.0，公开入口包括 react、react-dom、react-dom/client、react/jsx-runtime、@omw/sdk 和 @omw/ui-kit。Vite 保留运行时模块的固定入口与共享实例，构建生成带 CSP 哈希的 import map。
- 容器和清单为 v1。ZIP 读取选用 yauzl 3.4.0 的逐条流式读取和独立检查，写入选用 yazl 3.3.1。测试分别覆盖存储和 Deflate。对比 yauzl-promise 后保留 yauzl 原生承诺接口，以直接审查中央目录与本地头。当前限额为 100 MiB 压缩包、300 MiB 解压总量、50 MiB 单文件、2 MiB 元数据、5000 条目、250 倍单条压缩比及 45 秒下载、验包上限。阈值用于当前验证，性能预算待实测。 [yauzl 源码](https://github.com/thejoshwolfe/yauzl) · [yazl 源码](https://github.com/thejoshwolfe/yazl)
- 安装记录使用同步 SQLite 提交。候选 SQLite 与迁移前快照分别落在插件存储，代码记录和活动数据代次写入同一 SQLite 事务。历史整机备份的独立版本引用加入备份清单 v3，活跃存储指针通过恢复日志与安装记录协调。
- 作者工具交付为 `@omw/plugin-tools@2.1.0` 的 npm tarball。可导出含锁文件和工作流的个人仓库模板。宿主 SDK 和插件包保持 v1 兼容范围，私有分发及 Q3-B/C 仍沿用原决策状态。

作者发布与剩余上线路径见 [独立插件开发说明](../architecture/independent-plugin-authoring.md)。


## 随包插件的独立发布

首发实际插件是日程、快捷入口和待办。宿主 API 1.1 支持这些随包清单明确允许的同 ID 独立版本。确认安装后重启时使用独立版本，沿用已有窗格和数据路径。移除独立版本前检查随包版本能否读取现有视图配置与数据库。快捷入口的系统能力只授予相应的随包身份，独立包通过公开清单能力声明申请使用。

发布模板仅从宿主 Git 提交导出指定插件的源码、测试和清单，生成 README、构建元数据和独立包。应用的用户数据目录与发布流程分开。
