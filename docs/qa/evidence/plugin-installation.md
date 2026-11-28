# 独立插件安装验证

日期 2026-11-26。环境为 macOS 27.0.1（26A434）、Apple Silicon arm64、Node 26.13.1、Electron 45.3.4、React 19.2.0。发布包通过 `codesign --verify --deep --strict`。图形检查在 background-only Electron 的 offscreen 窗口或 headless Chrome 运行。

## 2026-11-26 首轮验证

| 检查 | 结果 |
|---|---|
| `npm test` | 101 项通过，包含公开 SDK 类型检查、插件边界检查和独立安装回归 |
| 发布 .app、离线安装与加载 | 先生成 .app，再在独立临时目录构建和签名纯 UI、纯后台、便签三包。暂存和确认后重新打开安装注册表，三个贡献按依赖顺序生效 |
| 生产 renderer 与 utilityProcess | 两个独立 Hooks 实例、CSS 作用域、主题变化、静态资源、动态模块、私有后台入口 HTTP 404、SQLite 写入及后台导出 Job 均通过 |
| 旧 renderer 首屏 | 从原 file URL 的 localStorage 恢复主题、侧栏折叠、宽度和最近工作区，迁移值在首屏脚本中可读 |
| 发布产物完整性 | 验证前后同一 .app 的目录摘要均为 `d74579ea129a6ce694591221055779239cb364fc778f8e857e5967bd999d9039` |
| 安装故障边界 | 独立子进程 SIGKILL 覆盖包目录 rename、pending SQLite commit、applying commit、候选数据同步、active commit。重启后可读到成对的代码与数据库 |
| 数据恢复 | 实测历史快照恢复、缺包后同摘要重装、未打开工作区的不兼容实例、提供者迁移失败暂缓间接消费者、安全模式延后及取消 pending |
| 随包回归 | 六组无窗口检查通过，覆盖发布构建日程和待办恢复、660 × 460 八窗格与外观、任务取消和中断恢复 |
| 独立作者仓库本地路径 | 导出可安装 tarball 与模板，在独立目录执行 `npm ci`、类型检查、所有插件构建及便签测试。临时 Ed25519 密钥签名，包、摘要、发布记录、变更说明和公钥可复核，标签版本与清单不符时失败 |

核心命令：

```sh
npm test
npm run package:mac -- --keep-previous
node tests/e2e/independent-plugin-probe.mjs "/path/to/Oh My Workbench.app"
npm run test:headless -- "/path/to/Oh My Workbench.app"
```

实际 Electron 探针使用发布包的运行时代码、预编译 renderer 和独立临时配置。探针经主进程安装 API 确认并重新打开注册表。OS 选择器、安装和卸载确认、完整进程重启及真实用户焦点路径由原生验收覆盖。

## 待执行

- PI-T01 的独立安装器实盘低空间检查，以及 PI-T04 的安装、卸载、重启原生对话框与键盘焦点回归。共享桌面只运行无前台窗口的测试。
- PI-T03 的应用内 HTTPS 下载在本机 DNS 返回保留地址时受阻。真实标签发版、资产下载与本地导入已在后续复验中通过。
- 性能预算及发布运行测量。当前验证记录功能结果，CPU、RSS 和全进程启动时间尚未测量。

## 2026-11-28 取消发布者验签后的验证

- `npm test` 103 项通过。覆盖新包无需公钥、旧 v1 包兼容、下载请求去重、包内容损坏和平台不兼容。
- `release/macos-arm64-EzPeo5/Oh My Workbench.app` 通过 macOS 深度签名检查、六组无窗口回归及真实 Electron 离屏探针。三个独立插件均在没有发布者公钥的情况下通过本地安装及重启注册。探针前后应用目录摘要为 `91be602a7bd601c54b97879ab1bb1531de5bf919a3f0bff82160446a784bf6dd`。
- 从导出的 `@omw/plugin-tools@2.0.0` 在独立目录打包并校验 Scratchpad 产物，错标签被拒。GitHub 实际发布与 HTTPS 下载仍待执行。


## 2026-11-28 GitHub 发布流程验证（内部样例）

- [omw-plugins](https://github.com/GrainRainAndy/omw-plugins) 的 `main` 从提交 `ca16d03` 初始化。本地 `npm ci`、类型检查、三包构建和两个后台测试通过。GitHub Actions 主分支检查及三个发布任务全部成功。
- 已发布 [Independent View](https://github.com/GrainRainAndy/omw-plugins/releases/tag/pure-view-v1.0.0)、[Independent Backend](https://github.com/GrainRainAndy/omw-plugins/releases/tag/format-v1.0.0) 和 [Independent Scratchpad](https://github.com/GrainRainAndy/omw-plugins/releases/tag/scratchpad-v1.0.0)。从 GitHub 重新下载的三包均通过 SHA-256 比对和发布记录核对，宿主 `EzPeo5` 的安装器在临时配置里完成本地导入，重开后注册三个插件。用这三个发布资产运行真实 Electron 离屏探针，Hooks、CSS、主题、动态资源、SQLite 和导出 Job 均通过，应用目录摘要保持一致。
- 本机应用内粘贴公开链接的测试被地址检查拒绝。系统 DNS 为 `github.com` 和 `release-assets.githubusercontent.com` 返回了保留的 `198.18.0.0/15` 与 `2001:2::/48` 地址。本次通过 GitHub CLI 获取同一批资产并验证文件安装。

## 2026-11-28 日程、快捷入口与待办正式独立发布

- 作者仓库从提交 `fbcf020` 构建三个实用插件。主分支检查及 `calendar-v1.0.0`、`launcher-v1.0.0`、`todo-v1.0.0` 发布工作流全部成功。CI 发布后重新下载资产，三个 SHA-256 均匹配。
- 宿主 `x1M837` 通过严格签名检查、104 项测试和六组无窗口回归。用正式发布资产和临时合成配置验证三个插件能在同一 ID 下读取已有的合成日程、快捷入口和待办。分别安排卸载并重开安装器后，同一 ID 恢复随包版本。
- 作者仓库只导出 Git 中的指定源码、清单和测试，提交文件清单中没有数据库、备份或凭据。逐个展开三个发布包的目录，均只含构建的 UI/后台/迁移代码、样式、清单、完整性记录及版权文件。
- 三个误发布的开发样例 Release 及其标签已下架，作者仓库当前只发布日程、快捷入口和待办。
