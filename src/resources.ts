/**
 * dsh-skill-router · 资源地图（纯函数，可离线单测）
 *
 * 职责边界（§5.34）：本文件不碰 ctx、不发请求、不写日志——只做「给定一个技能目录，
 * 产出它 `references/` 下有哪些资源、每份是干什么的」。
 *
 * ## 为什么需要它
 *
 * 技能正文（`SKILL.md`）是判据骨架，真正的细节在 `references/<id>/index.md`。
 * 实测本机技能库（2026-11-12）：30 份正文合计 97 KB，而 references 下
 * **224 个目录 / 329 份 .md / 3.0 MB** —— 既不能全进上下文，也不能没有地图。
 * 官方 `skill` 工具只给一句「base directory 在这，按需加载」，模型不知道该读哪份，
 * 于是只有两条路：凭正文记忆硬做（漏读），或 glob 之后逐个试（盲读）。
 * 本模块在加载时生成「参考索引」：每份一行 `id — 摘要`，摘要取自
 * `index.md` 的 `## 何时用` 第一条（缺失时退回 `# 标题`）。
 *
 * ## 与存储机制对称
 *
 * 存储侧把「31 条摊平目录」改成「11 域索引」；加载侧把「3 MB 无地图」改成
 * 「按技能列出参考索引」。同一条原则：**选择空间必须有边界**——
 * 先给「有哪几份」，再让调用方决定读哪份，而不是一次灌全文或什么都不给。
 *
 * ## 失败姿态
 *
 * 技能没有 `references/` 目录是**常态而非错误**（很多技能一页正文就够）。
 * 读不到就返回空数组，由渲染层自然退化成官方的单行提示——资源扫描永远
 * 不许阻断技能加载本身。
 *
 * @module dsh-skill-router/resources
 */

import { closeSync, openSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'

/** 一份 reference 资源的索引条目。 */
export interface SkillResourceEntry {
  /** `references/` 下的目录名——模型的读取入口是 `references/<id>/index.md`。 */
  readonly id: string
  /** 一句话摘要，已截断。 */
  readonly summary: string
}

/** 摘要上限（字符）。够表达「什么时候用它」，又不至于把索引变成正文。 */
export const RESOURCE_SUMMARY_MAX_LENGTH = 80

/** 单次加载最多列出的条目；超出部分折成一行「其余 N 份」。 */
export const RESOURCE_LIST_LIMIT = 15

/** 读 index.md 头部多少字节——`## 何时用` 几乎总在前几百字节内。 */
const HEAD_BYTES = 4096

/**
 * 扫描一个技能的 `references/` 目录，产出参考索引。
 * @param baseDir - 技能的 base directory（官方 `resourceBase.path`）。
 * @returns 按目录名排序的条目；目录不存在或不可读时为空数组（**不是错误**）。
 */
export function scanSkillResources(baseDir: string): readonly SkillResourceEntry[] {
  const root = join(baseDir, 'references')
  let ids: string[]
  try {
    ids = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch {
    // 没有 references/ 的技能是常态，这里不是失败路径。
    return []
  }
  const entries: SkillResourceEntry[] = []
  for (const id of ids) {
    entries.push({ id, summary: summarizeIndex(join(root, id, 'index.md')) })
  }
  return entries
}

/**
 * 取一份 `index.md` 的一句话摘要。
 * @param indexPath - `references/<id>/index.md` 的绝对路径。
 * @returns `## 何时用` 的第一条，其次 `# 标题`，都没有时给占位串。
 */
function summarizeIndex(indexPath: string): string {
  let head: string
  try {
    head = readHead(indexPath)
  } catch {
    return '（无 index.md）'
  }
  const whenUse = firstBulletAfterHeading(head, '何时用')
  if (whenUse !== undefined) return truncateSummary(whenUse)
  const title = /^#\s+(.+)$/m.exec(head)?.[1]
  return truncateSummary(title ?? '（无摘要）')
}

/**
 * 读文件头部若干字节。只为摘要服务，不读全文——
 * 224 份 index.md 全读一遍是几 MB 的无谓 IO。
 * @param path - 目标文件。
 * @returns 头部文本（UTF-8；截断处的多字节字符可能变成替换符，对摘要无影响）。
 */
function readHead(path: string): string {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(HEAD_BYTES)
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0)
    return buffer.subarray(0, read).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * 取某个二级标题下的第一条列表项。
 * @param text - markdown 文本。
 * @param heading - 标题里的关键字（如「何时用」），按包含匹配。
 * @returns 去掉 `- ` 前缀的条目文本；该节没有列表项时 `undefined`。
 */
export function firstBulletAfterHeading(text: string, heading: string): string | undefined {
  let inSection = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('## ')) {
      // 进入下一节还没找到 ⇒ 本节没有列表项，走标题兜底。
      if (inSection) return undefined
      inSection = line.includes(heading)
      continue
    }
    if (inSection && line.startsWith('- ')) {
      const bullet = line.slice(2).trim()
      if (bullet !== '') return bullet
    }
  }
  return undefined
}

/**
 * 规范化并截断摘要：压平空白、超长收尾用省略号。
 * @param value - 原始文本。
 * @param maxLength - 上限（字符）。
 * @returns 单行摘要。
 */
export function truncateSummary(
  value: string,
  maxLength: number = RESOURCE_SUMMARY_MAX_LENGTH,
): string {
  const normalized = value.replaceAll(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength - 1)}…`
}

/**
 * 渲染 `<skill_resources>` 段的正文行（不含标签本身）。
 * @param baseDir - 技能的 base directory。
 * @param entries - {@link scanSkillResources} 的结果。
 * @returns 若干行；无资源时只留官方那两句（保持与官方输出同构）。
 */
export function renderResourceLines(
  baseDir: string,
  entries: readonly SkillResourceEntry[],
): string[] {
  const lines = [
    `Base directory for this skill: ${baseDir}`,
    'Resolve relative paths mentioned by this skill against the base directory before using them.',
    'Load referenced resources only as needed.',
  ]
  if (entries.length === 0) return lines
  const shown = entries.slice(0, RESOURCE_LIST_LIMIT)
  const rest = entries.length - shown.length
  lines.push(
    `Reference index (${String(entries.length)} in this skill) — read \`references/<id>/index.md\` when the task matches:`,
  )
  for (const entry of shown) {
    lines.push(`- \`${entry.id}\`: ${entry.summary}`)
  }
  if (rest > 0) {
    lines.push(`- ... ${String(rest)} more; read the references directory to list them.`)
  }
  return lines
}
