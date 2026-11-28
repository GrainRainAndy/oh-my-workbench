# 独立插件开发与发布

宿主提供清单 Schema、`ViewProps`、`BackendHandler`、共享 UI 运行时和独立构建工具。独立包 v1 面向 macOS arm64，以稳定插件 ID 关联工作区和私有数据。完整约束见 [ADR-010](../adr/010-independent-plugin-distribution.md)。

## 初始化个人仓库

在宿主仓库运行以下命令。导出目录须尚未存在。

```sh
node scripts/export-plugin-template.mjs /path/to/omw-plugins
cd /path/to/omw-plugins
npm ci
npm run check
npm test
```

模板包含日程、快捷入口、待办、独立工具 tarball、锁文件和标签发布工作流。开发视图可引用 `react`、`@omw/sdk`、`@omw/ui-kit`，业务调用使用 `ViewProps` 的能力。样式由作者工具限定在插件容器内。后台声明 `dist/node` 入口，UI 的入口、动态分块、样式和资源落在 `dist/ui`。

只导出作者工具时，在宿主仓库运行 `node scripts/export-plugin-tools.mjs`。默认输出为 `OhMyWorkbench/release/plugin-tools/omw-plugin-tools-2.1.0.tgz`。将工具包放入作者仓库的 `vendor/`，并在锁文件中固定版本。

日程、快捷入口、待办的独立版本位于 [GrainRainAndy/omw-plugins](https://github.com/GrainRainAndy/omw-plugins/releases)。三项都需要支持宿主 API 1.1 的工作台，沿用随包插件 ID 和本地数据。

## 构建产物位置

| 仓库 | 路径 | 内容 |
|---|---|---|
| `OhMyWorkbench` | `release/macos-*/Oh My Workbench.app` | 桌面宿主及随包插件 |
| `OhMyWorkbench` | `release/plugin-tools/` | 独立插件 SDK 和作者工具 tarball |
| `omw-plugins` | `plugins/<插件目录>/` | 插件源码、清单、许可、变更记录和测试 |
| `omw-plugins` | `dist/<插件目录>/` | 本地编译得到的入口、样式及资源 |
| `omw-plugins` | `release/<插件标签>/` | `.omwplugin`、摘要、变更说明及发布记录 |

在独立仓库根目录编译或打包。以下命令将日程的发布文件写到 `release/calendar-v1.0.0/`。

```sh
mkdir -p dist release
npm exec -- omw-plugin build plugins/calendar dist/calendar
npm exec -- omw-plugin release calendar-v1.0.0 release/calendar-v1.0.0
```

CI 使用同一发布目录，并将其中的文件上传到对应的 GitHub Release。应用安装后，验证过的包由宿主管理在其用户数据目录的 `plugin-store/packages/` 中。

## 发布并安装

每次发布更新插件清单版本与 `CHANGELOG.md`，推送如 `calendar-v1.0.0` 的标签。工作流验证标签与版本，运行构建与测试，打包并上传 draft，重新下载复核插件包、摘要与记录，再发布。重试只复用字节一致的资产。

在工作台「插件管理」选取 `.omwplugin` 或粘贴公开 HTTPS 资产地址。核对来源、清单声明的发布者、版本、能力和数据影响，确认安装后重启工作台。历史数据版本与旧代码兼容时可以直接回退，需要历史数据时从备份记录明确确认恢复。卸载保留业务数据、工作区实例及历史任务。
