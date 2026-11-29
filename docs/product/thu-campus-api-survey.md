# THU 校园接口调研：网络学堂只读数据面

2026-11-29。状态：调研稿。不是批准需求，不构成本仓库的范围承诺，也未进入 M1。

后续真实验收观察到 WebVPN 登录链会将浏览窗跳转到 `learn.tsinghua.edu.cn` 并在那里建立学堂会话。本稿记录 OneTHU 的 WebVPN 路径。Connect to THU 保留包装地址，并识别学校跳转后的同分区官方学堂会话。当前范围见[插件规格](connect-to-thu.md)。

结论全部来自对 [OneTHU](https://github.com/smartThise/OneTHU) 源码的静态阅读：`c5a0721`（2026-11-18），版本 `0.11.4-fix-3`。未执行真实请求，未用真实账号验证，未核对页面现状。下文凡写“实测”的，是 OneTHU 源码注释中记录的当时结果，不是本次验证结果。

## 结论

- 只读数据面（学期、课程、公告、课件、作业列表与详情、附件下载）在 OneTHU 的实现中完整可复现。
- 技术难点不在 HTTP 调用，而在两处：webvpn 包装下的会话维持，以及大量依赖 HTML 正则的详情页解析。
- 本仓库当前无法直接开工：插件没有可用的凭据接口，后台同步完成后无法通知视图刷新。
- OneTHU 及其上游的许可均不允许直接复制代码，需要先定代码来源策略。

## 一、访问路径

learn 的请求不直连 `learn.tsinghua.edu.cn`，而是经 webvpn 包装：

```
https://webvpn.tsinghua.edu.cn/https/77726476706e69737468656265737421fcf2408e297e7c4377068ea48d546d30ca8cc97bcc
```

该 hex 段对应 `learn.tsinghua.edu.cn`。直连 learn 域没有会话，只会返回一个指向 `/` 的跳转页。这决定了客户端形态：必须先建立 webvpn 会话，再在同一通道内访问 learn，不能把 learn 当作独立的直连站点。

页面里的链接会被 wengine 改写成已包装形态（`/https/<hex>/b/wlxt/…`）。拼接时必须识别这种情况，否则会得到 `/https/<hex>/https/<hex>/…` 的双重包装，服务端返回 404。OneTHU 在通知附件上踩过这个坑，源码注释记为真机实录。

## 二、认证与会话

主链是纯 HTTP，没有 webview 参与。顺序如下：

1. `GET https://webvpn.tsinghua.edu.cn/login?oauth_login=true`，302 到 `id.tsinghua.edu.cn` 登录表单。若 webvpn 侧已有会话，需先 `GET /logout` 清掉再重试。
2. 从表单页取 `#sm2publicKey`。公钥必须以 `04` 开头，否则视为异常页面。
3. `POST https://id.tsinghua.edu.cn/do/off/ui/auth/login/check`，表单字段为 `i_user`、`i_pass`（`"04"` + SM2 密文）、`fingerPrint`（安装级 32 hex 设备指纹）、`fingerGenPrint`（受信凭据，无则空）、`i_captcha`（恒空，不处理图形验证码）。`singleLogin` 与 `deviceName` 仅在用户显式同意“信任浏览器”时才带上。
4. 成功页的唯一可靠标记是正文含 `登录成功。正在重定向到`，从中取锚点。
5. 二次认证走 `POST https://id.tsinghua.edu.cn/b/doubleAuth/login`，用 `action` 区分：`FIND_APPROACHES`、`SEND_CODE`、`VERITY_CODE`、`VERITY_TOTP_CODE`。验证成功后还需 GET 返回的 `redirectUrl` 才能落地登录态。信任设备走 `/b/doubleAuth/personal/saveFinger`，返回的 `object` 即 `finger3`，持久化后下次免 2FA。
6. 兑票：`GET https://id.tsinghua.edu.cn/do/off/ui/auth/login/form/<service-id>`，成功后把锚点改写成 `https://oauth.tsinghua.edu.cn/lb-auth/lbredirect?…` 并跟随，wengine 服务端据此建立业务会话。
7. learn 侧可用 `/b/j_spring_security_thauth_roaming_entry?ticket=…` 漫游，或直接 `GET /f/login` 由服务端 302 完成 SSO。

几条会直接导致“登录成功但数据全空”的细节：

- 发往 `webvpn.tsinghua.edu.cn` 的请求必须剔除 `wengine_vpn_ticket`、`show_*`、`heartbeat`、`refresh`。陈旧匿名票会被服务器优先采信，把已登录请求弹回登录页。
- `id.tsinghua.edu.cn` 与 `learn.tsinghua.edu.cn` 各有一个同名 `JSESSIONID`，必须按域分桶，不能共用。
- 重登必须单飞。并发重登会各自重建 webvpn 会话、互相作废票据。OneTHU 记录了校外连续 14 次失败的现场。
- 登录有 20 秒冷却；失败次数按指数退避，30 秒起、10 分钟封顶。
- `finger3` 丢失会让每次登录都要求二次认证，静默重登必然失败。

会话失效的判据是分散的，OneTHU 至少有五处：HTTP 401；最终 URL 命中 `/do/off/ui/auth/login/`；页面含 `id="sm2publicKey"` 或 `name="i_pass"`；`className` 命中 `id-login-form` / `learn-login-form` / `learn-login-shell` / `server-error-page`；响应头带认证跳转标记。**没有单一判据**，这是复刻时必须先收敛的地方。

## 三、数据面

基础前缀记作 `{P}`（即上面的 webvpn 包装地址）。所有数据接口的 `_csrf` 放在 query string，不放 body。

| 资源 | 方法与路径 | 参数要点 |
|---|---|---|
| 全部学期 | `GET {P}/b/wlxt/kc/v_wlkc_xs_xktjb_coassb/queryxnxq` | `_csrf`；返回裸数组，兼容 JSONP 与 HTML `<option>` |
| 当前学期与校历 | `GET {P}/b/kc/zhjw_v_code_xnxq/getCurrentAndNextSemester` | `_csrf`；`resultList` 含 `firstDay`、`weekCount` |
| 课程列表 | `GET {P}/b/wlxt/kc/v_wlkc_xs_xkb_kcb_extend/student/loadCourseBySemesterId/{学期}/{lang}` | `_csrf`；`lang` 为 `zh` 或 `en`；结果必须满足 `Array.isArray(resultList)` |
| 公告列表 | `POST {P}/b/wlxt/kcgg/wlkc_ggb/student/pageListXsbyWgq`（未过期）/ `…Ygq`（已过期） | body `aoData=<JSON>`，含 `wlkcid`、`iDisplayStart`、`iDisplayLength` |
| 公告详情 | `GET {P}/f/wlxt/kcgg/wlkc_ggb/student/beforeViewXs?wlkcid=…&id=…` | HTML；打开即服务端置读 |
| 课件列表 | `GET {P}/b/wlxt/kj/wlkc_kjxxb/student/kjxxbByWlkcidAndSizeForStudent?wlkcid=…&size=N` | `size` 递增，不是 offset |
| 文件下载 | `GET {P}/b/wlxt/kj/wlkc_kjxxb/student/downloadFile?sfgk=0&wjid=…` | 需会话 Cookie |
| 作业列表 | `POST {P}/b/wlxt/kczy/zy/student/zyListWj`（未交）/ `zyListYjwg`（已交未批）/ `zyListYpg`（已批） | 表单字段 `aoData` 为 JSON 数组，内含 `wlkcid` 的名称和值 |
| 作业说明 | `POST {P}/b/wlxt/kczy/zy/student/detail` | body `id={zyid}`，不是 `xszyid`；返回 `{msg}` HTML |
| 作业详情页 | `GET {P}/f/wlxt/kczy/zy/student/viewCj?wlkcid=…&xszyid=…` | HTML；附件、已提交正文、成绩都在这一页 |
| 作业提交页 | `GET {P}/f/wlxt/kczy/zy/student/tijiao?wlkcid=…&xszyid=…` | HTML；表单控件 `zynr`、`fileupload` |
| 作业提交 | `POST {P}/b/wlxt/kczy/zy/student/tjzy` | multipart，字段顺序 `xszyid`、`zynr`、`fileupload`、`isDeleted` |

作业与公告的列表接口需补 jQuery 特征头，否则 Tomcat 回 400：

```
Content-Type: application/x-www-form-urlencoded; charset=UTF-8
X-Requested-With: XMLHttpRequest
Referer: https://learn.tsinghua.edu.cn/f/wlxt/index/course/student/index
```

注意 `Referer` 用直连域，而不是包装域。BBS 的请求反过来用包装前缀作 Referer，两处不一致是历史遗留，不是笔误。

提交作业时若无附件，`fileupload` 仍要写字面量 `"undefined"`，模拟网页上空文件输入的原样行为。表单必须是真 multipart；OneTHU 有过把 FormData 序列化成字符串 `"[object FormData]"` 导致 400、又被误判成会话过期的记录。

## 四、数据模型

主键：学期 `2025-2026-1`；课程 `wlkcid`；作业 `xszyid`（学生实例，页面与提交用）与 `zyid`（模板，说明接口用）；公告 `ggid`；课件 `wjid`。

课程列表顺带返回计数字段，没有独立的未读接口：

| 接口字段 | 含义 |
|---|---|
| `xggs` | 未读公告数 |
| `xkjs` | 未读课件数 |
| `wjzys` | 未交作业数 |
| `yhddys` | 已回答答疑数 |
| `xwjs` | 待填问卷数 |
| `cytls` / `fqtls` | 参与 / 发起的话题数 |

作业的提交与批改状态**不是从行字段读出来的**，而由请求的是哪个端点决定：`zyListWj` 一律 `submitted=false, graded=false`；`zyListYjwg` 为已交未批；`zyListYpg` 为已批。`cj` 字段是分数与等级码混用，负数映射到 A+ 至 F。行字段里没有“提交方式”，OneTHU 明确删掉过自己臆造的 `submissionType`。

时间：输入兼容 `"YYYY-MM-DD HH:mm[:ss]"`、日期-only、ISO 串、秒/毫秒时间戳、.NET `\/Date(...)\/`。输出统一为 `"YYYY-MM-DD HH:mm"`，秒被丢弃；解析失败返回空串，不产出 `Invalid Date`。时区不强制 `Asia/Shanghai`，用的是设备本地时区。公告列表的服务端顺序本身是乱的，必须在客户端重排。

正文里的 `nr`、`ggnr` 是 base64 包裹的 UTF-8，需要解码。

## 五、已知问题与限制

**分页没有统一语义，且不保证完整。**

- 公告：DataTables offset 分页，`iDisplayStart` 从 0 起，默认每页 50，上限 10000 条。有一整套显式错误：重复页、重复 ID、空页但 total 未到、total 漂移、页返回行数超过请求值、total 不是安全整数。
- 课件：`size` 前缀倍增，200 起，最大 12800。若服务端在不给 total 的情况下提前截断，代码会把短页当作结束，静默漏文件。这是已知风险，不是已解决能力。
- 作业：三个端点都不提供 total，OneTHU 的 SDK 因此把完整性标为 `complete:false` 并附 issue `LEARN_HOMEWORK_ENUMERATION_UNVERIFIED`。

**空 200 不等于会话过期。** 空 body 被单独归类为 `empty`，抛响应异常；只有登录页 HTML 或 401 才算会话失效。这个区分必须保留，否则一次服务端抽风就会触发全量重登。

**403 / 429 / 503 不触发重登**，只抛错；core 层没有超时，也没有指数退避。唯一的自动重试是会话恢复后重放一次。

**附件、已提交正文、可提交判断全在 HTML 里。** 列表 JSON 与说明 JSON 都不含附件。OneTHU 靠 `div.list.fujian.clearfix` 四个区块（附件 / 答案 / 我的提交 / 批改）加 div 配平提取，注释里记录了多次真实页面事故：区块尾一刀切会把导航链接误当附件；正文在第 2 个 `boxbox` 块而不是第 1 个；删 `-->` 会让整段正文变成未闭合注释。这是主要维护成本，页面改版即断，无法用测试消除。

**没有的能力**：成绩单（只能从已批作业的 `cj` 推断）；独立的未读数接口；显式“标记已读”接口（只有打开详情页的副作用）；作业撤回（只有 `isDeleted=1` 撤附件）；问卷与答疑端点（计数器存在，端点未实现）；服务端预览或转码（预览全在本地）。

## 六、许可

这一节直接决定能不能复用代码，需要单独看待。

| 代码 | 许可 | 对本项目的约束 |
|---|---|---|
| OneTHU 自身 | 自定义非商业许可 | 允许非商业使用、复制、修改、分发，须保留版权声明与许可全文；明确禁止用于攻击或滥用清华信息服务 |
| `packages/info-lib`（摘自 thu-info-app v3.17 / v3.19） | Business Source License 1.1 | 首发满四年后转 MIT；当前不可直接取用 |
| 同上，历史快照 `06dc3cf0` | MIT | 唯一可合规直接取用的版本，但缺少后续登录修复 |
| learn 子页与部分交互（移植自 LearnX） | MIT，附例外条款 | 若开发者曾在清华信息化技术中心任职，或项目接受清华相关机构资助，未经授权使用构成侵权 |

OneTHU 之所以能用 BUSL 代码，是因为持有 THU Info 团队 2026-09-16 的非商业二次分发授权，截止 2036-12-31（邮件存档在仓库 `LICENSES/`）。该授权不传递给下游。

因此代码来源有三条路，代价不同：只借接口结论自研；从 MIT 快照起步；或另行取得授权。第一条最干净，工作量最大。

## 七、与本仓库插件能力的差距

插件后台是可信 Node `utilityProcess`，可以直接 `fetch`，出站没有限制。缺的是配套：

| 需要的能力 | 现状 |
|---|---|
| 网络 | 可用，但 manifest 无 network 字段，`requestedCapabilities` 只有旧 schema，运行时不校验 |
| 凭据 | [credentials.cjs](../../packages/host-core/src/platform/credentials.cjs) 有 store/use/revoke，未接 preload、未进 `BackendContext`、无 UI 录入通道 |
| 凭据消费方式 | `use` 被设计成宿主侧消费；插件侧要么拿句柄由宿主代发请求，要么把明文交给插件进程 |
| 调度 | 无宿主调度器；只能 resident 后台自建 timer，无唤醒补偿 |
| 后台→UI | 无推送；只在直接服务调用返回 `invalidates:true` 时通知 |
| 载荷 | 服务与 Job 只支持 `string` / `string[]`，JSON 编码上限 64KiB |
| Job | 只能由已持久化工作区的视图实例提交，默认 10 秒，无 reconcile 与 checkpoint |
| 登录窗口 | 无 webview、无 `shell.openExternal` |

两条不能碰的红线：凭据不能进 config（会写进工作区库并随布局导出），也不能进 job input（任务表持久化完整 input）。把 token 存进插件自己的业务库可以运行，但该库会被 `VACUUM INTO` 进每次备份，与“凭据默认不备份”冲突。

校园属于新业务范围（[prd.md](prd.md) 列为后续独立规格），按仓库约定，动工前需要立独立规格并同步 PRD、ADR、计划、QA。

## 八、前期准备

按阻塞程度排：

1. **定代码来源与许可前提**：纯自用还是要分发；能否接受引入 BUSL 派生代码。
2. **把凭据接口接到插件**：句柄创建 RPC、视图侧安全录入、以及“宿主代发”还是“交给插件”的取舍。
3. **定后台同步后的刷新契约**：补后台→UI 失效推送，或明确只在服务调用返回时刷新。
4. **冻结数据契约**：Course / Assignment / Notice 的 JSON schema，以及超过 64KiB 时的分包方式（按课程分批是自然的切法）。
5. **收敛会话判定**：cookie jar、`_csrf` 生命周期、失效判据集中在一个模块，不散落到各端点封装。
6. **保留错误分类**：会话失效 / 限流 / 页面改版 / 空 body 必须可区分。
7. **定验证路径**：真实账号手工打通三条读接口一次，之后全部走离线 fixture 回放。

## 九、待决问题

1. 首版严格只读，还是包含作业提交？提交是有副作用的远端写，而 Job 的 reconcile 未实现，超时只能记 unknown。
2. 登录走哪条路：复刻 CAS 全链（SM2 + 2FA）、宿主内嵌登录窗口（需要新能力）、还是先用导入会话 Cookie 过渡？
3. 代码来源取哪条。
4. 刷新模型：打开即拉，还是常驻定时同步。后者要自负电量、限流与休眠恢复。

## 十、复核路径

本稿每条结论都能回溯到 OneTHU 源码，路径相对其仓库根：

- 端点常量：`packages/core/src/learn/urls.ts`
- 数据模型：`packages/core/src/learn/types.ts`
- 分页守卫：`packages/core/src/learn/pagination.ts`
- 时间归一：`packages/core/src/learn/time.ts`
- 客户端主体：`packages/core/src/learn/client.ts`
- 认证链：`packages/info-lib/src/lib/core.ts`、`packages/core/src/http.ts`
- 许可依据：`LICENSE`、`LICENSES/THIRD-PARTY.md`

投入使用前需要在真实环境重核的最小集合：webvpn 包装前缀是否仍有效；`_csrf` 是否仍从课程列表页取；作业三态端点是否仍在；`fujian` 区块结构是否仍是四块；二次认证 action 名是否未变。以上任一项变化，本稿的对应段落即失效。
