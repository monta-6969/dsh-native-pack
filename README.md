# 原生 DSH 插件能力优化包（dsh-native-pack）

把六个解决 DSH 日常痛点的能力合进一个 bundle：会话导出为本地目录（含图片）并复制路径、上下文占用圆环与轮末空闲自动压缩（含发送方式开关与 `/compact` 排队）、把进行中的对话无损续接到另一个模式、自动修复断网重试留下的空用户消息、直接看到每个子代理用的是哪个模型，以及在 DSH 0.3.0 / 0.4.0 配置写入剪掉手工 provider 后自动把请求改投到会话当前选中的新模型。前五项在「插件」页各自独立成行；「子代理模型」是纯浏览器侧能力，沿用压缩面板那一行（同一份 `src/client.js`），不额外占一行。

## 你会看到什么

| 能力 | 界面入口与可见行为 |
| --- | --- |
| **会话导出** | 会话头部「…」与左侧会话行「…」菜单新增「导出为目录并复制路径」。点击后由 Host 对**同一份会话快照**运行官方 `formatSessionMarkdown` 并收集图片引用（不再让浏览器 Markdown 与 Host 图片队列来自两次读取），把图片落进 `~/.dsh/exports/<sessionId>/`（含 `transcript.md`、`media/<附件id>.<ext>` 与 `.session-path-export.json` 标记）；读不到官方 formatter 的 Host 自动回退到浏览器取官方 Markdown 的旧流程。目录绝对路径写入剪贴板，右下角 toast 提示结果。 |
| **压缩面板与自动压缩** | 输入框下方「上下文已用」圆环（`conversation.composer.dock` 槽位）：展开可见系统提示词/工具定义/对话消息 token 构成、累计成功压缩次数、1%–99% 自动压缩阈值滑条（按对话预设分开保存，默认 35%）与「立即压缩」按钮。轮末达到阈值时，在 `agent/status` 变为 `idle` 的瞬间优先执行 `/compact`（抢在 goal 下一轮之前）。 |
| **跨模式续接** | 会话头部「…」与左侧会话行「…」菜单新增「转换对话模式」，子菜单列出全部模式。选其他模式会新建目标模式会话，原样继承到最近完成轮次（含轮末独立事件）为止的事件、附加 `session/end-seed` 并打开；选当前模式显示「（当前 · 重新载入）」，用于让修改后的模式配置立即生效。 |
| **空消息守卫** | 无界面按钮，在 Host 的 `llm/stream` 请求边界自动生效。生成中途断网或超时后点「重试」会发出 content 为空的用户消息：守卫**只在发给模型的请求副本里**把空用户消息换成占位文本，让重试当轮成功；会话日志与模型表面保持原样（仍是官方 `conversationContinuation` 识别的 `retry` 空消息），所以重试再失败仍可继续重试，原始日志一字节不改。 |
| **子代理模型** | 会话面板（标题栏开关打开的面板）新增「子代理模型」分栏，按目录顺序列出每个子代理及其最近一次请求实际使用的模型与推理强度（如 `deepseek-v4.1-flash · max`），已展开的下级按层级缩进、外部执行的条目单独标注、还没读过投影的显示「未读取」并自动补读一次、还没发过请求但已排好路由的显示「将使用 …」；顶部一行汇总「N 个子代理 · M 种模型」。打开某个子代理会话时，标题旁再补一枚同样的模型标签——官方对子代理会话刻意隐藏了 `/model` 与输入框模型选择器，这枚标签是那里唯一能看到模型的入口。 |

## 发送方式与排队压缩

输入框发送按钮右下方会出现一枚「插话 / 排队」开关，它直接绑定 DSH 自身的 `ui-conversation` 设置字段 `busyEnter`（对应「设置 → 通用 → Enter 行为」），不另造投递逻辑，保证输入框回车、发送按钮与设置页三处一致：

- **定位与悬停**：开关通过 `conversation.input.right` 槽位以 `fixed` 定位贴在官方发送按钮右下方（每 240 ms 量一次按钮几何，不挤动原有布局）。指针在发送按钮上停留 180 ms 展开人字形两档（「插话」/「排队」），安全区为按钮、扇形与两档按钮并集外扩 12 px，移开 50 ms 收起。用户从未在 `busyEnter` 上表态且当前为 `queue` 时，首次加载会补写一次 `steer`。
- **`/compact`** 在插话和排队两种模式下都由宿主判断时机。空闲会话立即压缩，忙碌会话等当前轮结束后执行一次。配置了本机 Codex 适配器时，`codex-local` 使用 Codex 线程压缩，其他模型沿用 DSH 摘要。普通消息仍遵循发送开关。
- **排队提示条与寿命**：排队期间输入框上方（`conversation.input.dock` 槽位）显示「压缩命令已排队：这一轮结束后自动执行」及「取消排队」按钮（每 4 秒轮询状态，标签页隐藏时 20 秒）。队列保存在 Host 进程内存的模块级 `Map` 中，插件重载不丢，应用重启会丢；空闲阶段若被其他驱动抢占，最多放回队列重排 3 次。

## 安装

适用于 DSH Desktop 与 `dsh` CLI，安装后重启宿主或在「插件」页启用。

**方式一：从 GitHub 安装**

```sh
dsh plugin --profile <profile> add github:monta-6969/dsh-native-pack
```

**方式二：从 Release tarball 安装**

```sh
dsh plugin --profile <profile> add https://github.com/monta-6969/dsh-native-pack/releases/latest/download/dsh-native-pack.tgz
```

**方式三：本地目录联调（`link:`）**

```jsonc
// <profile>/package.json
{
  "dependencies": {
    "dsh-native-pack": "link:D:/path/to/dsh-native-pack"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-native-pack"]
    }
  }
}
```

## Loader 行与配置

本包通过 `cordis.patch.yml` 向 profile 插入八行，可在宿主「插件」页单独开关，或在 profile 的 `cordis.patch.yml` 中按行覆盖配置：

| 行 id | 模块 | 作用 |
| --- | --- | --- |
| `auto-compact` | `dsh-native-pack/auto-compact.js` | 轮末判定占用并在真正空闲时自动 `/compact`；`threshold`（默认 `0.35`）用于未单独设过阈值的预设 |
| `llm-rescue` | `dsh-native-pack/llm-rescue.js` | 0.3.0 配置写入剪掉手工 provider 后，把缺失 provider 的主对话/`/compact` 摘要请求改投到会话当前选中的新模型（或可用路由），避免 `NO_ADAPTER` 卡死 |
| `compact-backend` | `@deepseek-ai/dsh-compaction-basic` | 官方压缩后端；显式设 `auto: true`、`thresholdRatio: 0.8` 作为轮内安全兜底 |
| `compact-command` | `@deepseek-ai/dsh-command-compact` | 官方 `/compact` 命令 |
| `compact-control` | `dsh-native-pack` | 面板 Host 半边：五条 `/api/coding-next/compact/*` 路由（`state` / `threshold` / `run` / `queue` / `cancel`）与 `compactPanel.compactions` 投影 |
| `session-path-export` | `dsh-native-pack/export.js` | 注册 `POST /api/session.export-file` 导出路由与过期目录清理 |
| `session-preset-transfer` | `dsh-native-pack/transfer.js` | 注册 `GET` / `POST /api/session.convert-mode` 模式清单与续接路由 |
| `empty-message-guard` | `dsh-native-pack/guard.js` | `llm/stream` 请求边界空消息守卫（只替换请求副本，不改日志/表面）；支持 `enabled`、`placeholder`、`logRepairs` 配置 |

> **为什么 `compact-control` 必须用裸包名**：DSH 的 `dsh-client-modules` 只把 loader 行模块名**等于包名**的条目视为 `dsh.client`（即 `src/client.js`）注入来源，子路径条目一律忽略；同时一个包在激活的 loader 中只能有一行裸名，多行裸名会触发多来源冲突错误，因此其余内部模块全部使用子路径导出。这一条也是「子代理模型」**不需要新增行**的原因：它整段都活在浏览器侧，随 `compact-control` 同一份 `src/client.js` 一起加载。

## 边车文件

预设级压缩阈值保存在 `<profile>/dsh-native-pack.prefs.json`（与 `cordis.patch.yml` 同目录），改动立即生效、不重启插件：

```json
{
  "thresholds": {
    "standard": 0.24,
    "cordis": 0.31
  }
}
```

- 没有所属预设的会话使用 `"default"` 键；点击「回到默认」会删除该预设条目，退回 `auto-compact` 的 `threshold`（缺省为 `0.35`）。
- 若该文件尚不存在，会兼容读取合并前旧包的 `compact-panel.prefs.json`；写入始终落到新文件。
- 若文件解析失败或 JSON 形状不合法，保存前会先将其重命名为 `dsh-native-pack.prefs.json.corrupt-<时间戳>` 留档，避免新写入把其他预设的阈值静默覆盖丢失。

## 兼容性

- **DSH 版本**：`engines.dsh` 声明为 `^0.3.0-rc.1 || ^0.4.0-alpha.1`。0.3.0-rc.1 起宿主有多处破坏性变更，本包已按 `docs/upgrade-guide` 完成迁移（见下方「0.3.0 迁移点」）；0.3.0-rc.2 已复核，本版在 0.4.0-alpha.1 桌面加载运行、离线测试全部通过。0.4.0-alpha.1 的破坏性变更中本包只用到了 Cordis 事件选项对象写法（已全部为 `{ prepend: true }`）与仍保留兼容的 `.` 关联服务键；未使用 `agentCarrier` / `parentAgentOptionsForDelegation` 等被移除的导出。
- **宿主服务耦合**：只依赖宿主公开服务（`commands`、`agents`、`tokenMeter`、`sessionQuery`、`attachments`、`agentPresets`、`settings`、`llm`、`connection`、`webServer`、`sessionProjections` 等）。宿主侧唯一的官方包裸导入是导出为了从同一快照生成 Markdown 而惰性 `import('@deepseek-ai/dsh-session-log-export')` 的 `formatSessionMarkdown`（已在 `peerDependencies` 声明，由 `dsh-app-boot` 的链接插件解析层放行；加载失败时回退浏览器旧流程，不影响插件启动）。某个服务缺失时，对应能力明确停手并给出状态，不影响其余行。
- **浏览器槽位**：客户端脚本（`src/client.js`）只适配 Web / Desktop 对话页槽位。0.3.0 里 `ui-primitives` 等三个包变成 `immediately` 动态插件包，本包按官方写法从 `<包名>/client` 取导出；官方改版后，槽位不在就退回官方圆环；只是官方圆环的类名或结构变了，则可能并排出现两个圆环——两种情况都不会白屏。

### 0.3.0 迁移点

| 旧写法 | 0.3.0-rc.1 |
| --- | --- |
| `require('@deepseek-ai/dsh-client-ui-primitives')` | `require('@deepseek-ai/dsh-client-ui-primitives/client')`（包根在 Node 里只剩空 `apply`） |
| `remote.session.modelCatalog()` | `remote.models.catalog()`（模型目录改挂 `models` Remote 命名空间） |
| `conversation.session.header.actions.subagent.footer` | 该页脚槽位已随子代理菜单一起删除；改用会话面板分栏 `conversation.session.panel.section`（list，需要 `id` / `order` / `label`） |
| `connection.requestRejection(req)` | `connection.admit(req)`，返回 `{ peer }` 或 `{ rejection }` |
| `subagentModelSelection.current()` | `subagentModelSelection.allowedRoutes()`（关闭时 `undefined`）——子代理选型改为每次调用现读 Host 设置 |
| `configEditor.entries()[i].config.id` | `entry.options.id` / `entry.options.name`（返回的是 loader 的 `Entry`） |

## 已知限制

- **队列内存驻留**：排队压缩队列保存在 Host 进程内存里，应用重启会清空正在排队的 `/compact`。
- **bili 与溢出保护**：检测到 `bili` 接管压缩时自动停用 `/compact` 入口（提示使用 `compress` 工具）；当摘要请求预估超过模型窗口 90% 时，自动压缩与面板手动压缩均会拒绝执行。
- **导出清理边界**：自动清理（默认保留 3 天，`retentionDays <= 0` 关闭）只删除带有 `.session-path-export.json` 标记的目录，合并前旧包导出的无标记目录与用户自有文件不会被碰；非本插件创建的同名目录会让开，改写进带随机后缀的兄弟目录。同一会话内同名同尺寸图片按事件流出现顺序依次映射。导出时 transcript 与图片引用来自 Host 同一次 `readSession`，浏览器传来的旧 Markdown 会被忽略；读不到官方 formatter 时才回退旧流程。参考队列用完时，多余的标签保持纯文本，不会借用上一张图的文件。
- **图片标签改写范围**：只有「整行就是一个图片标签」（含引用块前缀）时，`transcript.md` 里才会把它改写成指向 `media/` 的相对链接；正文里内嵌的标签、代码块里的标签保持原样。链接 alt 文本会重新转义图片名里的 `]` 与 `\`。某张图读不出来时那一处保留纯文本标签，不会把后一张的链接顶上去。
- **续接边界**：新会话的子代理模型路由授权以当前全局设置为准重写（设置关闭时收敛为会话默认路由）；创建中途失败留下的半成品会话会被归档，避免在列表残留不可用条目。新会话的标题与「是否同模式重载」只从已继承前缀读取：最后一个完成轮之后、开轮期间才写入的标题或模式选择不进 seed，也不会命名或误判新会话；模型切换提示按官方 0.3.0 的位置插在上下文快照之前，并和官方 `createUserMessage` 一样深冻结。
- **子代理模型只看最近一次**：子代理在会话中途换过模型时，列表显示的是最后一次实际使用的路由，不是它用过的全部；外部执行（`external`）的子代理没有本地事件流，只标出它是外部执行。
- **导出可配置项**：`session-path-export` 支持行配置 `outDir`（默认 `~/.dsh/exports`）与 `retentionDays`（默认 `3`）；`auto-compact` 诊断日志写于 `<profile>/auto-compact.log`（超过 512 KiB 清空重记）。

## 开发与测试

```sh
node --test "test/*.test.mjs"
```

当前测试全数通过（`node --test "test/*.test.mjs"`，另含四个把 `src/client.js` 真正执行一遍的替身冒烟脚本），覆盖：导出目录清理/并发锁/路径防越界/图片标签重写与 alt 转义/单快照同源与旧契约回退、偏好边车文件读写与损坏留档、压缩阈值上下限（1%–99%）与五条路由及边界条件、轮末自动压缩按预设分阈、跨模式续接边界切分/种子补齐/策略改写/标题截断/半成品归档/标题与模式读取的 seed 边界/模型切换提示位置与深冻结、空消息守卫请求边界替换与幂等性（空 payload 只改请求副本、不写日志/表面，官方 `retry` 形状保持可继续重试）、子代理模型清单的行序/缩进/去重计数/补读/目录失效换代，以及 0.3.0 迁移点（`auth: 'required'` + owner Peer 准入、`allowedRoutes()` 现读设置、会话面板分栏注册）。更多实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可

[MIT](LICENSE) © monta-6969
