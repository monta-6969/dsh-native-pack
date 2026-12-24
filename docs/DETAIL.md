# 原生 DSH 插件能力优化包

五个日常体验优化合并成一个 bundle：会话导出、上下文压缩面板、跨模式续接、空消息守卫、子代理模型。除子代理模型（纯浏览器侧，挂在压缩面板那一行的 `src/client.js` 里）之外，每项能力仍然各自一行，可在插件页分别查看状态。

## 会话导出

会话头部「…」和左侧会话行「…」各有一行「导出为目录并复制路径」。点击后，浏览器只把会话 id 交给 Host；Host 对一次 `sessionQuery.readSession` 快照调用官方 `formatSessionMarkdown` 生成正文，并从同一份快照收集图片引用（`sessionPersistence.stat` 的路径仍写进「Session file」块），写成：

```text
<outDir>/<sessionId>/
├─ transcript.md                官方 Markdown，图片标签改写为相对链接
├─ media/<附件id>.<ext>         被引用的图片；同一张只存一份
└─ .session-path-export.json    本插件的目录标记，清理只认它
```

默认 `outDir` 是 `~/.dsh/exports`，`retentionDays` 默认 3 天（≤0 关闭）。每次导出成功顺带清理一次过期目录，启动时也扫一次。清理只删带标记的目录，导出根目录里的其它文件和目录一概不碰；一个不是本插件写的同名目录会被让开，导出改用唯一子目录。

正文与图片引用同源：Host 只读一次 Session，浏览器随请求带来的旧 Markdown 会被忽略，因此不会出现正文来自快照 A、图片队列来自快照 B。官方 formatter 是惰性 `import('@deepseek-ai/dsh-session-log-export')`（包在 `peerDependencies` 声明，`dsh-app-boot` 的链接插件解析层把它指到安装副本）；旧 Host 或不导出的环境会回退到旧契约——客户端 `GET api/session.markdown` 后用 `{ sessionId, markdown }` 重试，此时 Host 仍从一次 `readSession` 取引用。回退只在 Host 返回 501（或旧版 Host 的 400）时发生。

图片标签只在整行就是一个标签时改写成 `![名字](media/…)`；正文里引用的标签、代码块里的标签保持原样。链接 alt 文本会重新转义图片名里的 `]` 与 `\`（否则含 `]` 的名字会提前闭合链接，末尾的 `\` 会转义右括号）。参考队列按出现顺序逐项消费：某张图读不出来时，那一处保留纯文本标签，不会把后一张的链接顶上去；队列用完后仍多出的标签也保持纯文本，不会借用上一张的文件。导出完成后的 toast 会报告未能读取的图片数量。

## 上下文压缩

面板挂在输入框下方的「上下文已用」圆环上：

- **自动压缩阈值**：1%–99%。拖动后 600 ms 写入当前会话所属预设的单独值；保存失败时滑条回到宿主真值并给出错误。
- **立即压缩**：等价于 `ctx.commands.execute(agent, '/compact')`，会话运行中不可用。历史大到摘要请求必然溢出时会先拒绝并说明原因。
- **累计压缩**：本会话成功压缩次数（含手动与自动，不含工具结果裁剪）。
- 发送按钮右下方的「插话 / 排队」开关写的就是 DSH 的「Enter 行为」设置；排队模式下 `/compact` 会等到真正空闲再执行。

阈值按预设分开存在 profile 目录的 `dsh-native-pack.prefs.json`。文件不存在时会读合并前的 `compact-panel.prefs.json`；文件解析不了或形状不对时，保存前先改名留档，不会静默抹掉其它预设的值。

自动触发在轮末判定、`agent/status` 变为 `idle` 时用 `prepend` 执行，因此 goal 继续时压缩抢在下一轮之前。同一压力值只试一次，失败要再涨 5% 才重试；bili 接管时自动停手。

## 发送方式与排队压缩

「插话 / 排队」写的是 DSH 自己的 `ui-conversation` 设置字段 `busyEnter`（设置 → 通用 → Enter 行为），插件只负责把它摆到发送按钮右下方：

- 开关是 `conversation.input.right` 里的 portal，`fixed` 定位，按官方发送按钮的实时几何摆放（`[data-composer-card]` 里最后一个 `button[class*="primary"]`，每 240 ms 量一次）。
- 悬停 180 ms 展开人字形两档（绕左中点 ±9° 旋转）。「还在里面」按量出来的真实矩形判定：按钮、扇形、两档按钮旋转后的矩形的并集，再外扩 12 px；离开 50 ms 收起。安全区是连续的，所以往里走不会误判。
- 用户从未在这个字段上表过态而当前是排队时，首次加载补写 `steer`，之后不再干预。
- 排队模式下 `/compact` 由 `ctx.commandUi.decorate` 接管「裸回车 / 菜单选中」两条路径，转成 `POST /api/coding-next/compact/queue`；带参数的 `/compact x` 不走装饰器。Host 在 `agent/status` 变 `idle` 时 `prepend` 执行，会话空闲时直接开跑。
- 排队期间 `conversation.input.dock` 显示提示条，4 秒轮询一次 `state`，可取消。
- 队列是 Host 进程内存里的模块级 Map；到点被别的驱动抢走空闲会重排，最多三次。

## 跨模式续接

「转换对话模式」出现在两个会话「…」菜单里，子菜单列出全部模式。点一个：

1. 取源会话最近一个完成轮次的前缀（包括轮末之后的独立事件）；
2. 新建一个运行目标模式的会话，把前缀原样作为种子，追加 `session/end-seed`，未闭合的尾部用合成的错误工具结果 + `step/end` + `turn/end` 收口；
3. 写入新会话自己的模式记录与标题（`源标题（模式名）`，同模式重载是 `（模式名 · reload N）`），打开它。

源会话不被改动、不被归档、不被停下。点当前模式用于「改了配置想让它生效」：新会话按该模式当前修订版挂载，历史仍是旧组合写下的。

标题与「是否为同模式重载」只读继承前缀（`events.slice(0, boundary + 1)`）：最后一个完成轮之后、开轮期间新写的 `session/title` 或 `agent-preset/selected` 不会进入 seed，因此子会话不会以未继承的内容命名，也不会把模式切换误判为 reload。目标模式挂载时注册的模型切换提示沿用 0.3.0 官方监听器语义：跟在这一步输入之后、第一条 `source.form === 'snapshot'` 的上下文消息之前（没有快照则追加到末尾），并深冻结；同路由、仅推理强度变化、abort、reject、空首步与清空的 continuation 都不加提示。

子代理路由授权以**当前设置**为准：源日志里的授权事件会被改写成当前允许的路由；设置关闭时改写成会话自身默认路由（等价于没有额外授权），不会把已经关掉的更宽授权带进新会话。失败留下的半成品会话会被归档。

## 空消息守卫

生成中途失败（断网、超时）后，失败轮次上的「重试」续跑时发送的是一条 content 为空的用户消息。宽松网关会丢掉这一轮，严格网关会拒绝整个请求（`message content cannot be empty`）；这条记录留在表面之后，该会话此后每次请求都会失败。

但这条空消息**在持久层是合法的**：官方 `conversationContinuation` 投影只把「`surfaceOp === 'append'`、`source.kind === 'retry'` 且 `content.length === 0`」的 `user/message` 认作可重试的续跑输入；失败轮次的 `turn/end` 只有 `admitted && failedAttempt` 才产出 `ending`（「重试」按钮的依据），`dsh-client-ui-chat` 也只把这一形状画成隐藏的 `turn-trigger`。所以守卫**不改写** `agent/pre-step` 的 `decision.messages`，也不用 surface `replace` 阴影任何节点：日志与模型表面原样保留官方 `retry` 记录，重试再失败仍可继续重试，恢复/分叉/回放看到的也还是同一条记录。

修复只发生在 **`llm/stream` 请求边界**：

1. 监听 `llm/stream`。请求里没有空用户消息时原样 `next()`（同一个请求对象，不拷贝、不重发）。
2. 请求里含空用户消息（`content: []` / 空字符串 / 只有空文本块）时，拷贝一份 options，把副本 `messages` 里的空项替换成占位文本（`source.kind = 'empty-message-guard'`，只存在于请求副本），其余消息按原对象透传；在副本上打一个不可枚举的 Symbol 标记，再 `ctx.llm.stream(copy)` 让它重新走正常 waterfall。原请求（循环构建的 request 是 deep-frozen）与原始消息对象一个字节都不动。
3. 重入的副本带标记，守卫直接 `next()`，不会链式替换；占位消息非空，所以之后带着已替换文本的请求也自然幂等。

`llm.stream(request)` 与循环正常走的 `preparedCall.stream(request)` 都会经过 `llm/stream` waterfall（`dsh-llm` 的 `streamWithRegistration`），因此两种入口都覆盖；同一个 `llm/stream` 也会经过 `/compact` 摘要等其它模型调用。做法与 `llm-rescue` 对缺失 provider 的改投相同：拷贝 options → 标记 → 重新进入 waterfall。

已知取舍：重入的副本是 hand-built request，不再是 `isAgentLoopRequest` 的对象。`dsh-session-title` 的 `onMainRequest` 已经在原请求（prepend 监听器先看到它）上跑过，副本被跳过正好避免重复；若 profile 另外启用了 `dsh-timeline`，它的 prepend 监听器会为同一 signal 的副本再记一次 snapshot（只影响含空 retry 的请求，不影响重试本身；`llm-rescue` 的改投路径同样有这个特性）。

原始日志一个字节都不改；`placeholder` 只出现在请求副本里。幂等。配置：`enabled`、`placeholder`、`logRepairs`；`inject` 从 `agents` 改为 `llm`。

## 子代理模型

DSH 的子代理目录每一行只画「描述 / 名字 / 模式 / 活动状态 / token / 时长」，从不画模型；打开子代理会话后，官方对带地址的子代理会话又刻意不提供 `/model` 与输入框模型选择器。结果是：一屋子子代理在跑，却没有任何地方能看到它们各自用的是哪个模型。

模型其实一直在客户端手里。每个子会话的 `request/header` 记着每次请求实际用的路由，官方的 `modelSelection` 投影把它折成 `{ lastUsed, next }`；子代理目录菜单打开时，官方 `prepareCatalog` 会对每个直接子会话调 `refreshProjections`，读的是**完整**投影集（不是摘要键），所以 `modelSelection` 已经躺在浏览器的 `projectionsBySession[子会话 id].values` 里，只是没人画。子代理身份投影（`subagent` key）折叠 `subagent/descriptor` 时只保留 `mode` 与 `label`，`agentProvider / agentModel / agentReasoningEffort` 当场丢掉——所以不能指望从那一行里读。

本能力只做「画出来」，不加 Host 半边、不写新投影、不改官方行：

- **会话面板分栏**：0.2.2-rc.3 起子代理条目整体搬进会话面板，旧的目录菜单与它的页脚槽位（`conversation.session.header.actions.subagent.footer`）一并删除；这里改为注册一个静态面板分栏 `conversation.session.panel.section`（list 槽位，注册时必须给 `id`、`order` 与 `label`，标题由面板画，组件只画内容）。分栏里按目录顺序列出每个子代理与 `模型 · 推理强度`。已经展开过的下级一并列出、按层级缩进一级；`external` 模式的条目（外部执行，没有本地会话）标为「外部执行」；还没读过投影的直接子会话先显示「未读取」，同时对它触发一次 `refreshProjections`（与官方开子代理分栏时做的是同一件事，官方自身也会去重正在进行的读取），读到后显示「尚未发起请求」或实际模型；有 `next` 却没有 `lastUsed` 时显示「将使用 …」并同样变淡——那是它下一次请求会用的路由，还没被任何请求消费过。顶部一行汇总「N 个子代理 · M 种模型」，路由相同只算一种。
- **头部标签**：当前会话本身是子代理时，会话头部（`conversation.session.header.actions`，order 12，紧随官方目录触发器）补一枚模型标签。取 `lastUsed`；没有 `lastUsed` 只有 `next` 时显示「将使用」并在 `title` 里说明。根会话不渲染——那里的输入框本来就有选择器。
- **显示名**：模型 id 与推理强度 id 换成 Host 模型目录里的显示名（0.2.3 起是 `remote.models.catalog()`，旧的 `remote.session.modelCatalog()` 已删），拿不到就原样显示 id。同一个模型 id 出现在多个 provider 下时，那一行带 `provider/` 前缀，避免两行看起来一模一样。目录在模型清单、凭据、设置变化与重连时失效重读，与官方选择器盯的是同一组事件。

## 限制

- 依赖官方 `compaction-basic`、`command-compact`、`sessionQuery`、`attachments`、`agentPresets` 等服务；缺服务时对应能力明确停手。
- 合并前旧包导出的目录没有标记文件，不会被自动清理。
- 压缩队列在 Host 进程内存里，应用重启会丢。
- 同名同尺寸图片仍只能按出现顺序区分。
- 只适配 Web / Desktop 的对话页槽位；官方换实现时面板可能退回官方圆环，不会白屏。
- 子代理模型只读「最近一次请求」：子代理在一个会话里中途换过模型时，列表显示的是最后一次实际用的路由，不是它历史上用过的全部。外部执行（`external`）的子代理没有本地事件流，除名额外的信息一概不显示。
