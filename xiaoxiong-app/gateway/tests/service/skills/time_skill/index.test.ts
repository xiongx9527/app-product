import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SkillContext } from '../../../../src/service/skills/types'
import { timeSkill, _detectTimeCommandKind } from '../../../../src/service/skills/time_skill/index'
import { clockI18n } from '../../../../src/service/skills/time_skill/i18n'

/** 时间相关测试一律固定时钟，避免"整点/非整点""真实日期漂移"导致 flaky。
 *  只 fake Date，不动 timer，确保 async 流程照常。Asia/Shanghai(UTC+8)：20:07→12:07Z。 */
function fixClock(utcIso: string): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(utcIso))
}
afterEach(() => vi.useRealTimers())

function makeCtx(): { ctx: SkillContext; spoken: string[] } {
  const spoken: string[] = []
  const ctx: SkillContext = {
    lang: 'zh-CN',
    timezone: 'Asia/Shanghai',
    deviceId: 'dev-1',
    data: {} as unknown as SkillContext['data'],
    memoryStore: undefined,
    agent: null,
    send: () => {},
    speak: async (t) => { spoken.push(t) },
    queueRemaining: () => 0,
  }
  return { ctx, spoken }
}

describe('time skill：意图识别（原 control/timeControl.ts）', () => {
  it('问时间 → time', () => {
    expect(_detectTimeCommandKind('现在几点')).toBe('time')
    expect(_detectTimeCommandKind('报时')).toBe('time')
  })
  it('问日期 → date', () => {
    expect(_detectTimeCommandKind('今天星期几')).toBe('date')
    expect(_detectTimeCommandKind('今天几号')).toBe('date')
  })
  it('时间+日期都问 → both', () => {
    expect(_detectTimeCommandKind('今天星期几点几点')).toBe('both')
  })
  it('非时间句 → null', () => {
    expect(_detectTimeCommandKind('播放音乐')).toBeNull()
    expect(_detectTimeCommandKind('时间都去哪了')).toBeNull()
  })
})

describe('clockI18n.now：时分格式（纯函数，不经 Date/Intl）', () => {
  it('中文：非整点 点X分 / 整点 点整', () => {
    expect(clockI18n['zh-CN'].now(20, 7)).toBe('现在是20点7分。')
    expect(clockI18n['zh-CN'].now(20, 0)).toBe('现在是20点整。')
  })
  it('英文：非整点 HH:MM / 整点 o’clock', () => {
    expect(clockI18n.en.now(20, 7)).toBe('It\'s 20:07.')
    expect(clockI18n.en.now(20, 0)).toBe('It\'s 20 o\'clock.')
  })
})

describe('time skill：onDirectCommand 执行', () => {
  it('非整点口播 点X分（固定 20:07）', async () => {
    fixClock('2026-11-29T12:07:00Z') // Asia/Shanghai 20:07
    const { ctx, spoken } = makeCtx()
    const skill = timeSkill.create(ctx)
    const r = await skill.onDirectCommand?.('现在几点')
    expect(r?.consumed).toBe(true)
    expect(spoken).toHaveLength(1)
    expect(spoken[0]).toBe('现在是20点7分。')
  })

  it('整点口播 点整（固定 20:00）—— 非整点断言不能覆盖的分支', async () => {
    fixClock('2026-11-29T12:00:00Z') // Asia/Shanghai 20:00 整点
    const { ctx, spoken } = makeCtx()
    const skill = timeSkill.create(ctx)
    const r = await skill.onDirectCommand?.('现在几点')
    expect(r?.consumed).toBe(true)
    expect(spoken).toHaveLength(1)
    expect(spoken[0]).toBe('现在是20点整。')
  })

  it('日期意图口播含 年月日/星期/农历（不依赖 Intl 中文 locale）', async () => {
    fixClock('2026-11-29T12:07:00Z') // 固定日期，避免真实日期漂移让农历/星期断言 flaky
    const { ctx, spoken } = makeCtx()
    const skill = timeSkill.create(ctx)
    const r = await skill.onDirectCommand?.('今天星期几')
    expect(r?.consumed).toBe(true)
    expect(spoken[0]).toContain('年')
    expect(spoken[0]).toContain('月')
    expect(spoken[0]).toContain('日')
    expect(spoken[0]).toContain('星期')
    expect(spoken[0]).toContain('农历')
    expect(spoken[0]).not.toMatch(/November|January|Monday/) // small-ICU fallback 坑
  })

  it('非时间句不消费，交后续 skill / LLM', async () => {
    const { ctx, spoken } = makeCtx()
    const skill = timeSkill.create(ctx)
    const r = await skill.onDirectCommand?.('随便聊聊')
    expect(r?.consumed).toBeFalsy()
    expect(spoken).toHaveLength(0)
  })
})
