/**
 * gate.ts 的聚焦测试：技能闸的匹配、去重与渲染。
 *
 * 判据：
 *  ① 工具匹配区分「前缀通配」与「精确」——`skill` 不许命中 `skill_index`
 *  ② 路径只认写入类工具，反斜杠统一，坏 JSON 不抛
 *  ③ 已加载技能从 `skill` 调用参数读出来（去重靠客观记录，不靠自觉）
 *  ④ 已加载的技能不再报——这是「闸」不变成噪音的关键
 *  ⑤ 无命中渲染成空串（空串 ⇒ 不注入）
 *  ⑥ 命中行带证据，可自证
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  collectActivity,
  extractWrittenPath,
  matchGateRules,
  matchToolPattern,
  renderGateLine,
} from '../lib/gate.js'

describe('技能闸 · 工具名匹配', () => {
  it('尾随 * 按前缀匹配', () => {
    assert.equal(matchToolPattern('cu_*', 'cu_screenshot'), true)
    assert.equal(matchToolPattern('cu_*', 'ops_bash'), false)
  })

  it('无 * 时精确匹配（skill 不许命中 skill_index）', () => {
    assert.equal(matchToolPattern('skill', 'skill_index'), false)
    assert.equal(matchToolPattern('skill', 'skill'), true)
  })
})

describe('技能闸 · 路径抽取', () => {
  it('只认写入类工具', () => {
    assert.equal(extractWrittenPath('read', '{"file_path":"self-plugins/a.ts"}'), undefined)
    assert.equal(extractWrittenPath('write', '{"file_path":"self-plugins/a.ts"}'), 'self-plugins/a.ts')
    assert.equal(extractWrittenPath('edit', '{"file_path":"self-plugins/a.ts"}'), 'self-plugins/a.ts')
  })

  it('反斜杠统一成正斜杠', () => {
    assert.equal(
      extractWrittenPath('edit', String.raw`{"file_path":"E:\\alice\\self-plugins\\x.ts"}`),
      'E:/alice/self-plugins/x.ts',
    )
  })

  it('坏 JSON 不抛，按无路径处理', () => {
    assert.equal(extractWrittenPath('write', '{"file_path":'), undefined)
    assert.equal(extractWrittenPath('write', 'null'), undefined)
  })

  it('三种路径字段名都认', () => {
    for (const key of ['file_path', 'filePath', 'path']) {
      assert.equal(extractWrittenPath('write', `{"${key}":"a/b.ts"}`), 'a/b.ts', key)
    }
  })
})

describe('技能闸 · 活动汇总', () => {
  it('已加载技能来自 skill 工具的调用参数', () => {
    const activity = collectActivity([
      { name: 'skill', arguments: '{"name":"plugin-authoring"}' },
      { name: 'ops_bash', arguments: '{}' },
    ])
    assert.deepEqual(activity.loadedSkills, ['plugin-authoring'])
  })

  it('工具名去重，最近的在前', () => {
    const activity = collectActivity([
      { name: 'read', arguments: '{}' },
      { name: 'write', arguments: '{}' },
      { name: 'read', arguments: '{}' },
    ])
    assert.deepEqual(activity.tools, ['read', 'write'])
  })

  it('skill 参数是坏 JSON 时只是没记到已加载，不抛', () => {
    const activity = collectActivity([{ name: 'skill', arguments: '{oops' }])
    assert.deepEqual(activity.loadedSkills, [])
  })
})

describe('技能闸 · 匹配', () => {
  it('命中未加载的技能并给出证据', () => {
    const hits = matchGateRules(collectActivity([{ name: 'cu_screenshot', arguments: '{}' }]))
    const gui = hits.find(hit => hit.skill === 'gui-automation')
    assert.ok(gui !== undefined)
    assert.equal(gui.evidence, 'cu_screenshot')
  })

  it('已加载 ⇒ 不再报（这条决定闸会不会变噪音）', () => {
    const activity = collectActivity([
      { name: 'skill', arguments: '{"name":"gui-automation"}' },
      { name: 'cu_screenshot', arguments: '{}' },
    ])
    assert.equal(matchGateRules(activity).some(hit => hit.skill === 'gui-automation'), false)
  })

  it('写 self-plugins 下的文件命中插件规则', () => {
    const activity = collectActivity([
      { name: 'write', arguments: '{"file_path":"E:/alice/self-plugins/x/src/index.ts"}' },
    ])
    assert.ok(matchGateRules(activity).some(hit => hit.skill === 'plugin-authoring'))
  })

  it('只读该目录不触发（read 不是信号）', () => {
    const activity = collectActivity([
      { name: 'read', arguments: '{"file_path":"E:/alice/self-plugins/x/src/index.ts"}' },
    ])
    assert.equal(matchGateRules(activity).some(hit => hit.skill === 'plugin-authoring'), false)
  })

  it('同一技能多条规则只报一次', () => {
    const hits = matchGateRules(
      collectActivity([
        { name: 'cu_click', arguments: '{}' },
        { name: 'browser_open', arguments: '{}' },
      ]),
      [
        { id: 'a', skill: 'gui-automation', label: '甲', tools: ['cu_*'] },
        { id: 'b', skill: 'gui-automation', label: '乙', tools: ['browser_*'] },
      ],
    )
    assert.equal(hits.filter(hit => hit.skill === 'gui-automation').length, 1)
  })
})

describe('技能闸 · 渲染', () => {
  it('无命中 ⇒ 空串（不注入）', () => {
    assert.equal(renderGateLine([]), '')
  })

  it('命中渲染带证据与技能名，且要求不默默跳过', () => {
    const line = renderGateLine([
      { ruleId: 'gui', skill: 'gui-automation', label: '你在驱动界面', evidence: 'cu_click' },
    ])
    assert.match(line, /cu_click/)
    assert.match(line, /gui-automation/)
    assert.match(line, /不要默默跳过|别默默跳过/)
  })

  it('带 domain 的命中同时在行里给出工具域（技能面 ↔ 工具面联动）', () => {
    const line = renderGateLine([
      {
        ruleId: 'gui',
        skill: 'gui-automation',
        label: '你在驱动界面',
        evidence: 'cu_click',
        domain: 'gui-automation',
      },
    ])
    assert.match(line, /toolface\(action="open", name="gui-automation"\)/)
  })

  it('无 domain 的命中不吐工具域提示（不制造空指令）', () => {
    const line = renderGateLine([{ ruleId: 'x', skill: 'y', label: '甲', evidence: 'z' }])
    assert.equal(line.includes('toolface'), false)
  })
})
