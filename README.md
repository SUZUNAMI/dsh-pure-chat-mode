# dsh-pure-chat-mode

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用的 **Pure Chat** Agent 预设：**零系统提示词 + 零工具 + 零运行时上下文**，只保留上下文压缩。

新建会话时选 **Pure Chat**，模型每次请求里就只有你的输入和它自己的输出——没有部署人格、没有 AGENTS.md、没有技能目录、没有时间与工具提醒，**也没有任何工具定义**（全局工具、插件工具、`agent/created` 里按 agent 注册的 own 层工具全部包括在内）。

## 效果

| 项目 | 标准预设 | Pure Chat |
| --- | --- | --- |
| 系统消息 `system/message.content` | 人设 + harness 身份句 + 各工具指导段 | **`[]`**（渲染结果是空字符串） |
| AGENTS.md / 技能目录 | 载入 | 不载入 |
| runtime context（工作目录 / 沙箱 / 审批 / 源码 / Web URL） | 有 | **无**（连 `required: true` 的 `working-directory:current` 一起压掉） |
| 工具定义 `request/header.tools` | profile 里注册的几十个 | **空数组** |
| 上下文压缩 / `/compact` | 有 | **有**（保留） |
| 会话标题生成 | 有 | 有（独立请求，不进入对话消息序列） |

## 原理：三层通用零工具

一个插件行，四个 fail-open 的 `ctx.effect`，挂在预设作用域：

| 层 | 机制 | 作用 |
| --- | --- | --- |
| 核心 | `ctx.tools.setExecutor(zeroToolsExecutor)` | 宿主唯一的工具 schema 提供方 `ToolsService` 按**作用域**选择执行器；预设层的零工具执行器 `describe()` 恒返回 `{ schemas: [] }`，于是全局层、祖先层、agent own 层的一切工具 schema 都被剥离 |
| 纵深 | `ctx.tools.restrict({ allow: [] })` | 提前把全局/继承工具从 `view()` 摘除（挂载前与挂载后动态注册的都一样） |
| 纵深 | `ctx.tools.guard(() => 拒绝原因)` | 单调拒绝任何工具执行 |
| 上下文 | 同作用域遮蔽 `working-directory:current` | 宿主唯一 `required: true` 的运行时上下文被改成 `required: false` + 空文本，`suppressRuntimeContext` 才滤得掉 |

`describe()` **刻意省略 `knownNames`**：宿主会回填 `view(scope).knownNames`（含被 restrict 隐藏的名字），所以即使 profile 配了自定义 `toolOrder` 也不会报“未注册工具”。

模型若仍幻觉出工具调用，执行器会把整批委托给部署级 root 执行器并传入空 toolSet，由原生执行器在 `tools/pre-execute` 与审批弹窗**之前**判为未知工具，同时沿用宿主结算流程把 `tool/call` / `tool/result` 写进会话——不会出现“界面卡在待审批”或事件序列断裂。

## 为什么不需要给 `dsh-sentinel` 打补丁

`tools.restrict()` 只能过滤**继承**的全局/祖先工具；`dsh-sentinel` 这类插件在 `agent/created` 里用 `agent.ctx.tools.register(...)` 注册的工具属于 **agent own 层，豁免于 restrict**——纯靠白名单/黑名单挡不住，这也是 v0.1.0 时代必须给哨兵打门禁补丁的原因。

v0.2.0 换了入口：工具 schema 只由 `ToolsService` 一个地方投影，而它按作用域选执行器。于是**在预设作用域装零工具执行器**即可通用拦截——不需要改哨兵、不需要给任何第三方插件打补丁、也不需要预知未来会出现哪些 own 层工具。

## 与 `dsh-extreme-chat-mode` 的区别

| 维度 | `dsh-extreme-chat-mode` | `dsh-pure-chat-mode` |
| --- | --- | --- |
| 工具 | 保留 `web_search` / `web_fetch` | **一个都不留** |
| own 层工具（哨兵等） | 挡不住，需要移除插件或给它打本地补丁 | **通用挡掉**（零工具执行器） |
| 屏蔽手段 | `restrict` 白名单/deny 名单 | `setExecutor`（核心）+ `restrict` + `guard` |
| 磁盘副作用 | 每次挂载写 `report.json` | **零写入** |
| 依赖 | 有前置条件（需在 profile 里重新启用 `tool-web`） | 无前置条件、零 `dependencies` |
| 提示词 / 运行时上下文 | 同样的 `persona` 策略 | 相同 |

## 安装

需要 DeepSeek Harness 0.2.1 或更高（实测基线 0.2.2-rc.5），Node.js 22.19+ / 24+。

从 GitHub 安装：

```text
plugin_manager install_bundle target github:SUZUNAMI/dsh-pure-chat-mode
```

或把仓库克隆到本地后用 `link:` 形式安装。装完**完全退出并重启 DSH**（预设组合在启动时读取），新建会话时在预设选择里选 **Pure Chat**。

## 兼容性与边界

- 只用公开 API：`tools.setExecutor` / `tools.restrict` / `tools.guard`、`systemPrompt.context` / `getContextOrder`；不 import 任何模块、不读不写文件、不发网络请求。
- 四个 effect 全部 **fail-open**：宿主 API 缺失或抛错只打印 `console.warn` 并返回空清理函数，预设不会被标成 broken，也绝不向调用方抛错。
- 一个作用域只允许一个工具执行器；若其它插件在**同一预设作用域**里也装执行器，本插件会告警并让位（不接管、不崩）。
- 只对**新建会话**生效，已开始的会话保持原预设；会话标题生成保持宿主默认。
- 不修改 DSH 安装目录、`profiles/desktop/*` 或任何第三方插件文件。
- 保留上下文压缩：快满时把旧对话压成摘要，也可手动 `/compact`。想彻底不注入任何内容，把 `cordis.patch.yml` 里的压缩组整段删掉——代价是超出窗口后请求直接失败。

## 验证

仓库对应的验收脚本 `test/verify-pure-chat.mjs` 覆盖三层：包与 YAML 静态校验 + 模拟上下文、DSH `0.2.2-rc.5` 真实引擎集成（真实原生执行器、真正挂 own 层工具、`assemble()` 的 `tools` 为空、`execute()` 被拦截、同级会话隔离）、哨兵门禁补丁沙箱验证。

## 许可

MIT，2026 SUZUNAMI。见 `LICENSE`。
