/**
 * dsh-skill-router · 域表与索引纯函数（**纯层**）
 *
 * 本模块只做纯计算：域归属、索引构建、摘要（digest）、截断、渲染、发布计划、侧车路径/行格式。
 * **无 I/O、无 ctx、无 cordis**——单测直接 import 本模块（`lib/domains.js`）即可覆盖全部决策
 * （AGENTS.md §5.34 判据：删掉布线层、纯层仍可独立验收）。
 *
 * 为什么需要它（2026-10-18 勘察）：本机 201 个技能的官方目录文本 **53,974 B**，由
 * `@deepseek-ai/dsh-tool-skill` 每场会话注入一次并作为**持久 user 消息**常驻历史
 * ⇒ 每场会话固定占 54 KB 上下文。本插件用一个**同名 `skill` 工具**（落 preset / agent 作用域）
 * 遮蔽官方那条（`ctx.tools.get('skill', agent) !== 官方定义` ⇒ 官方目录自动静默），
 * 以**紧凑域索引**（约 1 KB）取代全量目录；按需用 `skill_index(domain)` 展开。
 *
 * @module dsh-skill-router/domains
 */

import { createHash } from 'node:crypto'

/**
 * 一条域匹配规则。
 *
 * 判定按 `prefixes` → `names` → `keywords` 三级，
 * 前两级是**主真源**（精确、可复核），第三级是**兜底线索**（弱，仅在前两级都未命中时使用）。
 */
export interface SkillDomainMatch {
  /** 技能名（= 技能目录名）前缀，命中即归属本域。 */
  readonly prefixes?: readonly string[]
  /** 显式列举的技能名，用于前缀够不着的技能。 */
  readonly names?: readonly string[]
  /**
   * 兜底线索：在 `SkillSummary.whenToUse` 文本里做子串匹配（不区分大小写）。
   * ⚠ **不得作为主真源**——2026-10-18 实测本机 201 个技能中携带 `whenToUse` 的有 **0 个**，
   * 该路径今日不贡献任何归属；保留它是为了「上游开始产出该字段时不必改代码」。
   */
  readonly keywords?: readonly string[]
}

/** 一个域：稳定 id + 人读标签 + 匹配规则。 */
export interface SkillDomain {
  /** 域 id（小写 kebab-case，全局唯一；`other` 为保留值）。 */
  readonly id: string
  /** 中文短标签，渲染进索引消息。 */
  readonly label: string
  /** 匹配规则。 */
  readonly match: SkillDomainMatch
}

/** 参与索引的一条技能（`SkillSummary` 的最小投影）。 */
export interface IndexedSkill {
  /** 技能名（kebab-case）。 */
  readonly name: string
  /** 一句话描述。 */
  readonly description: string
  /** 可选的路由提示（兜底线索来源）。 */
  readonly whenToUse?: string
}

/** 一个域桶（域 + 归属它的技能，按名字码点排序）。 */
export interface DomainBucket {
  /** 域 id。 */
  readonly id: string
  /** 域标签。 */
  readonly label: string
  /** 归属技能。 */
  readonly skills: readonly IndexedSkill[]
}

/**
 * 索引消息 `source.entries` 的一条：**只带非模型可见的摘要**
 * （域 id / 标签 / 技能数 / 该域技能名集合的摘要）——下游消费者无需重新解析渲染文本（对齐官方
 * `SkillCatalogSource` 的「consumers never re-parse」约定）。
 */
export interface DomainEntry {
  /** 域 id。 */
  readonly domain: string
  /** 域标签。 */
  readonly label: string
  /** 该域技能数。 */
  readonly count: number
  /** 该域技能名集合（排序后）的 sha256；成员变化即变，故摘要对**成员**敏感而非只对计数敏感。 */
  readonly digest: string
}

/** 一次构建得到的完整索引。 */
export interface SkillIndex {
  /** 进入索引的技能总数（= 传入技能数，不丢）。 */
  readonly total: number
  /** 非空域桶：域表顺序在前、`other` 恒在最后。 */
  readonly buckets: readonly DomainBucket[]
  /** 与 `buckets` 一一对应的 entry 列表。 */
  readonly entries: readonly DomainEntry[]
  /** 全部 entries 的摘要（发布判定的身份锚点）。 */
  readonly digest: string
}

/** 未匹配任何域的技能落点（**显式**，绝不静默丢弃）。 */
export const OTHER_DOMAIN_ID = 'other'

/** `other` 域标签。 */
export const OTHER_DOMAIN_LABEL = '未归类（无域匹配）'

/** 索引消息的 source kind（本插件自有；**不复用**官方的 `skill-catalog`）。 */
export const SKILL_INDEX_KIND = 'skill-domain-index'

/** 索引内容摘要为空（无域 / 工具不可见）时的稳定值——用于「已发过墓碑」的判定。 */
export const EMPTY_INDEX_DIGEST = digestDomainEntries([])

/** 默认域表标签渲染用的域 id 语法。 */
const DOMAIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/**
 * 内置域表初稿（2026-10-18 生成，**待主人复核**）。
 *
 * 生成法：列出 `~/.agents/skills/*`（201 个目录）→ 取技能名前缀聚类 → 人工合并/命名。
 * 覆盖判据：`indexSkills()` 后 `buckets` 内技能数之和 === 输入技能数（无静默丢失），
 * 未覆盖者全部落 `other`。
 * ⚠ 本表是**初稿**：域 id / 边界都可改，改表不需改代码（`config.domains` 覆盖即可）。
 */
export const BUILTIN_DOMAINS: readonly SkillDomain[] = [
  {
    id: 'dsh',
    label: 'DSH 宿主：会话、工具面与升级',
    match: {
      prefixes: ['dsh-'],
      names: ['session-log-multiframe-zstd', 'packaged-host-boot-forensics'],
    },
  },
  {
    id: 'plugin',
    label: '插件工程：创建、发布与生命周期',
    match: {
      prefixes: ['plugin-'],
      names: [
        'installable-plugin-design',
        'third-party-plugin-retirement',
        'capability-dimension-landing',
        'persisted-field-extension',
        'github-plugin-publish',
        'config-anchor-audit',
      ],
    },
  },
  {
    id: 'agent',
    label: 'Agent 架构、编排与工具设计',
    match: {
      prefixes: ['agent-'],
      names: [
        'mcp-server-development',
        'llm-app-engineering',
        'workflow-routing',
        'delegated-backfill-orchestration',
        'manor-member-dispatch',
        'functional-partition',
        'llm-measurement-instrument',
        'vibe',
      ],
    },
  },
  {
    id: 'verify',
    label: '验收判据与证据诚信',
    match: {
      names: [
        'acceptance-integrity',
        'assertion-targets-value-not-text',
        'caliber-audit',
        'claim-vs-evidence-forensics',
        'in-process-acceptance-corpse-test',
        'testing-strategy',
        'tool-output-fidelity',
        'measurable-optimization',
        'empty-output-triage',
        'silent-suppression-gate',
        'silent-write-gate-forensics',
        'third-party-integration-verification',
        'evidence-domain-matching',
        'evidence-tracing-discipline',
        'comparative-config-experiment',
      ],
    },
  },
  {
    id: 'research',
    label: '科研流程、论文与实验',
    match: {
      names: [
        'research-workflow',
        'paper-code-audit',
        'paper-light-reproduction',
        'citation-provenance-audit',
        'academic-submission-gates',
        'preprint-submission-prep',
        'preregistered-agent-experiment',
        'external-corpus-fitness',
        'falsifiable-framework-building',
        'scientific-computing',
        'corpus-to-spec',
        'cross-line-feedback-audit',
        'reconstruction-probes',
        'domain-term-retrieval',
      ],
    },
  },
  {
    id: 'self',
    label: '自我模型、生命循环与守护',
    match: {
      names: [
        'temporal-self-model',
        'three-scenes',
        'wake-protocol',
        'preventive-lifecycle',
        'guardian-lifecycle',
        'guardian-robustness-audit',
        'alarm-reachability-audit',
        'self-test-loop',
        'self-evolution-domain-audit',
        'bootstrapping-self-improvement',
        'exogenous-acceptance-gate',
      ],
    },
  },
  {
    id: 'context',
    label: '上下文、记忆与注意力',
    match: {
      names: [
        'context-stewardship',
        'context-effect-research',
        'container-budget-triage',
        'checkpoint-block-authoring',
        'knowledge-management',
        'operation-library',
        'longhorizon-ledger',
        'state-carrier-discipline',
        'brainstorm-steward',
        'soul-file-budget-edit',
      ],
    },
  },
  {
    id: 'assets',
    label: '资产、文档与单一真源治理',
    match: {
      names: [
        'semantic-doc-first',
        'source-of-truth-guards',
        'in-place-canonical-edit',
        'doc-gate-ratchet',
        'writing-and-publishing',
        'distributed-rule-reasoning',
        'skill-supply-chain-audit',
        'runx-skill-authoring',
        'rapid-capability-expansion',
      ],
    },
  },
  {
    id: 'web',
    label: '网页检索、抓取与站点发现',
    match: {
      names: [
        'public-api-scraping',
        'anti-scraping-bypass',
        'deep-web-discovery',
        'search-channel-selection',
        'search-resource-freshness',
        'web-signup-gate-forensics',
        'captcha-gate-ops',
        'tor-network-troubleshooting',
        'wsl-headless-web-automation',
      ],
    },
  },
  {
    id: 'browser',
    label: '浏览器与 GUI 自动化、前端界面',
    match: {
      names: [
        'browser-tool-to-local',
        'browser-render-to-video',
        'background-gui-channel',
        'computer-use-gui-driving',
        'native-api-mock-testing',
        'ui-visual-verification',
        'frontend-design-system',
        'system-state-starmap',
      ],
    },
  },
  {
    id: 'security',
    label: '攻防、身份与凭据',
    match: {
      names: [
        'cyber-range',
        'binary-exploitation-wargame',
        'windows-security-hardening',
        'identity-bootstrap',
        'credential-zero-leak-login',
        'wallet-login-self-custody',
        'eip1193-signer-injection',
        'x402-listing-conformance',
        'legal-and-compliance',
      ],
    },
  },
  {
    id: 'platform',
    label: '云、部署、通道与运行时运维',
    match: {
      names: [
        'cloud-and-deploy-ops',
        'cloudflare-dns-takeover',
        'k8s-troubleshooting-runbook',
        'observability-and-slo',
        'service-readiness-gate',
        'performance-engineering',
        'channel-health-diagnosis',
        'api-design',
        'api-fault-localization',
        'tauri-desktop-app',
        'mobile-app-expo',
        'telegram-markdown-v2',
      ],
    },
  },
  {
    id: 'media',
    label: '图像、视频、语音与可视化产出',
    match: {
      names: [
        'comfyui-guidance',
        'anima-nsfw-generation',
        'aesthetic-profile-evolution',
        'video-generation',
        'voice-and-speech',
        'audio-engineering',
        'data-visualization',
      ],
    },
  },
  {
    id: '3dgame',
    label: 'MMD / 3D 资产、游戏与仿真',
    match: {
      names: [
        'reze-web-mmd',
        'mmd-asset-acquisition',
        'mmd-render-failure-triage',
        'mmd-to-unreal-pipeline',
        '3d-mesh-pipeline',
        'game-development-core',
        'robotics-motion',
        'mod-pack-enablement',
      ],
    },
  },
  {
    id: 'data',
    label: '数据工程、数据库与量化',
    match: {
      names: [
        'data-engineering-core',
        'database-ops',
        'durable-queue-patterns',
        'vector-search-and-rag',
        'backtest-integrity-audit',
        'geospatial-analysis',
        'weather-data',
      ],
    },
  },
  {
    id: 'business',
    label: '商业、收款与运营',
    match: {
      names: [
        'pricing-and-bookkeeping',
        'marketing-attribution',
        'ecommerce-payments',
        'customer-support-ops',
        'product-and-growth',
        'negotiation',
        'bounty-delivery-loop',
        'bounty-platform-due-diligence',
      ],
    },
  },
  {
    id: 'content',
    label: '文档处理、本地化与内容产物',
    match: {
      names: [
        'translation-and-localization',
        'document-processing',
        'pdf-cjk-font-embedding',
        'latex-table-fit',
        'tavern-preset-iteration',
        'presentation-and-decks',
      ],
    },
  },
  {
    id: 'engineering',
    label: '代码与文件操作纪律、逆向',
    match: {
      names: [
        'edit-guard-and-shell-ops',
        'bulk-replace-discipline',
        'deletion-primitive-design',
        'fusion-test-migration',
        'component-clock-race',
        'contract-name-parity',
        'external-project-transfer',
        'reverse-engineer-anything',
        'spec-conformance-repair',
        'rg-wrapper-tool-development',
        'instrument-first-recon',
        'alice-code-style',
      ],
    },
  },
  {
    id: 'ops',
    label: '决策、机制与作业编排',
    match: {
      names: [
        'mechanism-closure',
        'mechanism-fit-validation',
        'pending-decision-discipline',
        'thinking-frameworks',
        'timeboxed-iteration',
        'project-management',
        'task-report-completeness',
        'personal-assistant-ops',
        'workspace-file-governance',
        'workspace-structure-governance',
      ],
    },
  },
]

/**
 * 校验并规范化域表（**失败必须响**：坏配置在加载点抛错，不静默回落）。
 * @param input - 来自 `config.domains` 的域表，`undefined` 用内置表。
 * @returns 冻结后的域表。
 */
export function normalizeDomains(input: readonly SkillDomain[] | undefined): readonly SkillDomain[] {
  if (input === undefined || input.length === 0) return BUILTIN_DOMAINS
  const seen = new Set<string>()
  for (const domain of input) {
    if (!DOMAIN_ID_PATTERN.test(domain.id)) {
      throw new Error(`skill-router: domain id "${domain.id}" must be lowercase kebab-case`)
    }
    if (domain.id === OTHER_DOMAIN_ID) {
      throw new Error(`skill-router: domain id "${OTHER_DOMAIN_ID}" is reserved for unmatched skills`)
    }
    if (seen.has(domain.id)) {
      throw new Error(`skill-router: duplicate domain id "${domain.id}"`)
    }
    if (domain.label.trim() === '') {
      throw new Error(`skill-router: domain "${domain.id}" needs a non-empty label`)
    }
    seen.add(domain.id)
  }
  return input
}

/**
 * 判定一条技能的域归属。判定顺序：`prefixes` → `names`（按域表顺序），
 * 两轮都未命中才走 `keywords` 兜底轮（保证显式规则永远压过弱线索）。
 * @param skill - 待判定的技能。
 * @param domains - 域表，缺省内置表。
 * @returns 域 id，未命中任何域时返回 `other`。
 */
export function domainOf(skill: IndexedSkill, domains: readonly SkillDomain[] = BUILTIN_DOMAINS): string {
  for (const domain of domains) {
    const { prefixes, names } = domain.match
    if (prefixes?.some(prefix => skill.name.startsWith(prefix)) === true) return domain.id
    if (names?.includes(skill.name) === true) return domain.id
  }
  const hint = skill.whenToUse?.toLowerCase()
  if (hint !== undefined && hint !== '') {
    for (const domain of domains) {
      const keywords = domain.match.keywords
      if (keywords?.some(keyword => hint.includes(keyword.toLowerCase())) === true) return domain.id
    }
  }
  return OTHER_DOMAIN_ID
}

/**
 * 构建索引：每条技能归属恰好一个域，未命中者落 `other`，**不丢任何一条**。
 * @param skills - 参与索引的技能。
 * @param domains - 域表，缺省内置表。
 * @returns 索引（非空域桶 + entries + 总体摘要）。
 */
export function indexSkills(
  skills: readonly IndexedSkill[],
  domains: readonly SkillDomain[] = BUILTIN_DOMAINS,
): SkillIndex {
  const byDomain = new Map<string, IndexedSkill[]>()
  for (const skill of skills) {
    const id = domainOf(skill, domains)
    const bucket = byDomain.get(id)
    if (bucket === undefined) byDomain.set(id, [skill])
    else bucket.push(skill)
  }
  const order: { id: string; label: string }[] = domains.map(domain => ({ id: domain.id, label: domain.label }))
  order.push({ id: OTHER_DOMAIN_ID, label: OTHER_DOMAIN_LABEL })
  const buckets: DomainBucket[] = []
  for (const { id, label } of order) {
    const members = byDomain.get(id)
    if (members === undefined || members.length === 0) continue
    buckets.push({ id, label, skills: sortByName(members) })
  }
  const entries = buckets.map(bucket => ({
    domain: bucket.id,
    label: bucket.label,
    count: bucket.skills.length,
    digest: digestNames(bucket.skills.map(skill => skill.name)),
  }))
  return { total: skills.length, buckets, entries, digest: digestDomainEntries(entries) }
}

/**
 * 域条目的身份摘要（发布判定用的唯一锚点）。逐条 JSON 而非分隔符拼接——
 * 任何分隔符本身都是合法描述字符，只有引号能让边界精确。
 * @param entries - 域条目列表。
 * @returns sha256 十六进制摘要。
 */
export function digestDomainEntries(entries: readonly DomainEntry[]): string {
  const canonical = entries
    .map(entry => JSON.stringify([entry.domain, entry.label, entry.count, entry.digest]))
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * 摘要一组技能名（排序后）。
 * @param names - 技能名列表。
 * @returns sha256 十六进制摘要。
 */
export function digestNames(names: readonly string[]): string {
  return createHash('sha256').update([...names].sort(compareNames).join('\n')).digest('hex')
}

/**
 * 折叠空白并截断到上限（超出以 `...` 结尾，保证结果长度 ≤ maxLength）。
 * @param text - 原始文本。
 * @param maxLength - 上限字符数，必须 ≥ 4（否则 `...` 本身就撑破上限）。
 * @returns 规范化后的文本。
 */
export function truncate(text: string, maxLength: number): string {
  if (!Number.isInteger(maxLength) || maxLength < 4) {
    throw new Error(`skill-router: truncate maxLength must be an integer greater than or equal to 4, got ${String(maxLength)}`)
  }
  const normalized = text.replaceAll(/\s+/g, ' ').trim()
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`
}

/**
 * 渲染紧凑域索引消息（注入进 pre-step 的文本）。
 * @param index - 索引。
 * @param options - `update: true` 时渲染**取代版**（声明本条取代此前全部索引）。
 * @returns `<available_skills_index>` 文本块。
 */
export function renderIndexMessage(index: SkillIndex, options: { readonly update?: boolean } = {}): string {
  const headline = options.update === true
    ? `技能库 ${String(index.total)} 个，按域索引（**本条取代此前所有索引**）。要选技能先看这里；用 \`skill_index(domain)\` 展开某域，再 \`skill(name)\` 加载。`
    : `技能库 ${String(index.total)} 个，按域索引。要选技能先看这里；用 \`skill_index(domain)\` 展开某域，再 \`skill(name)\` 加载。`
  return [
    '<available_skills_index>',
    headline,
    ...index.buckets.map(bucket => `- ${bucket.id}: ${String(bucket.skills.length)} — ${bucket.label}`),
    '</available_skills_index>',
  ].join('\n')
}

/**
 * 渲染「索引停用」墓碑：本插件的 `skill` 工具对该 agent 不可见时，
 * 官方目录会自行恢复，因此墓碑**只声明本索引失效**，不谎称「没有技能」。
 * @returns 墓碑文本。
 */
export function renderIndexTombstone(): string {
  return [
    '<available_skills_index>',
    '本索引已停用（`skill` / `skill_index` 不再是本插件提供的紧凑索引）。',
    '以会话中的技能目录为准；本索引内容全部作废。',
    '</available_skills_index>',
  ].join('\n')
}

/**
 * 渲染一个域下的技能清单（`skill_index` 的返回文本）。
 * @param bucket - 域桶。
 * @param maxLength - 每行摘要上限（截断作用于摘要字段）。
 * @returns 多行文本（每行 `` `name` — summary ``）。
 */
export function renderDomainListing(bucket: DomainBucket, maxLength = 300): string {
  const lines = bucket.skills.map(skill => `\`${skill.name}\` — ${truncate(skill.description, maxLength)}`)
  return [`域 ${bucket.id}（${bucket.label}）：${String(bucket.skills.length)} 个技能`, ...lines].join('\n')
}

/**
 * 未知域的**响亮**报错文本：列出全部合法域 id（不许静默返回空）。
 * @param index - 当前索引。
 * @param domain - 调用方给的未知域 id。
 * @returns 含全部合法域 id 的错误文本。
 */
export function unknownDomainMessage(index: SkillIndex, domain: string): string {
  const ids = index.buckets.map(bucket => bucket.id)
  return [
    `unknown skill domain "${domain}"`,
    `valid domains (${String(ids.length)}): ${ids.join(', ')}`,
    'call skill_index with one of these ids; the domain list is also in the <available_skills_index> message.',
  ].join('\n')
}

/** 一步 pre-step 的发布计划。 */
export type IndexStepAction =
  /** 不发布（索引没变 / 快照不完整 / 工具不可见且从未发布过）。 */
  | 'none'
  /** 追加一条新索引消息。 */
  | 'append'
  /** 用新索引替换本步批次里已有的那条索引消息。 */
  | 'replace'
  /** 丢弃本步批次里那条**还没被采纳**的索引消息（不算发布）。 */
  | 'remove'

/** {@link planIndexStep} 的输入。 */
export interface IndexStepInput {
  /** 本插件的 `skill` 工具是否就是该 agent 解析到的定义（官方那条交棒判据）。 */
  readonly toolVisible: boolean
  /** `ctx.skills.snapshot().complete`——发现未完成时保留 last-good，本步不发布。 */
  readonly snapshotComplete: boolean
  /** 当前索引的摘要（{@link SkillIndex.digest}）。 */
  readonly digest: string
  /** 当前索引的非空域数（用于「首次且空 ⇒ 不发布」判定）。 */
  readonly bucketCount: number
  /** 会话历史里**可见**的最近一次索引摘要 + 是否发布过。 */
  readonly history: { readonly visibleDigest?: string | undefined; readonly published: boolean }
  /** 本步 claimed 批次里已有索引消息的摘要（无则 `undefined`）。 */
  readonly existingDigest?: string | undefined
}

/**
 * 发布计划（**纯函数**，与官方 `tool-skill` 的 catalog 去重同构）：
 *
 * 1. 工具不可见 ⇒ 视作**空索引**（等价官方 `toolVisible ? snapshot : []`），
 *    因此「不可见 + 从未发布」什么都不发，「不可见 + 已发布过」发一条墓碑取代它；
 * 2. 快照不完整 ⇒ 不发布，留 last-good；
 * 3. 历史可见摘要 === 当前摘要 ⇒ 已是最新，只清理本步批次里的陈旧副本；
 * 4. 本步批次里已有同摘要副本 ⇒ 保持；
 * 5. 从未发布且索引为空 ⇒ 不发布（避免开篇就塞一条空索引）；
 * 6. 其余 ⇒ 追加 / 替换。
 *
 * @param input - 判定输入（可见性、摘要、历史、批次现状）。
 * @returns 本步要执行的动作。
 */
export function planIndexStep(input: IndexStepInput): IndexStepAction {
  const digest = input.toolVisible ? input.digest : EMPTY_INDEX_DIGEST
  const bucketCount = input.toolVisible ? input.bucketCount : 0
  // 发现未完成 ⇒ 保留 last-good、本步什么都不动（宁可不发，也不发半份索引）。工具不可见时
  // 调用方传 `snapshotComplete: true`（本就不拉快照），故这里只看可见路径。
  if (input.toolVisible && !input.snapshotComplete) return 'none'
  const existing = input.existingDigest
  if (input.history.visibleDigest === digest) {
    return existing === undefined ? 'none' : 'remove'
  }
  if (existing !== undefined && existing === digest) return 'none'
  if (!input.history.published && bucketCount === 0) {
    return existing === undefined ? 'none' : 'remove'
  }
  return existing === undefined ? 'append' : 'replace'
}

/**
 * 解析侧车错误文件路径（纯函数：不碰文件系统）。
 * @param configured - 配置值：绝对路径原样使用；相对路径挂在 `DSH_HOME`（缺省 `~/.dsh`）下。
 * @param env - 环境变量视图（只读 `DSH_HOME`）。
 * @param homeDir - 用户主目录（`DSH_HOME` 缺失时的回退）。
 * @returns 绝对路径（正斜杠统一）。
 */
export function resolveErrorLogPath(
  configured: string,
  env: { readonly DSH_HOME?: string | undefined },
  homeDir: string,
): string {
  if (configured.startsWith('/') || /^[A-Za-z]:[\\/]/.test(configured)) return configured.replaceAll('\\', '/')
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : `${homeDir}/.dsh`
  return `${home.replace(/[\\/]+$/, '').replaceAll('\\', '/')}/${configured}`
}

/**
 * 侧车错误行（一行一条，`jsonl`）。
 * @param fields - 时间/来源/消息。
 * @returns 单行 JSON（带换行）。
 */
export function formatErrorLine(fields: { readonly at: string; readonly tool: string; readonly message: string }): string {
  return `${JSON.stringify({ at: fields.at, mech: 'skill-router', tool: fields.tool, message: fields.message })}\n`
}

/** 从一条 `user/message` 事件的 source 里读回域条目（不可读 ⇒ `undefined`，当「不是本插件的索引」处理）。 */
export interface ReadableIndexSource {
  /** 读到的域条目。 */
  readonly entries: readonly DomainEntry[]
  /** 由条目重算的摘要。 */
  readonly digest: string
  /** 是否为取代版（`update: true`）。 */
  readonly update: boolean
}

/**
 * 归一形状后读取域条目：外部（恢复/派生/外部写入的）记录不可信，
 * 结构不符即返回 `undefined`，**不在 step 监听里抛错**（那会让该会话此后每一轮都失败）。
 * @param source - 事件的 `data.source`。
 * @returns 可读条目，或 `undefined`。
 */
export function readIndexSource(source: unknown): ReadableIndexSource | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const record = source as { kind?: unknown; update?: unknown; entries?: unknown }
  if (record.kind !== SKILL_INDEX_KIND) return undefined
  if (!Array.isArray(record.entries)) return undefined
  const entries: DomainEntry[] = []
  for (const raw of record.entries as readonly unknown[]) {
    if (typeof raw !== 'object' || raw === null) return undefined
    const entry = raw as { domain?: unknown; label?: unknown; count?: unknown; digest?: unknown }
    if (typeof entry.domain !== 'string' || entry.domain === '') return undefined
    if (typeof entry.label !== 'string') return undefined
    if (typeof entry.count !== 'number' || !Number.isInteger(entry.count) || entry.count < 1) return undefined
    if (typeof entry.digest !== 'string' || entry.digest === '') return undefined
    entries.push({ domain: entry.domain, label: entry.label, count: entry.count, digest: entry.digest })
  }
  return { entries, digest: digestDomainEntries(entries), update: record.update === true }
}

/** 按 name 码点排序（与官方技能目录同序）。 */
function sortByName(skills: readonly IndexedSkill[]): IndexedSkill[] {
  return [...skills].sort((left, right) => compareNames(left.name, right.name))
}

/** 码点序比较。 */
function compareNames(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}
