/**
 * dsh-skill-router 离线单测（`node --test tests/`，跑 `lib/` 构建产物）
 *
 * 覆盖三类：
 * ① **纯函数层**（`lib/domains.js`）：域归属 / 守恒 / 摘要 / 截断 / 发布计划；
 * ② **布线层**（`lib/index.js` + 假 ctx）：工具注册、pre-step 去重、工具不可见不发布、异常隔离与侧车；
 * ③ **源码级合约**：回调确实经 `guarded()`、可见性判据不是恒真式（§5.24）。
 *
 * 纪律：**夹具不碰生产资产**（侧车一律写 os.tmpdir()；不读也不写 `.dsh`），
 * 会碰机器语料的用例撞不上就报 SKIP（不假绿）。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BUILTIN_DOMAINS,
  EMPTY_INDEX_DIGEST,
  OTHER_DOMAIN_ID,
  digestDomainEntries,
  domainOf,
  indexSkills,
  normalizeDomains,
  planIndexStep,
  readIndexSource,
  renderDomainListing,
  renderIndexMessage,
  renderIndexTombstone,
  resolveErrorLogPath,
  truncate,
  unknownDomainMessage,
} from '../lib/domains.js'
import { SKILL_INDEX_KIND, SKILL_INDEX_TOOL_NAME, SKILL_TOOL_NAME, appendErrorLine, apply } from '../lib/index.js'

const SKILLS_DIR = 'C:/Users/tr/.agents/skills'
const SOURCE_INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url))

/** 一次性的临时目录（含侧车落点），用完即删。 */
function tempDir() {
  return mkdtempSync(join(tmpdir(), 'skill-router-test-'))
}

/** 假会话：只需 seq / eventAt / surface.nodes（与 `SessionView` 同形）。 */
function fakeSession() {
  const events = []
  const nodes = []
  return {
    seq: 0,
    surface: { nodes },
    eventAt(seq) {
      return events[seq]
    },
    /** 模拟「本步被采纳的消息被引擎持久化」。 */
    commit(messages) {
      for (const message of messages) {
        events.push({ type: 'user/message', data: { source: message.source } })
        nodes.push(events.length - 1)
      }
      this.seq = events.length
      return this
    },
    reset() {
      events.length = 0
      nodes.length = 0
      this.seq = 0
      return this
    },
    /** 模拟压缩：历史还在，但表层看不见了。 */
    hideFromSurface() {
      nodes.length = 0
      return this
    },
  }
}

/** 假 ctx：只实现本插件用到的那几个面。 */
function fakeContext({ skills = [], toolVisible = true, snapshotThrows = false, complete = true } = {}) {
  const listeners = []
  const registered = []
  const ctx = {
    logger: () => ({ warn() {}, info() {}, error() {} }),
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
      get(dname, scope) {
        if (scope === undefined) return undefined
        if (!toolVisible) return undefined
        return registered.find(definition => definition.name === dname)
      },
    },
    skills: {
      async snapshot() {
        if (snapshotThrows) throw new Error('discovery exploded')
        return { skills, complete }
      },
      async list() {
        return skills
      },
      async get(sname) {
        return skills.find(skill => skill.name === sname)
      },
    },
    workingDirectory: { async ensure() { return '/ws' } },
  }
  return { ctx, listeners, registered }
}

/** 找 pre-step 监听器并驱动一拍。 */
async function step(hooks, { session, toolVisible = true } = {}) {
  const listener = hooks.listeners.find(entry => entry.event === 'agent/pre-step')
  assert.ok(listener !== undefined, 'agent/pre-step listener must be registered')
  const agent = { session }
  const decision = { kind: 'enter', messages: [] }
  const result = await listener.listener(
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
    async () => decision,
  )
  return { result, agent }
}

/** 索引消息计数（按 source.kind，与渲染文本无关）。 */
function indexMessages(messages) {
  return messages.filter(message => message.source?.kind === SKILL_INDEX_KIND)
}

/** 造一条技能 fixture。 */
function skill(name, description = `${name} 描述`, whenToUse) {
  return {
    name,
    description,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'runtime',
    provider: 'runtime',
    content: `${name} body`,
    ...whenToUse === undefined ? {} : { whenToUse },
  }
}

describe('纯函数层 · 域归属', () => {
  test('前缀 / 显式名 / 表序优先，且未匹配者落显式 other（不丢失）', () => {
    const domains = [
      { id: 'alpha', label: 'A', match: { prefixes: ['dsh-'] } },
      { id: 'beta', label: 'B', match: { names: ['dsh-shadowed'] } },
    ]
    // 前缀先于 names（表序在前者胜）——尸体样本：同名若被后表抢走，说明判定顺序漂了
    assert.equal(domainOf({ name: 'dsh-shadowed', description: '' }, domains), 'alpha')
    assert.equal(domainOf({ name: 'dsh-other', description: '' }, domains), 'alpha')
    assert.equal(domainOf({ name: 'unknown-skill', description: '' }, domains), OTHER_DOMAIN_ID)
  })

  test('尸体样本：一个语料里不存在的技能名必须出现在 other 桶里（总数守恒）', () => {
    const skills = [skill('dsh-plugin-pitfalls'), skill('this-skill-does-not-exist-zzz')]
    const index = indexSkills(skills)
    const other = index.buckets.find(bucket => bucket.id === OTHER_DOMAIN_ID)
    assert.ok(other !== undefined, 'other bucket must exist')
    assert.deepEqual(other.skills.map(entry => entry.name), ['this-skill-does-not-exist-z' + 'zz'])
    assert.equal(index.total, 2)
    assert.equal(index.buckets.reduce((sum, bucket) => sum + bucket.skills.length, 0), 2)
  })

  test('whenToUse 只作兜底：显式规则先赢，兜底命中才用（实测本机语料 0 命中）', () => {
    const domains = [
      { id: 'explicit', label: 'E', match: { names: ['some-skill'] } },
      { id: 'hinted', label: 'H', match: { keywords: ['telegram markdown'] } },
    ]
    assert.equal(domainOf({ name: 'some-skill', description: '', whenToUse: 'telegram markdown rules' }, domains), 'explicit')
    assert.equal(domainOf({ name: 'unmatched-skill', description: '', whenToUse: 'Telegram MarkdownV2 escaping' }, domains), 'hinted')
    assert.equal(domainOf({ name: 'unmatched-skill', description: '', whenToUse: '无关文本' }, domains), OTHER_DOMAIN_ID)
    assert.equal(domainOf({ name: 'unmatched-skill', description: '' }, domains), OTHER_DOMAIN_ID)
  })

  test('内置表覆盖：201 个真技能全部归属（撞不上语料则 SKIP，不假绿）', (t) => {
    if (!existsSync(SKILLS_DIR)) {
      t.skip(`本机没有 ${SKILLS_DIR}，跳过真语料覆盖检查`)
      return
    }
    const names = readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
    const index = indexSkills(names.map(name => skill(name)))
    const assigned = index.buckets.flatMap(bucket => bucket.skills.map(entry => entry.name))
    assert.equal(index.total, names.length)
    assert.equal(assigned.length, names.length, '每条技能恰好归属一个域')
    assert.deepEqual([...assigned].sort(), [...names].sort())
    for (const bucket of index.buckets) {
      assert.ok(bucket.skills.length > 0, `bucket ${bucket.id} must not be empty`)
    }
  })

  test('坏域表必须响亮（重复 id / 保留 id / 非 kebab / 空标签）', () => {
    assert.throws(() => normalizeDomains([{ id: 'a', label: 'A', match: {} }, { id: 'a', label: 'A2', match: {} }]), /duplicate/)
    assert.throws(() => normalizeDomains([{ id: 'other', label: 'X', match: {} }]), /reserved/)
    assert.throws(() => normalizeDomains([{ id: 'Bad_Id', label: 'X', match: {} }]), /kebab-case/)
    assert.throws(() => normalizeDomains([{ id: 'good', label: '   ', match: {} }]), /non-empty label/)
    assert.equal(normalizeDomains([]), BUILTIN_DOMAINS)
    assert.equal(normalizeDomains(undefined), BUILTIN_DOMAINS)
  })
})

describe('纯函数层 · 摘要 / 截断 / 渲染', () => {
  test('摘要对「成员」敏感：同计数改名必须换摘要（计数型判据的陷阱）', () => {
    const left = [{ domain: 'a', label: 'A', count: 2, digest: 'x' }]
    const right = [{ domain: 'a', label: 'A', count: 2, digest: 'y' }]
    assert.equal(digestDomainEntries(left), digestDomainEntries(left))
    assert.notEqual(digestDomainEntries(left), digestDomainEntries(right))
    assert.equal(digestDomainEntries([]), EMPTY_INDEX_DIGEST)
    // 真实路径：域内改名 ⇒ 域摘要变 ⇒ 总摘要变
    const before = indexSkills([skill('aaa'), skill('bbb')], [{ id: 'x', label: 'X', match: { prefixes: ['a'] } }])
    const after = indexSkills([skill('aaa'), skill('ccc')], [{ id: 'x', label: 'X', match: { prefixes: ['a'] } }])
    assert.equal(before.entries[0].count, after.entries[0].count)
    assert.notEqual(before.digest, after.digest)
  })

  test('截断：折叠空白、不超上限、上限过小响亮报错', () => {
    assert.equal(truncate('  a   b  ', 10), 'a b')
    const long = 'x'.repeat(400)
    const cut = truncate(long, 300)
    assert.equal(cut.length, 300)
    assert.ok(cut.endsWith('...'))
    assert.throws(() => truncate('abc', 3), /greater than or equal to 4/)
  })

  test('索引消息形如约定（含 each 域行与用法指引）', () => {
    const index = indexSkills([skill('dsh-skill-a'), skill('dsh-skill-b'), skill('loose-skill')])
    const text = renderIndexMessage(index)
    assert.ok(text.startsWith('<available_skills_index>'))
    assert.ok(text.endsWith('</available_skills_index>'))
    assert.match(text, /技能库 3 个，按域索引/)
    assert.match(text, /- dsh: 2 — /)
    assert.match(text, /- other: 1 — /)
    assert.match(text, /skill_index\(domain\)/)
    const updated = renderIndexMessage(index, { update: true })
    assert.match(updated, /本条取代此前所有索引/)
    assert.match(renderIndexTombstone(), /索引已停用/)
  })

  test('域清单：每行 `name — summary`，行数 = count（+1 行表头）', () => {
    const index = indexSkills([skill('dsh-skill-a', '一句话描述'), skill('dsh-skill-b')])
    const bucket = index.buckets[0]
    const text = renderDomainListing(bucket, 300)
    const lines = text.split('\n')
    assert.equal(lines.length, bucket.skills.length + 1)
    assert.match(lines[1], /^`dsh-skill-a` — 一句话描述$/)
  })

  test('未知域：报错文本必须列出全部合法域 id（不是空数组）', () => {
    const index = indexSkills([skill('dsh-skill-a'), skill('web-scrape')])
    const message = unknownDomainMessage(index, 'nope')
    assert.match(message, /unknown skill domain "nope"/)
    for (const bucket of index.buckets) assert.ok(message.includes(bucket.id), `missing ${bucket.id}`)
    assert.match(message, /valid domains \(2\)/)
  })

  test('侧车路径解析：绝对路径原样、相对路径挂 DSH_HOME（缺省 ~/.dsh）', () => {
    assert.equal(resolveErrorLogPath('E:/x/y.jsonl', {}, 'C:/home'), 'E:/x/y.jsonl')
    assert.equal(resolveErrorLogPath('y.jsonl', { DSH_HOME: 'E:\\alice\\.dsh\\' }, 'C:/home'), 'E:/alice/.dsh/y.jsonl')
    assert.equal(resolveErrorLogPath('y.jsonl', {}, 'C:/home'), 'C:/home/.dsh/y.jsonl')
  })
})

describe('纯函数层 · 发布计划（去重 / 可见性 / 完整性）', () => {
  const base = { toolVisible: true, snapshotComplete: true, digest: 'd1', bucketCount: 3, history: { published: false } }

  test('首次发布 append；同摘要（历史可见）不再发', () => {
    assert.equal(planIndexStep({ ...base }), 'append')
    assert.equal(planIndexStep({ ...base, history: { visibleDigest: 'd1', published: true } }), 'none')
  })

  test('本步批次里已有同摘要 ⇒ 不重复；陈旧副本 ⇒ replace；未采纳的陈旧副本 ⇒ remove', () => {
    assert.equal(planIndexStep({ ...base, existingDigest: 'd1' }), 'none')
    assert.equal(planIndexStep({ ...base, existingDigest: 'd0', history: { visibleDigest: 'd0', published: true } }), 'replace')
    assert.equal(planIndexStep({ ...base, existingDigest: 'd0', history: { visibleDigest: 'd1', published: true } }), 'remove')
  })

  test('快照不完整 ⇒ 什么都不动（保留 last-good）', () => {
    assert.equal(planIndexStep({ ...base, snapshotComplete: false }), 'none')
    assert.equal(planIndexStep({ ...base, snapshotComplete: false, existingDigest: 'd0' }), 'none')
  })

  test('尸体样本：工具不可见 ⇒ 从未发布过就什么都不发；已发布过才发墓碑', () => {
    const invisible = { toolVisible: false, snapshotComplete: true, digest: '', bucketCount: 0 }
    assert.equal(planIndexStep({ ...invisible, history: { published: false } }), 'none')
    assert.equal(
      planIndexStep({ ...invisible, digest: EMPTY_INDEX_DIGEST, history: { published: true, visibleDigest: 'd1' } }),
      'append',
    )
    // 已经发过墓碑 ⇒ 不再重复
    assert.equal(
      planIndexStep({ ...invisible, digest: EMPTY_INDEX_DIGEST, history: { published: true, visibleDigest: EMPTY_INDEX_DIGEST } }),
      'none',
    )
  })

  test('可见但一个技能都没有：首次不发布（避免开篇塞空索引）', () => {
    assert.equal(planIndexStep({ ...base, bucketCount: 0, digest: EMPTY_INDEX_DIGEST }), 'none')
  })
})

describe('布线层 · 工具注册与工具行为', () => {
  test('注册同名 skill 与 skill_index（同名才能触发官方自抑制）', () => {
    const { ctx, registered } = fakeContext()
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(tempDir(), 'err.jsonl') })
    assert.deepEqual(registered.map(definition => definition.name), [SKILL_TOOL_NAME, SKILL_INDEX_TOOL_NAME])
    assert.equal(SKILL_TOOL_NAME, 'skill')
  })

  test('enabled=false 时不注册任何工具（总开关真的关掉）', () => {
    const { ctx, registered, listeners } = fakeContext()
    apply(ctx, { enabled: false, skillLineMaxLength: 300, errorLogPath: join(tempDir(), 'err.jsonl') })
    assert.equal(registered.length, 0)
    assert.equal(listeners.length, 0)
  })

  test('skill 工具：命中返回正文；未知 / 非法名响亮报错', async () => {
    const skills = [skill('dsh-plugin-pitfalls', '陷阱手册')]
    const { ctx, registered } = fakeContext({ skills })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(tempDir(), 'err.jsonl') })
    const tool = registered.find(definition => definition.name === SKILL_TOOL_NAME)
    const exec = { agent: { session: fakeSession() }, signal: new AbortController().signal }
    const value = await tool.execute({ name: 'dsh-plugin-pitfalls' }, exec)
    assert.equal(value.name, 'dsh-plugin-pitfalls')
    assert.equal(value.content, 'dsh-plugin-pitfalls body')
    await assert.rejects(() => tool.execute({ name: 'nope-skill' }, exec), /unknown or no longer available/)
    await assert.rejects(() => tool.execute({ name: 'Bad Name' }, exec), /invalid skill name/)
  })

  test('skill_index 工具：已知域给清单；未知域抛错并列出全部合法域', async () => {
    const skills = [skill('dsh-plugin-pitfalls', '陷阱手册'), skill('dsh-host-repair', '宿主修复'), skill('loose-one')]
    const { ctx, registered } = fakeContext({ skills })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(tempDir(), 'err.jsonl') })
    const tool = registered.find(definition => definition.name === SKILL_INDEX_TOOL_NAME)
    const exec = { agent: { session: fakeSession() }, signal: new AbortController().signal }
    const value = await tool.execute({ domain: 'dsh' }, exec)
    assert.equal(value.domain, 'dsh')
    assert.equal(value.count, 2)
    assert.match(value.text, /`dsh-plugin-pitfalls` — 陷阱手册/)
    // 尸体样本：未知域 ⇒ 不是空数组，而是带合法域清单的错误
    await assert.rejects(
      () => tool.execute({ domain: 'nope' }, exec),
      (error) => {
        assert.match(error.message, /unknown skill domain "nope"/)
        assert.match(error.message, /-?\s*dsh/) // 列出了合法域 id
        return true
      },
    )
  })

  test('skill_index 在发现不完整时响亮报错（不发半份索引）', async () => {
    const { ctx, registered } = fakeContext({ skills: [skill('dsh-x')], complete: false })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(tempDir(), 'err.jsonl') })
    const tool = registered.find(definition => definition.name === SKILL_INDEX_TOOL_NAME)
    await assert.rejects(
      () => tool.execute({ domain: 'dsh' }, { agent: { session: fakeSession() }, signal: new AbortController().signal }),
      /discovery is incomplete/,
    )
  })

  test('两个工具的 render 都产出文本块（模型看到的是文本，不是 JSON）', async () => {
    const skills = [skill('dsh-x', '一句话')]
    const { ctx, registered } = fakeContext({ skills })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(tempDir(), 'err.jsonl') })
    const exec = { agent: { session: fakeSession() }, signal: new AbortController().signal }
    const skillTool = registered.find(definition => definition.name === SKILL_TOOL_NAME)
    const indexTool = registered.find(definition => definition.name === SKILL_INDEX_TOOL_NAME)
    const skillBlocks = skillTool.output.render({ name: 'dsh-x' }, await skillTool.execute({ name: 'dsh-x' }, exec))
    assert.equal(skillBlocks[0].type, 'text')
    assert.match(skillBlocks[0].text, /dsh-x body/)
    const indexValue = await indexTool.execute({ domain: 'dsh' }, exec)
    const indexBlocks = indexTool.output.render({ domain: 'dsh' }, indexValue)
    assert.equal(indexBlocks[0].type, 'text')
    assert.match(indexBlocks[0].text, /`dsh-x` — 一句话/)
  })
})

describe('布线层 · 索引消息 source 契约', () => {
  test('source 可回读：entries 摘要与 source.digest 自洽（下游不必重解析渲染文本）', async () => {
    const dir = tempDir()
    const { ctx, listeners } = fakeContext({ skills: [skill('dsh-a'), skill('plugin-b'), skill('loose-c')] })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const session = fakeSession()
    const { result } = await step({ listeners }, { session })
    const message = indexMessages(result.messages)[0]
    assert.equal(message.source.form, 'catalog')
    assert.equal(message.source.entries.length, 3)
    const reread = readIndexSource(message.source)
    assert.ok(reread !== undefined)
    assert.equal(reread.digest, message.source.digest)
    assert.equal(reread.digest, digestDomainEntries(message.source.entries))
    // 形状坏的记录当「不是本插件的索引」处理，绝不抛
    assert.equal(readIndexSource({ kind: SKILL_INDEX_KIND, entries: 'nope' }), undefined)
    assert.equal(readIndexSource({ kind: 'skill-catalog', entries: [] }), undefined)
    assert.equal(readIndexSource(undefined), undefined)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('布线层 · pre-step 索引（去重 / 不可见 / 异常隔离）', () => {
  test('两步同 digest ⇒ 只发一次（断言消息条数）', async () => {
    const dir = tempDir()
    const { ctx, listeners } = fakeContext({ skills: [skill('dsh-a'), skill('web-b')] })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const session = fakeSession()

    const first = await step({ listeners }, { session })
    assert.equal(indexMessages(first.result.messages).length, 1)
    assert.equal(first.result.messages[0].source.kind, SKILL_INDEX_KIND)
    assert.match(first.result.messages[0].content[0].text, /技能库 2 个，按域索引/)
    assert.equal(first.result.messages[0].source.update, undefined, '首次发布不得带 update 标记')
    session.commit(first.result.messages)

    const second = await step({ listeners }, { session })
    assert.equal(indexMessages(second.result.messages).length, 0, '同 digest 不得重发')
    assert.equal(session.surface.nodes.length, 1, '历史里只有一条索引消息')

    // 技能库变了 ⇒ 必须重发（且带 update 标记）
    const changed = fakeContext({ skills: [skill('dsh-a'), skill('web-b'), skill('data-c')] })
    apply(changed.ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const third = await step({ listeners: changed.listeners }, { session })
    assert.equal(indexMessages(third.result.messages).length, 1)
    assert.equal(third.result.messages[0].source.update, true)
    assert.match(third.result.messages[0].content[0].text, /技能库 3 个/)
    session.commit(third.result.messages)

    const fourth = await step({ listeners: changed.listeners }, { session })
    assert.equal(indexMessages(fourth.result.messages).length, 0, '变更后同样只发一次')
    rmSync(dir, { recursive: true, force: true })
  })

  test('索引被压缩隐藏后重新发布（可见性判据真的在生效）', async () => {
    const dir = tempDir()
    const { ctx, listeners } = fakeContext({ skills: [skill('dsh-a')] })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const session = fakeSession()
    const first = await step({ listeners }, { session })
    session.commit(first.result.messages)
    session.hideFromSurface()

    const republished = await step({ listeners }, { session })
    assert.equal(indexMessages(republished.result.messages).length, 1, '表层看不见 ⇒ 必须补发')
    assert.equal(republished.result.messages[0].source.update, true)
    rmSync(dir, { recursive: true, force: true })
  })

  test('尸体样本：工具不可见 ⇒ 一条索引都不发（照抄官方 shadow 尸体测试思路）', async () => {
    const dir = tempDir()
    const { ctx, listeners } = fakeContext({ skills: [skill('dsh-a'), skill('dsh-b')], toolVisible: false })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const session = fakeSession()
    const decision = await step({ listeners }, { session })
    assert.equal(decision.result.messages.length, 0, '不可见时不得注入索引')
    assert.equal(session.surface.nodes.length, 0)
    rmSync(dir, { recursive: true, force: true })
  })

  test('先发布过、之后工具不可见 ⇒ 发一条墓碑取代（不留过期索引）', async () => {
    const dir = tempDir()
    const visibleRun = fakeContext({ skills: [skill('dsh-a')] })
    apply(visibleRun.ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const session = fakeSession()
    const first = await step({ listeners: visibleRun.listeners }, { session })
    session.commit(first.result.messages)

    const hiddenRun = fakeContext({ skills: [skill('dsh-a')], toolVisible: false })
    apply(hiddenRun.ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const second = await step({ listeners: hiddenRun.listeners }, { session })
    const tombstones = indexMessages(second.result.messages)
    assert.equal(tombstones.length, 1)
    assert.match(tombstones[0].content[0].text, /索引已停用/)
    rmSync(dir, { recursive: true, force: true })
  })

  test('§5.24 逃逸异常隔离：发现炸了也不杀宿主，原样放行 + 侧车留一行', async () => {
    const dir = tempDir()
    const errorLog = join(dir, 'nested', 'skill-router-error.jsonl')
    const { ctx, listeners } = fakeContext({ snapshotThrows: true })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: errorLog })
    const session = fakeSession()
    const decision = await step({ listeners }, { session }) // 不得抛
    assert.equal(decision.result.kind, 'enter')
    assert.equal(decision.result.messages.length, 0)
    assert.ok(existsSync(errorLog), '侧车必须留证')
    const line = readFileSync(errorLog, 'utf8').trim()
    assert.match(line, /"mech":"skill-router"/)
    assert.match(line, /discovery exploded/)
    rmSync(dir, { recursive: true, force: true })
  })

  test('观测不反噬：侧车写不进去只返回 false，绝不抛', () => {
    const dir = tempDir()
    assert.equal(appendErrorLine(dir, 'x\n'), false)
    assert.equal(appendErrorLine(join(dir, 'ok.jsonl'), 'x\n'), true)
    rmSync(dir, { recursive: true, force: true })
  })

  test('拒收决策原样透传（不越权把 reject 改成 enter）', async () => {
    const dir = tempDir()
    const { ctx, listeners } = fakeContext({ skills: [skill('dsh-a')] })
    apply(ctx, { enabled: true, skillLineMaxLength: 300, errorLogPath: join(dir, 'err.jsonl') })
    const listener = listeners.find(entry => entry.event === 'agent/pre-step')
    const result = await listener.listener(
      { agent: { session: fakeSession() }, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'reject' }),
    )
    assert.deepEqual(result, { kind: 'reject' })
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('源码级合约（§5.24 / 交棒判据）', () => {
  const source = readFileSync(SOURCE_INDEX, 'utf8')

  test('pre-step 监听器经 guarded()（逃逸异常会杀死宿主）', () => {
    assert.ok(source.includes("ctx.on('agent/pre-step'"), 'pre-step listener must be registered')
    assert.ok(source.includes("guarded('agent/pre-step'"), 'pre-step body must be wrapped by guarded()')
    assert.match(source, /const guarded = async <T>\(where: string, task: \(\) => Promise<T>, fallback: T\)/)
  })

  test('可见性判据不是恒真式（必须与注册的定义做身份比较）', () => {
    assert.ok(
      source.includes('ctx.tools.get(SKILL_TOOL_NAME, agent) === skillTool'),
      'toolVisible must compare the resolved definition with our own registration',
    )
  })

  test('索引 source.kind 是本插件自有的，且 declareModule 进 MessageSourceMap（模型可见 ⟺ 已记录）', () => {
    assert.ok(!source.includes("kind: 'skill-catalog'"), 'must not reuse the official skill-catalog kind')
    assert.match(source, /interface SkillIndexSource \{[\s\S]*kind: 'skill-domain-index'/)
    assert.match(source, /declare module '@deepseek-ai\/dsh-llm' \{[\s\S]*MessageSourceMap[\s\S]*'skill-domain-index': SkillIndexSource/)
  })
})
