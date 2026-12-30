# orchestration-ui：流程

只读地查看编排运行时（[`../orchestration/`](../orchestration/)）每次运行干了什么。运行出现在四个地方：

- **发起它的对话里的一行卡片**：从 Paseo agent 里跑的 flow，会在那个 agent 的对话里放一行卡片，跟着运行原地更新：
  `flow 名 输入 · 一句话状态`，加一个按钮（等批准时「去批准」，停了或出错时「看原因」，其余「在旁边看」）。一句话
  的预算是 30 个字，不含 flow 名。「去批准」直达有那张审批卡的对话，「看原因」直接打开详情的结果区。运行中的卡片仍可打开
  右边的流程栏（窄屏上打开标签页）。运行时正在把一个答案发回原来的 agent
  改的时候，句子写成「步骤 · 改 N 处（第 2 轮）」；改好之后卡片不再提它（细节在详情里）；因为答案核对几轮还不过、或者
  一个撤不回的步骤不知道做没做而停下的，写「步骤核对 3 轮还不过」「要你确认「步骤」做没做」。
- **会话旁的流程栏**：Explorer 里的「流程」标签，桌面上和对话并排。和对话卡、详情、侧边栏共用「在跑 / 等你批准 /
  停了 / 出错了 / 完成」的状态文字和图标。完成的折叠成一行「完成 · 近 24 小时 N」。一行是 flow 名和一句状态，
  「去批准」直达审批会话，「看详情」打开运行详情。点一行在栏里展开这次运行：每个阶段一行，
  各挂着的会话有「对话」按钮（`$.again` 接着问的是同一个 agent，只有一个按钮），阶段后面写发生过什么：「改 2 处（第 2
  轮）」「改过 2 轮」「沿用上一段」；停在不知道做没做的步骤上，多一行红色的它；运行结束时告诉了负责会话的，有一行
  「负责会话：已告知」和它的「对话」；最下面「看详情」打开标签页。
- **workspace 里的「流程」标签页**：运行的完整视图（图、时间线、事件、抽屉）。发起的 agent 和它派出的 agent 都在同一个
  workspace 里，运行也作为一个标签放在那里。顶上是这个 workspace 的运行。
- **侧边栏「流程」**：运行记录可搜编号、事项、流程名或摘要，可同时按流程、状态、事项和日期筛选。接着跑的记录按 `resumeOf` 合为一件，可以逐次展开。顶部列待审批、要核对的步骤和 7 天内失联的运行，以及在跑的和最近 20 件的结果。终端里跑的、别的机器上的运行都能在这里找到。主机名只标在远端运行的行上。
  「流程目录」可搜流程名和说明，点进详情能看阶段、输入、命令和源码问题。用「查看运行记录」回到按该流程筛选的列表。

## 流程叫了 AI，告诉人一声

流程出问题时，运行时会叫起负责它的对话（`../orchestration/CONVENTIONS.md`「跑完叫醒」）。那个对话在后台工作区里，平时看不到，又要花钱。
设置里填了「流程叫了 AI 时发到哪」（`pushTo`，写法 `渠道:地址`），那一轮结束时就把原因、处理的对话和模型、花费、结论发过去，一次运行一条。

- 只认运行时账本 `<logDir>/steward/ledger.jsonl` 里 `via: "steward"` 且送到了的运行。流程安静跑完、或者是别的对话自己起的，都不发。
- 这一轮花费是开始和结束时累计值的差；开始时没记到就只写累计，不猜。
- daemon 重启前叫起的不补发。发不出去只记日志，不重试（POPO 渠道自己会排队重发）。
- 需要宿主有 `server.deliver` 和 `server.paseo`（fork 版）。

## 流程栏认哪些运行

一个运行属于一个 workspace，当：运行时为它建的 workspace 就是这个（运行事件里的 `workspace` 事件，见
`../orchestration/EVENTS.md`），或者发起它的 agent 在这个 workspace 里。两种都算，同一个运行不会出现两次。

- 停了的运行（停下、出错、失联）留 7 天；有后一次运行接着它跑的（`run.start.resumeOf`）就不再列。完成的留 24 小时，
  更早的去「流程」页看。
- 栏用列表 RPC（3 秒一次，一次给全部运行）取数，每个运行带着和对话里同一份卡片数据，所以两处说的是同一句话。
- 栏不知道人正在看哪个对话（宿主只告诉面板它在哪个 workspace），所以「对话」按钮是打开那个 agent，不是高亮。
- 手机上 Explorer 是整屏覆盖层，在跑的卡片改开标签页。从流程栏查看详情时打开独立页面，从对话卡查看停止原因和去审批都直接打开目标。
- 宿主不会把插件的 Explorer 面板自动列成标签（`+` 菜单里没有它），所以流程栏要由插件打开：卡片的按钮、对话输入框里
  的 `/flows`、Command Center 的「打开流程栏」。打开过的标签浏览器会记住。

## 有哪些流程

目录列运行时认得的全部 flow，每行显示名字、说明、最近一次运行的结局和累计次数。没跑过的写「还没跑过」。
顺序：要你处理的、运行中的、最近跑过的（新的在前）、没跑过的、文件读不了的。点一行进这个流程的页面：说明、阶段、
每个输入（参数名、类型、可选值）、怎么跑（可复制的命令行）和源码问题（和 `orch check` 同一套）。

数据来自运行时的 `node orch.mjs list`（`../orchestration/runtime/catalog.mjs`：在 flows/ 和 config.json 的 `flowsDirs` 里把每个
`.mjs` import 一遍，只读元数据，不调用 `run`），插件在 daemon 的 node 里（插件 server 是 daemon fork 出来的，
`process.execPath` 加 `ELECTRON_RUN_AS_NODE`）起它，结果记 10 秒。插件是单独安装的，**不能 import 运行时**，也不知道自己在哪个
checkout 里，所以要在设置里填 **`orchPath`**（`paseo-plugins/orchestration/runtime/orch.mjs` 的路径）。没填、或者跑不出来，
页面顶上有一条黄色提示写明原因，下面退回成"只显示跑过的流程"（从运行记录的 `run.start` 里认）；运行记录里有、列表里没有的流程
（从列表之外的文件跑的、被改名或删掉了）也以这种方式留着，标「只见于历史」。次数和最近一次使用全量运行记录。

详情页先显示运行结果、未完成的事和下一步。流程可由 `orch.mjs summary <runId>` 提供结果摘要，契约见 [EVENTS.md](../orchestration/EVENTS.md#结果摘要)。插件沿用 `orchPath` 和已解析的日志目录起子进程。运行完成后才取摘要，失败时显示事件里的原结论或停止原因。等待审批时可以打开承载该卡的会话。接续位置以文字显示。

去批准前从运行事件和宿主最新的待答复请求核对运行、审批步骤和载体会话。每张卡仍由人到对应对话里答复。

审批经过按卡列出结果、意见和等待时长。等待占比按本次运行的起止裁切并合并审批区间，费用不全时标为部分费用。下方可以打开流程图、时间线、输入和事件原文。图与时间线里的沿用步骤折叠展示，也能展开查看。

没有流程摘要时，长结论和拼接的产物分行显示，网址由宿主打开。接着跑的记录按 `run.start.resumeOf` 往前找，合计用时合并重叠区间，费用注明已记录的范围。输入按事件中声明的 `default` 比较，旧记录缺少缺省值时保留实参并标明未知。

详情抽屉从审批、图、时间线或“输入”打开，桌面可拖宽，窄屏弹出。点事件行查看和复制完整 JSON，可从事件跳到对应调用。旧日志中的通知、输入、停止原因和调用输出仍可在抽屉查看。长输出仍默认折叠。

## 属于哪件事

起这次运行的一方可以说它是为什么起的（`orch.mjs run --affair`，契约见 `../orchestration/EVENTS.md` 的 `run.start.affair`）：
一句话 `label`，加上可选的外链 `url` 或指向某个插件某一屏的 `link`。详情页用这句 label 标识运行，输入抽屉保留原链接，列表每行也用它代替输入号。这里不认识任何具体的插件，只画它拿到的：

- 有 `link`：宿主有 `navigation.openPluginScreen(pluginId, screenId, params)` 就用它（不重载，手机上也能用）；
  宿主没有，就退回那个插件屏的路由（`/h/<host>/plugin/<plugin>/surface/<screen>?param.<k>=<v>`，同 Paseo app 的
  `buildPluginSurfaceRoute`）做整页跳转，链接旁边写明"会重新载入页面"（连接会断开重连，内存状态全丢）。手机端没有路由
  可跳，没有宿主的接口时有 `url` 就退到 `url`，否则只显示文字。
- 只有 `url`：用宿主的 `openExternalUrl` 打开（桌面端走系统浏览器），宿主没有再退到 `Linking.openURL`；`url` 的主机名
  显示在 label 旁边，因为 label 写什么由调用方说了算，去哪儿不该由它说了算。
- 都没有：只显示文字。

事件文件是磁盘上的数据，`label`、`url` 当不可信文本：label 去掉控制、改变文字方向、零宽和不显示的字符，超过 120 字符截断，
`url` 只认不带账号密码的 http(s)，`link` 的名字不合白名单就当没有。字符清单在 `../orchestration/fixtures/affair-cases.json`，
运行时和这里都按它测。

**测试的范围**：跳转往哪儿去、显示哪些字，是 `shared/affair.ts` 里的纯函数，测了（三种情况、手机、宿主有无接口、恶意输入）。
`client/affair.tsx` 本身没有渲染测试：这里没有能在 node 下渲染 React Native 组件的设施，组件只过了类型检查。另外
`npm run typecheck` 在这个环境里是红的（装的 `@getpaseo/plugin` 0.12.0 缺 `addScreen`、`openScreen` 等新接口，main 上也一样），
所以 `props.host`、`layout.platform` 这类新用法没被真正检查过；要在装了 fork 版 SDK 的环境里再跑一遍。

## 运行"活着"怎么判

只看运行时写的占位文件 `<runId>.claim`：最近 2 分钟被碰过就是活着，过期就是失联（`server/alive.ts`
`checkLiveness`，表在 `shared/liveness.mjs`，那是运行时 `../orchestration/runtime/liveness.mjs` 的拷贝，由
`npm run sync:liveness`（在 orchestration/ 里）复制，别手改；测试比对文字相同，并逐行按
`../orchestration/fixtures/run-state-cases.json` 测）。pid 只用来证明**死了**：持有者那台机器上 pid 不存在，不管占位多新都算
失联；pid 还在不说明什么（会被复用），占位过期而 pid 还在时显示"占位文件超过 2 分钟没有更新，运行多半已经停了"。没有占位文件的旧
运行，仍按 pid 和安静时间判。

它不启动运行、不批人闸、不改任何文件；唯一写的东西是发起对话里的那张卡片（在 daemon 内存里，见下）。

## 发起对话里的卡片

卡片的数据是 `shared/card.ts` 的 `RunCard`，句子和分组在 `shared/bar.ts`（卡片和流程栏共用），栏里展开一次运行的阶段行在
`shared/stages.ts`。

- **贴给谁**：`run.start.caller` 那个 agent，三条都满足才贴：caller 不为 null（终端里跑的没有）；`run.start.hostname`
  是 daemon 所在的机器（别的机器上的 agent id 对这个 daemon 没意义）；daemon 认得这个 agent。
- **怎么更新**：daemon 侧监视 `<logDir>/runs`（文件事件、每 5 秒复查没结束的运行、每 30 秒全目录兜底），用同一个
  id 往 caller 的时间线追加卡片，Paseo 把它原位替换。卡片内容变了才追加，两次至少隔 2 秒；人闸开或关、运行结束、
  失联立即追加。卡片挂在屏幕上、运行没结束时，它自己每 5 秒问一次最新状态（`runs.card`），插件不回答时卡片上写明。
- **重启**：Paseo 只在 daemon 内存里保存插件追加的时间线项。插件 reload 后按同一个 id 重贴，不会出第二张；
  daemon 重启后卡片都没了，只补没结束的和 10 分钟内结束的运行，贴在对话末尾。caller 还没加载（daemon 刚重启、
  还没人打开它）时，从 30 秒起翻倍重试，最长每 10 分钟一次。
- **需要 `server.paseo`**：插件 server 往对话里写东西靠宿主给的 `server.paseo`，目前只有
  [fork 版 Paseo](https://github.com/CN-liuzhiyang/paseo) 提供。没有它的宿主上插件照常装、照常用，只是不贴卡片：
  daemon 日志里有一行说明，设置页「发起对话里的运行卡片」下写着原因。设置里也可以自己关掉卡片。

## 数据从哪来

运行详情的数据来源是运行事件流 `<logDir>/runs/<runId>.jsonl`，契约见
[`../orchestration/EVENTS.md`](../orchestration/EVENTS.md)。插件不依赖运行时的代码。

`logDir` 的找法和运行时一致：插件设置里填的 → daemon 进程的环境变量 `ORCH_LOG_DIR` →
`ORCH_CONFIG` 或 `~/.paseo-orchestration/config.json` 里的 `logDir` → `~/.paseo-orchestration/logs`。
注意第二条读的是 **daemon** 的环境，不是你跑 flow 的那个终端；两边不一致时在设置里直接填。

- 运行记录和目录：读取整个目录的首尾事件获取已结束运行，按文件大小和修改时间缓存。搜索先逐次匹配，再按件返回，每页 30 件。翻页和展开基于同一份快照，新记录到达时页面提示刷新。
- 流程栏：运行按字节偏移增量折叠，因为要知道哪些调用还开着才分得清「运行中」和「失联」，也要知道
  每个阶段走到哪才画得出色带。已结束的运行折叠一次，按文件大小和修改时间缓存；超过 8 MB 的已结束
  运行只读首行和末行，没有色带。
- 详情：客户端带着上次的字节偏移来要新增的完整行，运行中约 1.5 秒一次，失联时 5 秒一次，
  拿到 `run.end` 就停。最后半行留到下次。
- 没有 `run.end` 的运行是「运行中」还是「失联」：`run.start` 记下的 `hostname` 就是 daemon 所在的机器时，
  daemon 直接查 `pid` 还在不在（`process.kill(pid, 0)`，EPERM 也算在），不在就立刻判失联；进程在就是运行中，
  安静再久也只是注明"多久没有新事件"。别的机器上的运行、或者没有 `pid` 的旧文件，查不了进程，才按阈值猜：
  安静超过默认 15 分钟（设置里可改）显示失联，正在等的调用自己的 `timeout` 更长时按那个算。
  判定在 daemon 上做完随 RPC 带给界面，列表和详情是同一个答案。进程先查、事件后读，所以进程写完
  `run.end` 就退出时不会被误判。
- `call.agent` 一到，进行中的调用就能「在 Paseo 中打开」对应的 agent。
- 时长的「现在」：运行中量到当前时间；结束或失联的运行量到最后一条事件，不会越数越多。
- 契约之外、运行时新加的字段，有就用、没有就退回：`call.start.title` 是人话标题（旧日志里的
  `[advise]`、`[draft] #100231` 显示成「所在阶段 · advise」）；`call.start.headline` 指定输出里哪个字段
  是节点上的一句话，没有时按启发式猜；`run.end.summary` 是结论条上的一句话结果，没有时退回
  「完成」或停下的原因。

## 图是怎么推出来的

`shared/graph.ts` 从折叠好的运行状态推出图，纯函数，列表和详情共用：

- 每个 `phase.start`…`phase.end` 是一次**访问**，一个框；同一阶段第 n 次进入是第 n 次访问。
  调用挂到开始时该阶段还开着的那次访问上。阶段外的调用是无框节点，连续的 `do` 合一组。
- 访问按开始时间排，时间区间重叠的归入同一列（并行，上下堆叠），不重叠的从左往右。框里的调用
  用同一规则分成「波」，连续两个以上单独的 `do` 折成「N 个脚本步骤」。**箭头只表示先后，不表示
  数据流向**：事件里没有「这个调用用了谁的输出」。
- 某阶段被重新进入时，从它第一次进入起、到第一轮里没出现过的阶段为止，收进「↻ N 轮」，每轮一行。
  这是**推断**：flow 不声明循环；形状对不上（比如中间夹着并行的列）就平铺，不会丢节点。
- 节点上的一句话：step 声明了 `headline` 就用那个字段；否则数脚本返回的检查项（`passed`/`ok`），
  或取输出里第一个短字符串、布尔、列表；人闸给判定。

## 装

插件放在这个仓库里，Paseo 从 git 装、装时跑 `npm ci`（只装类型检查和测试用的依赖，运行时模块
由 Paseo 提供）：

```bash
paseo plugin add CN-liuzhiyang/paseo-plugins:orchestration-ui
```

或者从本地目录装（改代码后 `paseo plugin reload orchestration-ui`）：

```bash
cd orchestration-ui && npm install
paseo plugin install /absolute/path/to/paseo-plugins/orchestration-ui
```

要求 Paseo 0.11 及以上（screen 参数），发起对话里的卡片另外要 `server.paseo`（见上）。daemon 的
`pluginsEnabled` 要开着。装完 `paseo plugin ls` 里应是 `running`，侧边栏出现「流程」，workspace 的
新标签里有「流程」，Command Center 里有「打开流程」「打开流程栏」（输入框里 `/flows` 同样打开流程栏），设置 → 插件下有它的设置页。

## 开发

```bash
npm install
npm run typecheck
npm test
```

`fixtures/` 里是按契约手写的六份运行，都带 `pid`、`hostname`（占位的 `fixture-host`，不是真机器名）和 `call.agent`：`committee-done`（两个阶段、辩论进了两轮、每轮两个并发调用）、
`hotfix-stopped`（有阶段外的 `do`、有人闸、在「人工审批」停下、最后一个阶段没进入）、
`advisor-failed`（调用超时、阶段 `ok:false`、运行失败）、`survey-unfinished`（两个阶段并发、
一个调用有了 agent 还没结束、一个不认识的事件、末尾半行、没有 `run.end`）、`docfix-waiting`（人闸
正在等人：准备阶段四个 `do`、一轮起草⇄校验的修复、阶段外的 `do`、人闸和另一个 ask 并行、一个声明了
还没到的阶段；带人话 `title` 和 `headline`，没有 `run.end`）。前四份是旧日志，没有新字段，用来测退化。`redo-stopped` 是 2026-10-31 的新事件各来一遍：一个答案被发回改了两轮、
接着问同一个 agent、换人重做、从前一次运行拿来的步骤和答案、一个撤不回的步骤不知道做没做而停下、`wake` 告诉了负责会话
（`server/redo.test.ts` 按它测，截半条流就是「正在改」的样子）。
单测（`server/run.test.ts`、`server/graph.test.ts`、`server/files.test.ts`、`server/cards.test.ts`、`server/redo.test.ts`）和手工预览都用它们（卡片投递的单测另外在临时目录里逐条写合成事件流；折叠、拖宽上下限、标签页焦点在 `server/fold.test.ts`、`server/focus.test.ts`）：
按 `<runId>.jsonl` 拷进某个 logDir 的 `runs/` 就能在界面里看。要演示 pid 判定，把 `run.start` 的
`hostname` 改成本机、`pid` 改成一个活的或已退出的进程；`docfix-waiting` 最好再把时间戳整体挪到
最近，否则「已等」会是好几个小时。

想在真界面里看又不碰在用的 daemon：用 fork 的 CLI 以独立 home 和端口起一个 daemon
（`paseo daemon start --home <临时目录>`，home 的 `config.json` 里写 `daemon.listen` 为别的端口、
`pluginsEnabled: true`，不要带 `PASEO_DESKTOP_MANAGED`），`paseo plugin install ... --host 127.0.0.1:<端口>`，
浏览器打开 Paseo 网页端「直接连接」到那个端口；看完 `paseo daemon stop --home <临时目录>`。
插件设置可以直接写在临时 home 的 `plugin-settings/orchestration-ui/orchestration-ui.json`
（`{"version":1,"values":{"logDir":"…"}}`）。用无头浏览器时注意两点：网页端会自动探测
`localhost:6767`，也就是在用的 daemon，用一个全新的浏览器配置并加
`--host-rules="MAP localhost 127.0.0.1:<端口>, MAP 127.0.0.1 127.0.0.1:<端口>"` 把回环连接都导到临时
daemon（DevTools 的 URL 屏蔽拦不住 WebSocket）；Chrome 的本地网络访问检查会拦住 https 页面连回环地址，
无头模式下要用 `--disable-features=LocalNetworkAccessChecks` 关掉。

## 目录

```
index.server.ts     注册设置、运行读取接口和摘要查询；起卡片投递
index.client.tsx    侧边栏入口、整页 screen、workspace 标签页、Explorer 里的流程栏、卡片渲染器、设置页、Command Center 项
shared/card.ts      发起对话里那张卡片：数据、schema、去重键、哪些变化要立即贴
shared/bar.ts       一行卡片和流程栏共用：分组、一句话状态（字数预算）、唯一的按钮、哪些运行列出来
shared/stages.ts    栏里展开一次运行：每个阶段一行，挂着的会话；阶段后面写发生过什么
shared/fixes.ts     答案被打回、接着问、沿用的字：正在改什么、节点小标、JSON 指针读成人话、为什么停下的一句话
shared/wake.ts      跑完告诉了谁：详情页底部一行，流程栏里负责会话那一行
shared/run.ts       事件折叠成运行状态（纯函数，daemon 和 app 共用）；运行/阶段/调用的状态判定、阶段访问
shared/graph.ts     运行状态推出图（访问、并行列、循环、脚本组、占位）、结论条 hero、节点一句话 headline
shared/format.ts    给人看的文字：时长、成本、「正在做什么」
shared/rpc.ts       RPC 契约
shared/settings.ts  logDir 覆盖、失联阈值、卡片开关
server/lines.ts     按字节偏移读 JSONL：首行、末尾若干行、从偏移起的完整行
server/runs.ts      列表摘要（缓存 + 增量折叠）与单次运行的增量读取
server/logdir.ts    logDir 解析
server/alive.ts     未结束的运行的进程还在不在（只在同一台机器上查）
server/cards.ts     卡片投递：监视 runs/、跟踪本机有 caller 的运行、节流追加、重试、重启补齐
client/run-list.tsx      运行记录页：搜索、筛选、分页和展开
client/run-detail.tsx    详情页：结果、审批、用时与费用，按需打开图、时间线、事件和抽屉
client/graph-view.tsx    流程图，只用 View、flex 和边框（插件 SDK 没有 SVG），颜色全取宿主主题
client/timeline-view.tsx 时间线（甘特条）
client/events-view.tsx   原始事件表
client/drawer.tsx        选中节点的详情与折叠的证据
client/value.tsx         按 schema 渲染结构化输出，长文本、长列表折叠
client/fold.ts           折叠规则
client/resize.tsx        可拖宽的抽屉；client/sizes.ts 是它的宽度上下限
client/run-card.tsx      时间线里的运行卡片（一行）
client/flow-bar.tsx      会话旁的流程栏（Explorer 面板）
client/workspace-runs.tsx 一个 workspace 的运行：运行时建的 workspace 是它的，或发起的 agent 在里面
client/run-panel.tsx     workspace 的「流程」标签页
client/focus.ts          标签页显示哪个运行、哪个节点（打开它的地方先写，标签页读）
client/surface.tsx       侧边栏 screen：列表或一个运行，运行 id 在 screen 参数里
client/affair.tsx        流程名后面那句 label（详情页顶上）；去哪儿由 shared/affair.ts 定
shared/liveness.mjs     活着的判法（占位文件）：运行时 liveness.mjs 的拷贝，别手改
fixtures/           样例运行
```
