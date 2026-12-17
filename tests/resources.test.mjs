/**
 * resources.ts 的聚焦测试：资源地图的解析、截断与渲染退化。
 *
 * 判据（每条都可证伪）：
 *  ① 摘要是「## 何时用」的第一条，不是标题、不是正文首段
 *  ② 该节缺失 ⇒ 退回 `# 标题`
 *  ③ 该节存在但没有列表项 ⇒ 也退回标题（不能返回空串）
 *  ④ 没有 references/ 目录 ⇒ 空数组，**不抛**（这是常态不是错误）
 *  ⑤ 空条目渲染时退化成官方那三句，不多吐一行空索引
 *  ⑥ 超上限只列 15 条 + 一行「其余 N 份」
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  RESOURCE_LIST_LIMIT,
  firstBulletAfterHeading,
  renderResourceLines,
  scanSkillResources,
  truncateSummary,
} from '../lib/resources.js'

/** 造一个带若干 references 的临时技能目录。 */
function makeSkill(files) {
  const base = mkdtempSync(join(tmpdir(), 'skill-router-res-'))
  for (const [id, body] of Object.entries(files)) {
    const dir = join(base, 'references', id)
    mkdirSync(dir, { recursive: true })
    if (body !== null) writeFileSync(join(dir, 'index.md'), body, 'utf8')
  }
  return base
}

describe('资源地图 · 摘要来源', () => {
  it('取「## 何时用」的第一条列表项，而不是标题', () => {
    const base = makeSkill({
      alpha: '# alpha\n\n## 何时用\n\n- 交付前准备说「完成」时\n- 第二条不该被取\n\n## 手法\n\n- 无关\n',
    })
    const [entry] = scanSkillResources(base)
    assert.equal(entry.id, 'alpha')
    assert.equal(entry.summary, '交付前准备说「完成」时')
  })

  it('没有「何时用」⇒ 退回 `# 标题`', () => {
    const base = makeSkill({ beta: '# beta 标题\n\n正文随便写\n' })
    assert.equal(scanSkillResources(base)[0].summary, 'beta 标题')
  })

  it('有「何时用」但该节没有列表项 ⇒ 仍退回标题（不返回空串）', () => {
    const base = makeSkill({ gamma: '# gamma 标题\n\n## 何时用\n\n直接一段话没有列表\n' })
    assert.equal(scanSkillResources(base)[0].summary, 'gamma 标题')
  })

  it('index.md 缺失 ⇒ 给占位串而不是抛', () => {
    const base = makeSkill({ delta: null })
    assert.equal(scanSkillResources(base)[0].summary, '（无 index.md）')
  })

  it('条目按 id 排序（同一技能每次加载顺序稳定）', () => {
    const base = makeSkill({
      zulu: '# z\n',
      alpha: '# a\n',
      mike: '# m\n',
    })
    assert.deepEqual(scanSkillResources(base).map(e => e.id), ['alpha', 'mike', 'zulu'])
  })
})

describe('资源地图 · 退化姿态', () => {
  it('没有 references/ 目录 ⇒ 空数组，不抛', () => {
    const base = mkdtempSync(join(tmpdir(), 'skill-router-bare-'))
    assert.deepEqual(scanSkillResources(base), [])
  })

  it('不存在的目录 ⇒ 空数组，不抛', () => {
    assert.deepEqual(scanSkillResources(join(tmpdir(), 'definitely-not-here-9f3a')), [])
  })

  it('空条目时渲染只留官方那三句（不吐空索引头）', () => {
    const lines = renderResourceLines('/base', [])
    assert.equal(lines.length, 3)
    assert.match(lines[0], /^Base directory for this skill: /)
    assert.ok(lines.every(line => !line.includes('Reference index')))
  })
})

describe('资源地图 · 渲染与上限', () => {
  it('有资源时输出索引头 + 每份一行', () => {
    const entries = [
      { id: 'alpha', summary: '甲' },
      { id: 'beta', summary: '乙' },
    ]
    const lines = renderResourceLines('/base', entries)
    assert.match(lines[3], /Reference index \(2 in this skill\)/)
    assert.equal(lines[4], '- `alpha`: 甲')
    assert.equal(lines[5], '- `beta`: 乙')
    assert.equal(lines.length, 6)
  })

  it(`超过 ${RESOURCE_LIST_LIMIT} 份时只列前 ${RESOURCE_LIST_LIMIT} 条 + 其余一行`, () => {
    const entries = Array.from({ length: RESOURCE_LIST_LIMIT + 4 }, (_, i) => ({
      id: `ref-${String(i).padStart(2, '0')}`,
      summary: `第 ${String(i)} 份`,
    }))
    const lines = renderResourceLines('/base', entries)
    const listed = lines.filter(line => line.startsWith('- `'))
    assert.equal(listed.length, RESOURCE_LIST_LIMIT)
    assert.match(lines.at(-1), /\.\.\. 4 more/)
  })
})

describe('资源地图 · 纯函数边界', () => {
  it('firstBulletAfterHeading 在无该节时返回 undefined', () => {
    assert.equal(firstBulletAfterHeading('# x\n\n## 别的\n\n- 无关\n', '何时用'), undefined)
  })

  it('firstBulletAfterHeading 只取本节内的列表项（不越到下一节）', () => {
    const text = '# x\n\n## 何时用\n\n## 手法\n\n- 越界项\n'
    assert.equal(firstBulletAfterHeading(text, '何时用'), undefined)
  })

  it('truncateSummary 压平空白并截断', () => {
    assert.equal(truncateSummary('  多个   空白\n换行 '), '多个 空白 换行')
    const long = 'x'.repeat(200)
    const out = truncateSummary(long, 10)
    assert.equal(out.length, 10)
    assert.ok(out.endsWith('…'))
  })
})
