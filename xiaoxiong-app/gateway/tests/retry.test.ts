import { describe, it, expect, beforeEach } from 'vitest'
import { withRetry, retryState, resetRetryState } from '../src/retry'

describe('统一重试工具 withRetry', () => {
  beforeEach(() => resetRetryState())

  it('成功时不重试，且清零失败计数', async () => {
    let calls = 0
    const r = await withRetry(async () => { calls++; return 'ok' }, { label: 'T1' })
    expect(r.value).toBe('ok')
    expect(r.attempts).toBe(1)
    expect(r.skipped).toBe(false)
    expect(calls).toBe(1)
    expect(retryState('T1').failures).toBe(0)
  })

  it('首次失败后重试成功', async () => {
    let calls = 0
    const r = await withRetry(async () => {
      calls++
      if (calls === 1) throw new Error('flaky')
      return 'ok'
    }, { label: 'T2', baseMs: 1 })
    expect(r.value).toBe('ok')
    expect(r.attempts).toBe(2)
    expect(retryState('T2').failures).toBe(0) // 成功清零
  })

  it('全部失败返回 error，不抛异常', async () => {
    const r = await withRetry(async () => { throw new Error('always fail') }, { label: 'T3', baseMs: 1, maxAttempts: 2 })
    expect(r.error).toBe('always fail')
    expect(r.attempts).toBe(3)
    expect(retryState('T3').failures).toBe(3)
  })

  it('连续失败达阈值后熔断，跳过后续请求', async () => {
    let calls = 0
    const opts = { label: 'T4', baseMs: 1, maxAttempts: 0, circuitThreshold: 2, circuitMs: 60000 }
    // 前两次失败触发熔断
    await withRetry(async () => { calls++; throw new Error('fail') }, opts)
    await withRetry(async () => { calls++; throw new Error('fail') }, opts)
    expect(retryState('T4').failures).toBe(2)
    expect(retryState('T4').openUntil).toBeGreaterThan(Date.now())
    // 熔断中：直接跳过，不发请求
    const r = await withRetry(async () => { calls++; return 'ok' }, opts)
    expect(r.skipped).toBe(true)
    expect(r.error).toBe('circuit-open')
    expect(calls).toBe(2) // 没有第三次请求
  })

  it('熔断到期后半开，成功则完全恢复', async () => {
    const opts = { label: 'T5', baseMs: 1, maxAttempts: 0, circuitThreshold: 1, circuitMs: 1 }
    await withRetry(async () => { throw new Error('fail') }, opts)
    expect(retryState('T5').openUntil).toBeGreaterThan(0)
    await new Promise((r) => setTimeout(r, 5))
    const r = await withRetry(async () => 'ok', opts)
    expect(r.value).toBe('ok')
    expect(retryState('T5').failures).toBe(0)
    expect(retryState('T5').openUntil).toBe(0)
  })

  it('maxAttempts=0 表示不重试（只执行一次）', async () => {
    let calls = 0
    const r = await withRetry(async () => { calls++; throw new Error('x') }, { label: 'T6', maxAttempts: 0 })
    expect(r.attempts).toBe(1)
    expect(calls).toBe(1)
  })
})
