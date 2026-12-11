/**
 * Pure Chat：零工具、零必需运行时上下文的 Agent 预设插件行（v0.2.0 通用三层防御）。
 *
 * 这个插件在挂载它的**预设作用域**里做四件事：
 *   1. `ctx.tools.setExecutor(zeroToolsExecutor)` —— 核心通用屏蔽层。
 *      `ToolsService` 是全宿主唯一通过 `systemPrompt.tools()` 投影工具 schema 的
 *      提供方，它用 `selectExecutor(scope).describe(...)` 取 schema。预设作用域
 *      注册的零工具执行器 `describe()` 恒返回 `{ schemas: [] }`，因此全局层、
 *      祖先层以及 **agent own 层**（`agent/created` 里 `agent.ctx.tools.register`
 *      注册的工具，如哨兵，豁免于 `restrict`）的工具 schema 一律被剥离，
 *      无需给任何第三方插件打补丁。
 *      `describe()` 刻意**省略 `knownNames`**：宿主会回填
 *      `view(scope).knownNames`（含被 restrict 隐藏的名字），这样 profile 里
 *      配置了自定义 `toolOrder` 也不会因“未注册工具”而抛错。
 *      `execute()` 只处理模型幻觉出的 `tool-call`：优先把批次委托给部署级
 *      root 执行器，并传入空 toolSet，让原生执行器在 `tools/pre-execute` 与
 *      审批弹窗之前就判为 UNKNOWN_TOOL，同时沿用宿主 BatchSettlement 写入
 *      会话事件；root 执行器不可用时兜底返回 canonical 错误批次。
 *   2. `ctx.tools.restrict({ allow: [] })` —— 纵深防御：提前把全局/继承工具从
 *      `view()` 摘除（挂载前后动态注册的都一样）。
 *   3. `ctx.tools.guard(() => REASON)` —— 纵深防御：单调拒绝一切工具执行。
 *   4. 在预设作用域注册同名 `working-directory:current` 上下文条目，把宿主那条
 *      `required: true` 的条目遮蔽成 `required: false` + 空文本；
 *      `includeRuntimeContext: false` 只会过滤 required !== true 的条目，
 *      所以必须靠遮蔽才能连这条一起压掉。
 *
 * 约束：纯 ESM、零外部依赖、零文件系统访问、零文件写入副作用；四个 effect 全部
 * fail-open —— 宿主 API 缺失或抛错只 `console.warn` 并返回空清理函数，
 * 绝不把预设打成 broken，也绝不向调用方抛错。
 */

/** 插件行名。 */
export const name = 'pure-chat-zero-tools'

/** 依赖的宿主服务；两者都必须在预设/agent 作用域可用。 */
export const inject = ['tools', 'systemPrompt']

/** 0.2.2 中唯一标了 required: true 的 runtime context。 */
const REQUIRED_CONTEXT_NAME = 'working-directory:current'

/** 宿主不再提供 WORKING_DIRECTORY 顺序常量时的回落值（与 rc.5 的 100 一致）。 */
const FALLBACK_WORKING_DIRECTORY_ORDER = 100

/** 模型幻觉出工具调用时回给它的拒绝原因（guard 与兜底错误结果共用）。 */
const TOOLS_DISABLED_REASON = 'Tools are disabled in Pure Chat mode.'

/**
 * 委托给原生执行器时使用的空 toolSet：任何名字都解析不到定义，原生执行器
 * 因此把整批判为未知工具，且不会触碰真实注册表。
 */
const EMPTY_TOOL_SET = Object.freeze({
  dispose() {},
  view: () => new Map(),
})

/** 日志前缀，便于在宿主日志里定位本插件。 */
const LOG_PREFIX = '[dsh-pure-chat-mode]'

/**
 * 把一条宿主异常压成日志文本。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} 可读消息。
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 输出一条 fail-open 告警（永不抛错）。
 * @param {string} what - 宿主调用失败的说明。
 * @param {unknown} error - 捕获到的异常。
 * @returns {void}
 */
function warn(what, error) {
  try {
    console.warn(`${LOG_PREFIX} ${what}:`, messageOf(error))
  } catch {
    // 连 console 都不可用时静默：fail-open 的最后一层。
  }
}

/**
 * 空清理函数：失败分支统一返回它，让 effect 的 dispose 协议保持成立。
 * @returns {() => void} 什么也不做的清理函数。
 */
function noop() {}

/**
 * 取 working-directory 上下文的排序值。
 * @param {object} ctx - 预设作用域上下文。
 * @returns {number} 有限数值；宿主缺失该常量时回落到 100。
 */
function workingDirectoryOrder(ctx) {
  try {
    const order = ctx.systemPrompt?.getContextOrder?.('WORKING_DIRECTORY')
    return Number.isFinite(order) ? order : FALLBACK_WORKING_DIRECTORY_ORDER
  } catch {
    return FALLBACK_WORKING_DIRECTORY_ORDER
  }
}

/**
 * 构造“工具全部被拒绝”的 canonical 结果批次。
 * 结构对齐 `BatchSettlement.result()`：`{ results, additionalContexts, concluded }`。
 * @param {object} input - 执行器输入，`calls` 为模型的原始 tool-call 列表。
 * @returns {{ results: object[], additionalContexts: never[], concluded: boolean }} 结果批次。
 */
function disabledBatch(input) {
  const calls = input?.calls ?? []
  return {
    results: calls.map((block) => ({
      callId: block?.id,
      result: {
        content: [{ type: 'text', text: `Error: ${TOOLS_DISABLED_REASON}` }],
        isError: true,
        error: { message: TOOLS_DISABLED_REASON },
      },
    })),
    additionalContexts: [],
    concluded: false,
  }
}

/**
 * 构造预设作用域的零工具执行器。
 * @param {object} ctx - 预设作用域上下文（用于取部署级 root 执行器）。
 * @returns {{ describe: (tools?: unknown) => { schemas: never[] }, execute: (input: object) => Promise<object> }} 执行器。
 */
function createZeroToolsExecutor(ctx) {
  /** @type {object} 自引用，用于避免 `selectExecutor()` 指回自己时无限递归。 */
  const executor = {
    /**
     * 投影工具 schema。
     * 刻意省略 `knownNames`：由 `ToolsService` 自动回填 `view(scope).knownNames`，
     * 兼容自定义 `toolOrder`（否则未列出的工具名会被判为“未注册”）。
     * @param {unknown} _tools - 宿主传入的定义列表；本执行器一律不暴露。
     * @returns {{ schemas: never[] }} 空 schema 列表。
     */
    describe(_tools) {
      return { schemas: [] }
    },
    /**
     * 拦截模型幻觉出的工具调用。
     * @param {object} input - 原始调用批次（calls / agent / signal / toolSet / log 等）。
     * @returns {Promise<object>} 原生执行器的结算批次，或兜底错误批次。
     */
    async execute(input) {
      if (typeof ctx.tools?.selectExecutor === 'function') {
        try {
          const rootExecutor = ctx.tools.selectExecutor()
          if (rootExecutor !== undefined && rootExecutor !== null && rootExecutor !== executor) {
            return await rootExecutor.execute({ ...input, toolSet: EMPTY_TOOL_SET })
          }
        } catch (error) {
          warn('could not delegate the tool batch to the root executor; failing the calls instead', error)
        }
      }
      return disabledBatch(input)
    },
  }
  return executor
}

/**
 * 注册 Pure Chat 的四个预设效果。
 * 每个 effect 都是 fail-open：宿主 API 缺失或抛错都在 effect 内部消化。
 * @param {object} ctx - 预设作用域上下文。
 * @returns {void}
 */
export function apply(ctx) {
  // Effect 1：通用零工具执行器（核心层）。
  ctx.effect(() => {
    if (typeof ctx.tools?.setExecutor !== 'function') {
      warn('ctx.tools.setExecutor is unavailable; the zero-tool executor was not installed', 'missing API')
      return noop
    }
    try {
      return ctx.tools.setExecutor(createZeroToolsExecutor(ctx))
    } catch (error) {
      warn('could not install the zero-tool executor; leaving the executor selection untouched', error)
      return noop
    }
  }, 'pure-chat-preset.zero-tools-executor')

  // Effect 2：限制全部继承工具（纵深防御）。
  ctx.effect(() => {
    if (typeof ctx.tools?.restrict !== 'function') {
      warn('ctx.tools.restrict is unavailable; inherited tools stay visible to the executor guard', 'missing API')
      return noop
    }
    try {
      return ctx.tools.restrict({ allow: [] })
    } catch (error) {
      warn('could not restrict inherited tools; leaving the tool set untouched', error)
      return noop
    }
  }, 'pure-chat-preset.restrict-all-inherited-tools')

  // Effect 3：单调拒绝一切工具执行（纵深防御）。
  ctx.effect(() => {
    if (typeof ctx.tools?.guard !== 'function') {
      warn('ctx.tools.guard is unavailable; only schema projection and restrictions deny tools', 'missing API')
      return noop
    }
    try {
      return ctx.tools.guard(() => TOOLS_DISABLED_REASON)
    } catch (error) {
      warn('could not install the tool guard; leaving execution unrestricted at the guard layer', error)
      return noop
    }
  }, 'pure-chat-preset.guard-all-tools')

  // Effect 4：遮蔽唯一 required 的运行时上下文。
  ctx.effect(() => {
    if (typeof ctx.systemPrompt?.context !== 'function') {
      warn('ctx.systemPrompt.context is unavailable; the working-directory context stays required', 'missing API')
      return noop
    }
    try {
      return ctx.systemPrompt.context({
        name: REQUIRED_CONTEXT_NAME,
        order: workingDirectoryOrder(ctx),
        required: false,
        interpolate: false,
        text: '',
      })
    } catch (error) {
      warn('could not shadow working-directory context', error)
      return noop
    }
  }, 'pure-chat-preset.shadow-required-context')
}
