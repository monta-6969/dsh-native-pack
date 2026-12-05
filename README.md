# 原生 DSH 插件能力优化包（dsh-native-pack）

[![test](https://github.com/monta-6969/dsh-native-pack/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/monta-6969/dsh-native-pack/actions/workflows/test.yml)
[![dsh](https://img.shields.io/badge/dsh-0.2.2--rc.3%20%E2%80%A6%200.2.2--rc.5-blue)](#兼容性)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

DeepSeek Harness 的四个日常体验优化合成一个 bundle：**会话导出**、**上下文压缩面板与轮末自动压缩**、**跨模式续接**、**空消息守卫**。

四项能力各自占一行 loader 行，在「插件」页能分别看到状态；面板、菜单、提示的行为与它们各自独立时一致。这个包不包含 FreeCAD 草稿等其它功能插件。

## 四项能力

| 能力 | 你会看到什么 |
| --- | --- |
| **会话导出** | 会话头部「…」和左侧会话行「…」里多一行「导出为目录并复制路径」。点一下，会话正文 + 图片落进 `~/.dsh/exports/<sessionId>/`，目录绝对路径进剪贴板。 |
| **压缩面板** | 输入框下方「上下文已用」圆环：点开有自动压缩阈值滑条、「立即压缩」、累计压缩次数与上下文构成。阈值按对话预设分开存；轮末到阈值会在真正空闲时自动压缩（goal 继续时抢在下一轮之前）。发送按钮右下方还有「插话 / 排队」开关，排队模式下 `/compact` 不吃 busy，而是等这一轮结束、真正空闲再执行。 |
| **跨模式续接** | 会话「…」菜单里多一行「转换对话模式」，子菜单列出全部模式。选一个，Harness 新建一个运行该模式的会话、把当前对话到最近完成轮次为止的事件原样继承过去，然后自动打开。点当前模式就是「用最新配置重载」。 |
| **空消息守卫** | 断网/超时导致一轮失败后，重试会发送一条 content 为空的用户消息。守卫在请求发出前把它替换成占位文本，所以重试本身就能成功；同时把会话表面上的空消息阴影掉，之后的请求不再带着它。 |

## 安装

DSH Desktop 与 `dsh` CLI 都能用，装完重启宿主（或在插件页启用）。

**从 GitHub 装**

```sh
dsh plugin --profile <profile> add github:monta-6969/dsh-native-pack
```

或从 [Releases](https://github.com/monta-6969/dsh-native-pack/releases/latest) 下载预构建 tarball：

```sh
dsh plugin --profile <profile> add https://github.com/monta-6969/dsh-native-pack/releases/latest/download/dsh-native-pack.tgz
```

**本地目录**（改代码时）

```jsonc
// <profile>/package.json
{
  "dependencies": { "dsh-native-pack": "link:D:/path/to/dsh-native-pack" },
  "dsh": { "profile": { "bundles": [ /* … */ "dsh-native-pack" ] } }
}
```

包自带 `cordis.patch.yml`，插入七行；其中 `compact-control` **必须**用裸包名——`dsh-client-modules` 只把行名等于包名的条目当成浏览器半边的来源，而且一个包只能有一行裸名。

## 行与配置

| 行 id | 模块 | 作用 |
| --- | --- | --- |
| `auto-compact` | `dsh-native-pack/auto-compact.js` | 轮末判定占用、空闲时自动 `/compact`；`threshold` 是**没单独设过的预设**用的默认值（默认 0.35） |
| `compact-backend` | `@deepseek-ai/dsh-compaction-basic` | 官方压缩后端；显式 `auto: true`、`thresholdRatio: 0.8`，轮内安全兜底 |
| `compact-command` | `@deepseek-ai/dsh-command-compact` | 官方 `/compact` |
| `compact-control` | `dsh-native-pack` | 面板 Host 半边：五条 `/api/coding-next/compact/*` 路由 + `compactPanel.compactions` 投影 |
| `session-path-export` | `dsh-native-pack/export.js` | 导出路由 |
| `session-preset-transfer` | `dsh-native-pack/transfer.js` | 模式清单与续接路由 |
| `empty-message-guard` | `dsh-native-pack/guard.js` | `agent/pre-step` 修复；`enabled` / `placeholder` / `logRepairs` |

任一行都能在宿主「插件」页单独开关；`threshold`、`enabled` 等配置也可以按行写进 profile 的 `cordis.patch.yml` 覆盖。

## 边车文件

`<profile>/dsh-native-pack.prefs.json`（与 `cordis.patch.yml` 同级）：

```json
{ "thresholds": { "standard": 0.24, "cordis": 0.31 } }
```

拖滑条写的是**当前会话所属预设**的值，落在 profile 目录里，改完立即生效、不重启插件。文件解析不了**或形状不对**时，保存前先改名成 `*.corrupt-<时间戳>` 留档，不会把别的预设的值静默吞掉。

## 发送方式与排队压缩

「插话 / 排队」不是本包另造的一套投递逻辑：它绑的就是 DSH 自己的 `ui-conversation` 设置字段 `busyEnter`（设置 → 通用 → Enter 行为）。插件只负责把这个开关摆到发送按钮右下方，并让 Enter、发送按钮、设置页三处永远一致：

- **开关**：`conversation.input.right` 槽位里的一个 portal，位置按官方发送按钮的实时几何量出来（`fixed` 定位，不挤动官方布局）。
- **悬停选择器**：指针在发送按钮上停 180 ms，右侧先亮一条细蓝条，再一分为二张成人字形（上面插话、下面排队）。安全区按量出来的真实矩形算（按钮、扇形与两档按钮的并集外扩 12 px），所以指针顺着下沿往「排队」那档滑不会被半路收走；真移开 50 ms 就收起。
- **默认插话**：用户没在这个字段上表过态、而当前是排队时，首次加载补写一次 `steer`；写过之后不再自动干涉。
- **排队时的 `/compact`**：用 `ctx.commandUi.decorate` 接管官方命令的「不带参数回车」和「命令菜单里选它」两条路径，转成 `POST /api/coding-next/compact/queue`。Host 记一条排队项，在 `agent/status` 变为 `idle` 的那一拍用 `prepend` 执行（抢在 goal 下一轮之前）；会话本来就空闲时直接开跑，不多等一轮。
- **排队提示条**：排队期间输入框上方出现「压缩命令已排队：这一轮结束后自动执行」，带「取消排队」（`conversation.input.dock`，每 4 秒对一次状态，取消或执行最晚 4 秒反映到界面）。
- **只有 `/compact` 会排队**：其余命令没有「延迟执行」语义；用户消息的插话 / 排队完全由官方设置决定。
- **存活范围**：队列在 Host 进程内存里（模块级 Map），跨插件重载不丢，应用重启会丢；到点被别的驱动抢走空闲时放回队列，最多三次，其它失败只记一条 warn。

## 兼容性

- DSH `0.2.2-rc.3` … `0.2.2-rc.5`（见 `engines.dsh`）。
- 只依赖宿主服务（`compaction`、`commands`、`sessionQuery`、`attachments`、`agentPresets`、`tokenMeter` 等），没有对官方包的裸 `import`；缺失的服务会让对应能力明确停手，不影响其余能力。
- 浏览器半边只适配 Web / Desktop 对话页槽位；官方换实现时面板会退回官方圆环，不会白屏。

## 工程说明

- **导出**：同一会话的并发导出用根目录串行锁排队；清理与导出在同一把锁里。清理只删带本插件标记 `.session-path-export.json` 的目录，导出根里其它东西一概不碰；同名但非本插件的目录会被让开。`sessionId` 为 `.`/`..` 时拒绝写出导出根。图片标签只在「整行就是一个标签」时改写（含引用块前缀），代码块与正文引用保持原样；标签队列按事件流里真正会被渲染的图片收集。
- **压缩**：阈值保存失败时滑条回到宿主真值并重新拉取；「立即压缩」先预检再删排队项；空闲分支先确认 `/compact` 真在命令目录里再回「已开始压缩」；健康检查与扫尾定时器随插件卸载清理；面板首次轮询遇到抖动不会永久消失。
- **续接**：子代理路由授权以**当前设置**为准重写进种子的策略事件（设置关闭时写成会话自身默认路由），不会把用户已关掉的更宽授权带进新会话；创建失败留下的半成品会话会被归档；种子的 seq 保持连续。
- **空消息守卫**：`agent/pre-step` 返回最终消息列表时把空用户消息换成占位文本（当轮就修），表面修复保留作为重启/旧会话的兜底，两项幂等，原始日志一个字节都不改。

## 开发与测试

```sh
node --test "test/*.test.mjs"
```

`test/` 覆盖：导出清理/并发/越界/标签重写、压缩边车文件与路由、自动压缩阈值、续接边界与路由（含策略改写与半成品归档）、空消息守卫的两条修复路径、合并后浏览器 bundle 的槽位注册。截图/实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## License

MIT © monta-6969
