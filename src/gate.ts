/**
 * dsh-skill-router · gate.ts（技能闸：纯函数，可离线单测）
 *
 * ## 要治的是什么
 *
 * 「该加载技能没加载」不是知识问题，是**动作问题**——判断「这活算不算非平凡、要不要加载」
 * 每次都要花一次元判断，而元判断的默认倾向是跳过（先干起来）。靠自觉 = 靠意志 = 必然漏。
 * 2026-11-07 的实例：要截图没先加载 `gui-automation`，抢了主人两次前台。
 *
 * ⇒ 本模块把「判断」换成**查表**：只看会话里客观发生过的事实——
 *   `tool/call` 事件的 `name` 与 `arguments`（原始 JSON 串），
 *   以及本会话已加载过的技能（`skill` 工具的调用参数）。
 * 不读模型的自述，不问「你觉得该不该」，信号命中即产出结论。
 *
 * ## 形态：注入一行，不代替决策
 *
 * 命中且未加载 ⇒ 由接线层把一行追加进本 step。**不做自动加载**——
 * AGENTS.md §1.3 明令「禁止任何自动决策机制（阈值触发、定时剧本、自动执行链）」，
 * 机制只负责把信号送到执行路径上，决定权仍在主体。
 *
 * ## 为什么不是「提醒一下就好」
 *
 * 中性提醒不改变行为（dsh-longhorn 与 dsh-closure-ledger 都验过这条）。
 * 所以一行里带着**命中证据**（哪个工具、哪个文件），而非空泛的「建议加载 X」——
 * 证据能自证，模型可以当场判它对不对，而不是再赌一次自己的判断。
 *
 * @module dsh-skill-router/gate
 */

/** 一条门控规则：客观信号 → 该在手的技能。 */
export interface GateRule {
  /** 规则 id（会话内去重键的一半）。 */
  readonly id: string
  /** 命中的信号对应哪个技能。 */
  readonly skill: string
  /** 人类可读的信号描述（注入行里用）。 */
  readonly label: string
  /** 工具名匹配，支持尾随 `*` 前缀通配。 */
  readonly tools?: readonly string[]
  /** 文件路径**包含**匹配（已统一为 `/` 分隔）。 */
  readonly paths?: readonly string[]
  /**
   * 该技能对应的工具域 id（`toolface` 的域键）。
   *
   * **这就是工具面与技能面的联动点**：技能声明「这是哪类任务」，工具面跟着这个
   * 声明走。命中时一行里同时给出「技能未加载」与「工具域未开」——两件事一次说清，
   * 不需要模型先加载技能、再自己想起「这类活还要哪些工具」。
   */
  readonly domain?: string
}

/** 从会话事件里提取出的客观活动。 */
export interface Activity {
  /** 最近用过的工具名（去重，最近的在前）。 */
  readonly tools: readonly string[]
  /** 最近碰过的文件路径（去重，最近的在前）。 */
  readonly paths: readonly string[]
  /** 本会话已加载过的技能名。 */
  readonly loadedSkills: readonly string[]
}

/** 一条命中。 */
export interface GateHit {
  readonly ruleId: string
  readonly skill: string
  readonly label: string
  /** 命中证据（工具名或路径），让这一行可以自证。 */
  readonly evidence: string
  /** 该技能对应的工具域（有则一行里一并提示「这个域未开」）。 */
  readonly domain?: string
}

/**
 * 内置规则表。
 *
 * 取舍：**宁可漏，不可吵**。只收「信号无歧义、且该技能一加载就改变做法」的组合；
 * 工具面日常高频项（`ops_bash`、`pwsh`、`read`）一律不收——那会每步都响，读数被无视。
 * 路径类信号只认 `write` / `edit` 这种**真的要改**的动作，`read` 不算。
 */
export const BUILTIN_GATE_RULES: readonly GateRule[] = [
  {
    id: 'gui',
    skill: 'gui-automation',
    label: '你在驱动界面（截图 / 点击 / 起窗口）',
    tools: ['cu_*', 'webops_*', 'browser_*'],
    domain: 'gui-automation',
  },
  {
    id: 'plugin-edit',
    skill: 'plugin-authoring',
    label: '你在改自研插件代码',
    paths: ['self-plugins/'],
    domain: 'plugin-authoring',
  },
  {
    id: 'composition',
    skill: 'dsh-governance',
    label: '你在改组合 / 预设（正本只许留一份）',
    paths: ['.dsh/profiles/'],
    domain: 'plugin-admin',
  },
  {
    id: 'skill-edit',
    skill: 'skill-authoring',
    label: '你在改技能本体',
    paths: ['.agents/skills/'],
    domain: 'skill-admin',
  },
  {
    id: 'media',
    skill: 'media-generation',
    label: '你在出图 / 出片',
    tools: ['comfy_*', 'reze_*', 'anima_*', 'video_*'],
    domain: 'media-generation',
  },
  {
    id: 'security',
    skill: 'security-engineering',
    label: '你在做攻防 / 过门',
    tools: ['eng_*', 'posture_*', 'idop_*'],
    domain: 'security-engineering',
  },
]

/** 会被抽取路径的工具（只有真正写入的动作才算信号）。 */
const WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit'])

/** 路径参数可能叫什么。 */
const PATH_KEYS = ['file_path', 'filePath', 'path'] as const

/**
 * 工具名匹配：完全相等，或规则以 `*` 结尾时按前缀匹配。
 * @param pattern - 规则里的模式（如 `cu_*`）。
 * @param name - 实际工具名。
 * @returns 是否匹配。
 */
export function matchToolPattern(pattern: string, name: string): boolean {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  return pattern === name
}

/**
 * 从一条 `tool/call` 提取文件路径（只认写入类工具）。
 * @param toolName - 工具名。
 * @param rawArguments - 模型产出的原始 JSON 串（可能非法，**解析失败按无路径处理**）。
 * @returns 规范化后的路径，或 `undefined`。
 */
export function extractWrittenPath(
  toolName: string,
  rawArguments: string,
): string | undefined {
  if (!WRITE_TOOLS.has(toolName)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments)
  } catch {
    // 模型可能产出半截 JSON；信号缺失好过抛异常打断整步。
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  for (const key of PATH_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return value.replaceAll('\\', '/')
  }
  return undefined
}

/** 一次工具调用（接线层从 `tool/call` 事件投影）。 */
export interface ToolCallRecord {
  readonly name: string
  readonly arguments: string
}

/**
 * 从工具调用记录汇总客观活动。
 * @param calls - 按时间正序的工具调用（**最近的在后**）。
 * @returns 工具名、写入路径、已加载技能（均为去重后的最近优先序）。
 */
export function collectActivity(calls: readonly ToolCallRecord[]): Activity {
  const tools: string[] = []
  const paths: string[] = []
  const loaded: string[] = []
  // 倒序遍历 ⇒ 数组天然是「最近的在前」。
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index]
    if (call === undefined) continue
    if (!tools.includes(call.name)) tools.push(call.name)
    if (call.name === 'skill') {
      const name = skillNameFromArguments(call.arguments)
      if (name !== undefined && !loaded.includes(name)) loaded.push(name)
    }
    const path = extractWrittenPath(call.name, call.arguments)
    if (path !== undefined && !paths.includes(path)) paths.push(path)
  }
  return { tools, paths, loadedSkills: loaded }
}

/**
 * 从 `skill` 工具的调用参数取技能名。
 * @param rawArguments - 原始 JSON 串。
 * @returns 技能名，或 `undefined`（解析失败 / 无 name 字段）。
 */
function skillNameFromArguments(rawArguments: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(rawArguments)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const name = (parsed as Record<string, unknown>).name
    return typeof name === 'string' && name !== '' ? name : undefined
  } catch {
    return undefined
  }
}

/**
 * 用规则表匹配活动，产出**尚未加载**的命中。
 * @param activity - {@link collectActivity} 的结果。
 * @param rules - 规则表。
 * @returns 命中列表（同一技能只报一次；已加载的技能不报）。
 */
export function matchGateRules(
  activity: Activity,
  rules: readonly GateRule[] = BUILTIN_GATE_RULES,
): readonly GateHit[] {
  const hits: GateHit[] = []
  const reported = new Set<string>()
  for (const rule of rules) {
    if (activity.loadedSkills.includes(rule.skill)) continue
    if (reported.has(rule.skill)) continue
    const evidence = firstEvidence(rule, activity)
    if (evidence === undefined) continue
    reported.add(rule.skill)
    hits.push({
      ruleId: rule.id,
      skill: rule.skill,
      label: rule.label,
      evidence,
      ...rule.domain === undefined ? {} : { domain: rule.domain },
    })
  }
  return hits
}

/**
 * 取一条规则的首个命中证据。
 * @param rule - 规则。
 * @param activity - 客观活动。
 * @returns 证据串（工具名或路径），未命中为 `undefined`。
 */
function firstEvidence(rule: GateRule, activity: Activity): string | undefined {
  for (const pattern of rule.tools ?? []) {
    const hit = activity.tools.find(name => matchToolPattern(pattern, name))
    if (hit !== undefined) return hit
  }
  for (const needle of rule.paths ?? []) {
    const hit = activity.paths.find(path => path.includes(needle))
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * 把命中渲染成注入行（≤2 行/命中，保持短）。
 * @param hits - 命中列表。
 * @returns 注入文本；无命中返回空串（**空串 ⇒ 不注入**）。
 */
export function renderGateLine(hits: readonly GateHit[]): string {
  if (hits.length === 0) return ''
  const parts = hits.map((hit) => {
    const skillPart = `${hit.label}（证据：${hit.evidence}）⇒ ${hit.skill} 未加载，先 skill("${hit.skill}")`
    // 联动：技能面与工具面在同一行说清。技能是「这是哪类任务」，域是「这类活要的手」。
    // 不自动开域——开域会让 schema 进上下文，那是成本决策，仍归主体。
    if (hit.domain === undefined) return skillPart
    return `${skillPart}；配套工具域 \`${hit.domain}\`（未开则 toolface(action="open", name="${hit.domain}")）`
  })
  return `【技能闸】${parts.join('；')}。若确不适用，说明理由后继续——别默默跳过。`
}
