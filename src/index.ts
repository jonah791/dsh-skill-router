/**
 * dsh-skill-router · 布线层（工具注册 / pre-step 监听 / 侧车留证）
 *
 * 职责边界（§5.34）：本文件只做「接线」，所有决策（域归属、摘要、截断、发布计划）都在
 * `./domains.ts` 的纯函数里，可离线单测。
 *
 * ## 机制（交棒，官方包零改动）
 *
 * 官方 `@deepseek-ai/dsh-tool-skill` 在 `agent/pre-step` 里有一句判据：
 * `ctx.tools.get('skill', agent) === 它自己注册的那个定义`；不成立即**不发布目录**
 * （`packages/skill/tool-skill/src/index.ts:222`，README 明写「hidden or shadowed ⇒ catalog omitted」）。
 * 本插件注册**同名 `skill` 工具**并落在 agent 作用域 ⇒ 官方（全局 base 作用域）那份被遮蔽 ⇒
 * 官方那 54 KB 全量目录自动静默，由本插件的紧凑域索引取代。
 *
 * ⚠ **未验证**：本机尚无「preset 作用域同名注册是否真能触发官方自抑制」的实机证据
 * （见 README「未验证项」）。本文件的可见性判据（`=== skillTool`）与官方逐字同构，
 * 但两条 listener 的相对顺序（官方按注册顺序 outermost-first）需挂载后实测。
 *
 * ## §5.24
 *
 * 插件与宿主**同进程**，逃逸异常直接杀死 web ⇒ 所有回调包 {@link guarded}，
 * 落 `<DSH_HOME>/skill-router-error.jsonl` 一行后原样放行。
 *
 * @module dsh-skill-router
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// 副作用 type import：`workingDirectory` 的 service 声明来源（缺它 tsc 报 TS2339）。
import type {} from '@deepseek-ai/dsh-working-directory'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { isModelInvocable, isSkillName, type SkillSummary } from '@deepseek-ai/dsh-skill'
import {
  BUILTIN_GATE_RULES,
  collectActivity,
  matchGateRules,
  renderGateLine,
  type GateRule,
  type ToolCallRecord,
} from './gate.ts'
import { renderResourceLines, scanSkillResources, type SkillResourceEntry } from './resources.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  EMPTY_INDEX_DIGEST,
  OTHER_DOMAIN_LABEL,
  SKILL_INDEX_KIND,
  digestDomainEntries,
  formatErrorLine,
  indexSkills,
  normalizeDomains,
  planIndexStep,
  readIndexSource,
  renderDomainListing,
  renderIndexMessage,
  renderIndexTombstone,
  resolveErrorLogPath,
  unknownDomainMessage,
  type DomainEntry,
  type SkillDomain,
  type SkillIndex,
} from './domains.ts'

export const name = 'skill-router'

/**
 * ⚠ 有意与官方 `tool-skill` 的 `['agents','tools','skills','workingDirectory']` 差一项：
 * 本插件不使用 `agents` 服务，多声明一项等于多一道激活门（cordis 严格代理下 `ctx.<svc>` 访问
 * 必须先声明 inject，但**没用到就不要声明**）。
 */
export const inject = ['tools', 'skills', 'workingDirectory'] as const

/** 被遮蔽的官方工具名（同名才能触发官方自抑制，勿改）。 */
export const SKILL_TOOL_NAME = 'skill'

/** 本插件新增的域展开工具名。 */
export const SKILL_INDEX_TOOL_NAME = 'skill_index'

/**
 * 本插件索引消息的持久 source（模型可见 ⟺ 已记录）：渲染文本是给模型看的框架，
 * **身份与内容摘要住在这里**——下游消费者不必（也不许）重新解析 `<available_skills_index>` 块。
 */
export interface SkillIndexSource {
  /** 本插件自有的 kind（**不复用**官方的 `skill-catalog`）。 */
  readonly kind: 'skill-domain-index'
  /** 目录形态（与官方同款：这是一份「条目清单」而非指令）。 */
  readonly form: 'catalog'
  /** 标记「本条取代此前索引」而非本会话首次发布。 */
  readonly update?: true
  /** 本条发布的全部域条目。 */
  readonly entries: readonly DomainEntry[]
  /** 全部条目的摘要（发布判定身份锚点，读侧由 entries 复算校验）。 */
  readonly digest: string
}

/** 技能闸注入行的 source kind（模型可见 ⟺ 已记录）。 */
export const SKILL_GATE_KIND = 'skill-gate-hint'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'skill-domain-index': SkillIndexSource
    'skill-gate-hint': { kind: 'skill-gate-hint' }
  }
}

/** 一个域的配置项（= 纯层的 {@link SkillDomain}）。 */
export interface ConfigDomain {
  /** 域 id（小写 kebab-case；`other` 为保留值）。 */
  id: string
  /** 中文短标签。 */
  label: string
  /** 匹配规则。 */
  match: {
    /** 技能名前缀。 */
    prefixes?: string[]
    /** 显式技能名。 */
    names?: string[]
    /** `whenToUse` 兜底关键词（弱线索，非主真源）。 */
    keywords?: string[]
  }
}

/** 一条技能闸规则的配置形态（= 纯层的 {@link GateRule}）。 */
export interface ConfigGateRule {
  /** 规则 id（会话内去重键的一半）。 */
  id: string
  /** 该在手的技能名。 */
  skill: string
  /** 信号描述（注入行里用）。 */
  label: string
  /** 工具名匹配，支持尾随 `*`。 */
  tools?: string[]
  /** 文件路径包含匹配。 */
  paths?: string[]
  /** 该技能对应的工具域 id（`toolface` 域键）；空串 ⇒ 不提示域。 */
  domain?: string
}

/** 技能闸配置。 */
export interface ConfigGate {
  /** 总开关；`false` ⇒ 完全不注入（工具与索引不受影响）。 */
  enabled: boolean
  /** 回看多少条会话事件来收集客观信号。 */
  maxEvents: number
  /** 规则覆盖（缺省 / 空数组 ⇒ 用内置表）。 */
  rules: ConfigGateRule[]
}

/** 插件配置。 */
export interface Config {
  /** 总开关；`false` 时不注册任何工具、不注入索引。 */
  enabled: boolean
  /** 域表覆盖（缺省 / 空数组 ⇒ 用内置表）。 */
  domains?: ConfigDomain[]
  /** `skill_index` 返回里每行摘要的截断上限（缺省 300）。 */
  skillLineMaxLength: number
  /** 侧车错误文件：绝对路径原样使用；相对路径落在 `DSH_HOME` 下。 */
  errorLogPath: string
  /** 技能闸：命中客观信号且技能未加载时注入一行。 */
  gate?: ConfigGate
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  domains: z.array(z.object({
    id: z.string().required(),
    label: z.string().required(),
    match: z.object({
      prefixes: z.array(z.string()).default([]),
      names: z.array(z.string()).default([]),
      keywords: z.array(z.string()).default([]),
    }),
  })).default([]),
  skillLineMaxLength: z.number().default(300),
  errorLogPath: z.string().default('skill-router-error.jsonl'),
  gate: z.object({
    enabled: z.boolean().default(true),
    maxEvents: z.number().default(800),
    rules: z.array(z.object({
      id: z.string().required(),
      skill: z.string().required(),
      label: z.string().required(),
      tools: z.array(z.string()).default([]),
      paths: z.array(z.string()).default([]),
      domain: z.string().default(''),
    })).default([]),
  }).default({ enabled: true, maxEvents: 800, rules: [] }),
})

/** 会话视图（宽松结构断言：只需要 seq / 按 seq 取事件 / 表层节点）。 */
interface SessionView {
  readonly seq: number
  eventAt(seq: number): { readonly type?: string; readonly data?: unknown } | undefined
  readonly surface: { readonly nodes: readonly number[] }
}

/** 会话历史里的索引痕迹。 */
interface IndexHistory {
  /** 最近一条**仍在表层可见**的索引摘要。 */
  readonly visibleDigest?: string | undefined
  /** 本会话是否发布过本插件的索引（含空索引墓碑）。 */
  readonly published: boolean
}

export { OTHER_DOMAIN_ID, OTHER_DOMAIN_LABEL, SKILL_INDEX_KIND } from './domains.ts'
export {
  BUILTIN_DOMAINS,
  digestDomainEntries,
  domainOf,
  indexSkills,
  planIndexStep,
  renderDomainListing,
  renderIndexMessage,
  renderIndexTombstone,
  truncate,
  unknownDomainMessage,
} from './domains.ts'
export type { DomainBucket, DomainEntry, IndexedSkill, IndexStepAction, SkillDomain, SkillIndex } from './domains.ts'

/** 把任意异常写进侧车（**吞错返回 bool，绝不反噬主流程** §5.22 规则 3）。 */
export function appendErrorLine(path: string, line: string): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, line, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 挂载 skill-router。
 * @param ctx - cordis 上下文（已声明 `tools` / `skills` / `workingDirectory` 注入）。
 * @param config - 插件配置（缺省字段见 {@link Config}）。
 */
export function apply(ctx: Context, config: Config = { enabled: true, skillLineMaxLength: 300, errorLogPath: 'skill-router-error.jsonl' }): void {
  if (config.enabled === false) return
  const log = ctx.logger('dsh-skill-router')
  const domains: readonly SkillDomain[] = normalizeDomains(config.domains)
  const lineMaxLength = config.skillLineMaxLength
  const errorLogPath = resolveErrorLogPath(config.errorLogPath, process.env, homedir())

  /** 侧车留证（§5.24：兜底必须留证，写不进去也不能反噬）。 */
  const recordError = (where: string, error: unknown): void => {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    const ok = appendErrorLine(errorLogPath, formatErrorLine({ at: new Date().toISOString(), tool: where, message }))
    if (!ok) log.warn(`skill-router: error sidecar unwritable at ${errorLogPath}: ${message}`)
  }

  /** 逃逸异常的最后一道网（§5.24）：吞掉、留证、原样放行本步。 */
  const guarded = async <T>(where: string, task: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await task()
    } catch (error) {
      recordError(where, error)
      return fallback
    }
  }

  /** 取当前 agent 视角的**模型可见**技能（不完整 ⇒ `undefined`，由调用方决定响亮或留旧）。 */
  const snapshotSkills = async (agent: Agent, signal: AbortSignal): Promise<readonly SkillSummary[] | undefined> => {
    const cwd = await ctx.workingDirectory.ensure(agent, signal)
    const snapshot = await ctx.skills.snapshot({ cwd, signal, scope: agent })
    return snapshot.complete ? snapshot.skills.filter(isModelInvocable) : undefined
  }

  /** 构造一条索引消息（`index === undefined` ⇒ 墓碑）。 */
  const indexMessage = (index: SkillIndex | undefined, update: boolean): UserMessage => {
    const entries: readonly DomainEntry[] = index === undefined ? [] : index.entries
    const text = index === undefined
      ? renderIndexTombstone()
      : renderIndexMessage(index, { update })
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: SKILL_INDEX_KIND,
        form: 'catalog',
        ...update ? { update: true as const } : {},
        entries,
        digest: index === undefined ? EMPTY_INDEX_DIGEST : index.digest,
      },
    })
  }

  /** 本步 claimed 批次里已有的索引消息。 */
  const existingIndex = (messages: readonly UserMessage[]): { readonly message: UserMessage; readonly digest: string } | undefined => {
    for (const message of messages) {
      const readable = readIndexSource(message.source)
      if (readable !== undefined) return { message, digest: readable.digest }
    }
    return undefined
  }

  /** 把计划落到 `decision.messages` 上。 */
  const applyAction = (
    decision: PreStepDecision & { kind: 'enter' },
    action: ReturnType<typeof planIndexStep>,
    index: SkillIndex | undefined,
    published: boolean,
  ): PreStepDecision => {
    switch (action) {
      case 'none':
        return decision
      case 'remove':
        return { ...decision, messages: decision.messages.filter(message => message.source.kind !== SKILL_INDEX_KIND) }
      case 'replace':
        return {
          ...decision,
          messages: decision.messages.map(message =>
            message.source.kind === SKILL_INDEX_KIND ? indexMessage(index, published) : message),
        }
      case 'append':
        return { ...decision, messages: [...decision.messages, indexMessage(index, published)] }
    }
  }

  const skillTool = defineTool({
    name: SKILL_TOOL_NAME,
    description: 'Load the full instructions for a skill. Available skills are listed by domain in the '
      + '<available_skills_index> message: call `skill_index` with a domain id to expand it, then call this tool '
      + 'with the exact skill name.',
    parameters: {
      name: { type: 'string', required: true, description: 'The exact skill name (kebab-case) from the available skills index.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          provider: { type: 'string', required: true },
          resourceBase: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'directory' },
                  path: { type: 'string', required: true },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'url' },
                  url: { type: 'string', required: true },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'opaque' },
                  description: { type: 'string', required: true },
                },
              },
            ],
          },
          content: { type: 'string', required: true },
          resources: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                summary: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderLoadedSkill(value) }],
    },
    async execute(args, exec) {
      if (!isSkillName(args.name)) throw new Error(`invalid skill name "${args.name}"`)
      const agent = exec.agent
      const cwd = agent === undefined ? undefined : await ctx.workingDirectory.ensure(agent, exec.signal)
      const lookup = { cwd, signal: exec.signal, scope: agent }
      const summary = (await ctx.skills.list(lookup)).find(skill => skill.name === args.name)
      if (summary === undefined) {
        throw new Error(`skill "${args.name}" is unknown or no longer available; use skill_index to list valid names`)
      }
      if (!isModelInvocable(summary)) throw new Error(`skill "${args.name}" is not available for model invocation`)
      const skill = await ctx.skills.get(args.name, lookup)
      if (skill === undefined) throw new Error(`skill "${args.name}" is unknown or no longer available`)
      if (!isModelInvocable(skill)) throw new Error(`skill "${args.name}" is not available for model invocation`)
      // 加载 = 正文 + 地图：正文是判据，`references/` 是细节。
      // 3 MB 资源既不进上下文，也不能没有索引——否则模型只能凭正文记忆硬做（漏读），
      // 或 glob 之后逐个试（盲读）。扫描失败退化为空数组，绝不阻断加载本身。
      const baseDir = skill.resourceBase?.kind === 'directory' ? skill.resourceBase.path : undefined
      const resources = baseDir === undefined ? [] : scanSkillResources(baseDir)
      return {
        name: skill.name,
        provider: skill.provider,
        ...skill.resourceBase === undefined ? {} : { resourceBase: { ...skill.resourceBase } },
        resources: [...resources],
        content: skill.content,
      }
    },
    presentCall(args) {
      return { card: 'generic', title: `Load skill ${args.name}`, kind: 'read', rawInput: args.name }
    },
  })

  const indexTool = defineTool({
    name: SKILL_INDEX_TOOL_NAME,
    description: 'Expand one domain of the compact skill index: returns every skill of that domain as '
      + '`name — description`. Read <available_skills_index> first, expand the relevant domain, then load the '
      + 'chosen skill with the `skill` tool.',
    parameters: {
      domain: { type: 'string', required: true, description: 'Domain id from <available_skills_index>, e.g. "dsh".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          domain: { type: 'string', required: true },
          label: { type: 'string', required: true },
          count: { type: 'number', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('skill_index requires an agent-scoped call')
      const skills = await snapshotSkills(agent, exec.signal)
      if (skills === undefined) {
        throw new Error('skill discovery is incomplete right now; retry skill_index on the next step')
      }
      const index = indexSkills(skills, domains)
      const bucket = index.buckets.find(candidate => candidate.id === args.domain)
      if (bucket === undefined) throw new Error(unknownDomainMessage(index, args.domain))
      return {
        domain: bucket.id,
        label: bucket.label,
        count: bucket.skills.length,
        text: renderDomainListing(bucket, lineMaxLength),
      }
    },
  })

  ctx.tools.register(skillTool)
  ctx.tools.register(indexTool)

  // 注册顺序：官方（全局）先注册、本插件（preset 作用域）后注册。cordis waterfall 按注册顺序
  // outermost-first，故本 listener 位于官方那条**之外**——官方在链内层已经用它自己的判据决定
  // 要不要发布它那份目录，我们只负责我们这份。两条判据互不依赖（官方比对自己的定义，我们比对我们的）。
  ctx.on('agent/pre-step', async (payload, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const { agent, signal } = payload
    const session = (agent as { readonly session?: SessionView }).session
    return guarded('agent/pre-step', async () => {
      const history = indexHistory(session)
      const existing = existingIndex(decision.messages)
      const toolVisible = ctx.tools.get(SKILL_TOOL_NAME, agent) === skillTool
      if (!toolVisible) {
        // 本插件不可见 ⇒ 官方目录会自己回来；本索引**不发**（若此前发过则发墓碑取代它）。
        return applyAction(decision, planIndexStep({
          toolVisible: false,
          snapshotComplete: true,
          digest: EMPTY_INDEX_DIGEST,
          bucketCount: 0,
          history,
          existingDigest: existing?.digest,
        }), undefined, history.published)
      }
      signal.throwIfAborted()
      const skills = await snapshotSkills(agent, signal)
      signal.throwIfAborted()
      const index = skills === undefined ? undefined : indexSkills(skills, domains)
      const action = planIndexStep({
        toolVisible: true,
        snapshotComplete: skills !== undefined,
        digest: index === undefined ? EMPTY_INDEX_DIGEST : index.digest,
        bucketCount: index === undefined ? 0 : index.buckets.length,
        history,
        existingDigest: existing?.digest,
      })
      return applyAction(decision, action, index, history.published)
    }, decision)
  })

  // ── 技能闸：把「判断要不要加载」变成执行路径上的一行 ──────────────────────────
  //
  // 判据只看**客观事实**：`tool/call` 事件的 name 与 arguments，以及本会话已经
  // 加载过的技能（`skill` 工具的调用参数）。不读自述，不问「你觉得该不该」——
  // 判断「这活算不算非平凡」本身就是成本，而元判断的默认倾向是跳过。
  //
  // ⚠ **不做自动加载**：AGENTS.md §1.3 明令「禁止任何自动决策机制（阈值触发、
  //   定时剧本、自动执行链）」。本段只把信号送到执行路径上（一行，带命中证据，
  //   好让它能自证），要不要真的加载仍归主体。
  // ⚠ 会话内按「会话 + 技能」去重：同一技能只提示一次。否则每步都响，读数会被
  //   无视——dsh-closure-ledger 与 dsh-longhorizon 都验过这一条。
  if (config.gate?.enabled === true) {
    const gateRules = gatesFromConfig(config.gate.rules)
    const maxEvents = config.gate.maxEvents
    const gateSeen = new Set<string>()
    ctx.on('agent/pre-step', async (payload, next): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const session = (payload.agent as { readonly session?: SessionView & { readonly id?: string } }).session
      if (session === undefined) return decision
      return guarded('agent/pre-step:gate', async () => {
        const hits = matchGateRules(collectActivity(recentToolCalls(session, maxEvents)), gateRules)
        if (hits.length === 0) return decision
        const sessionId = String(session.id ?? '')
        const fresh = hits.filter(hit => {
          const key = `${sessionId}|${hit.skill}`
          if (gateSeen.has(key)) return false
          gateSeen.add(key)
          return true
        })
        if (gateSeen.size > 500) gateSeen.clear()
        const line = renderGateLine(fresh)
        if (line === '') return decision
        return {
          ...decision,
          messages: [...decision.messages, createUserMessage({
            content: [{ type: 'text', text: line }],
            source: { kind: SKILL_GATE_KIND },
          })],
        }
      }, decision)
    })
  }
}

/** `skill` 工具返回值的结构（宽松：渲染只关心这几个字段）。 */
interface LoadedSkillView {
  readonly name: string
  readonly provider: string
  readonly resourceBase?: {
    readonly kind: string
    readonly path?: string
    readonly url?: string
    readonly description?: string
  }
  readonly resources: readonly SkillResourceEntry[]
  readonly content: string
}

/**
 * 渲染 `skill` 工具的返回：与官方 `<skill_content>` 结构同构，只在
 * `<skill_resources>` 段补上参考索引——官方那段只有一句 base directory，
 * 模型拿着 3 MB 资源却没有地图。无 references 时输出退化为官方那两句。
 * @param value - 工具返回值。
 * @returns 给模型看的文本块。
 */
function renderLoadedSkill(value: LoadedSkillView): string {
  const baseDir = value.resourceBase?.kind === 'directory' ? value.resourceBase.path : undefined
  const resourceLines = baseDir === undefined
    ? [
      `Resources for this skill are managed by provider "${value.provider}".`,
      'Load referenced resources only as needed.',
    ]
    : renderResourceLines(baseDir, value.resources)
  return [
    `<skill_content name="${value.name}">`,
    '<skill_resources>',
    ...resourceLines,
    '</skill_resources>',
    '',
    '<skill_instructions>',
    value.content,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
}

/**
 * 从会话事件里取最近的 `tool/call` 记录（按时间正序）。
 * @param session - 会话视图。
 * @param limit - 最多回看多少条事件。
 * @returns 工具调用记录；不可读的事件跳过（门控信号缺失好过打断整步）。
 */
function recentToolCalls(session: SessionView, limit: number): ToolCallRecord[] {
  const calls: ToolCallRecord[] = []
  const start = Math.max(0, session.seq - limit)
  for (let index = start; index < session.seq; index += 1) {
    const event = session.eventAt(index)
    if (event === undefined || event.type !== 'tool/call') continue
    const data = event.data as { readonly name?: unknown; readonly arguments?: unknown } | undefined
    if (typeof data?.name !== 'string' || typeof data.arguments !== 'string') continue
    calls.push({ name: data.name, arguments: data.arguments })
  }
  return calls
}

/**
 * 把配置里的规则转成纯层的 {@link GateRule}。
 * @param rules - 配置里的规则；空数组 ⇒ 用内置表。
 * @returns 规则表。
 */
function gatesFromConfig(rules: readonly ConfigGateRule[]): readonly GateRule[] {
  if (rules.length === 0) return BUILTIN_GATE_RULES
  return rules.map(rule => ({
    id: rule.id,
    skill: rule.skill,
    label: rule.label,
    ...rule.tools === undefined || rule.tools.length === 0 ? {} : { tools: rule.tools },
    ...rule.paths === undefined || rule.paths.length === 0 ? {} : { paths: rule.paths },
    ...rule.domain === undefined || rule.domain === '' ? {} : { domain: rule.domain },
  }))
}

/**
 * 从会话事件流回读本插件已发布的索引痕迹：从最新事件倒着扫，
 * 取**第一条仍在表层可见**的索引消息作为「当前已发布」的摘要。
 * @param session - 会话视图；不可读时按「没发布过」处理（保守：宁多发一次也不留错索引）。
 * @returns 可见摘要与是否发布过。
 */
function indexHistory(session: SessionView | undefined): IndexHistory {
  if (session === undefined) return { published: false }
  const visible = new Set<number>(session.surface.nodes)
  let published = false
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index)
    if (event === undefined) {
      throw new Error(`skill-router: cannot read seq ${String(index)} below the current Session length`)
    }
    if (event.type !== 'user/message') continue
    const readable = readIndexSource((event.data as { readonly source?: unknown } | undefined)?.source)
    if (readable === undefined) continue
    published = true
    if (visible.has(index)) return { visibleDigest: readable.digest, published }
  }
  return { published }
}

/** 供测试与消费方复算摘要用（与 entries 的构造同源）。 */
export { digestDomainEntries as digestEntries }
