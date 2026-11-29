/**
 * 统一重试工具（2026-11-27）：把散落在 MCP 连接 / Skill 拉取 / session 重连里的
 * 「指数退避 + 日志」收敛到一处，并补上两个关键能力：
 *
 * 1. 连续失败递增：同一个 label 连续失败越多，基础退避越长（base × 2^连续失败数，封顶）。
 *    避免「一直失败还高频重试」把上游打爆、也省电省流量。
 * 2. 熔断：连续失败达到阈值（默认 5 次）后，熔断一段时间（默认 60s），期间直接失败、
 *    不再发请求。熔断到期后半开，允许一次尝试；成功则完全恢复，失败则继续熔断。
 *
 * 成功会清零连续失败数与熔断状态。所有状态按 label 隔离（MCP / SKILL 互不影响）。
 */
import { bargeDiag } from './diagLog'

interface State {
  /** 连续失败次数（成功清零） */
  failures: number
  /** 熔断截止时间戳（Date.now()），0=未熔断 */
  openUntil: number
}

const states = new Map<string, State>()

function stateOf(label: string): State {
  let s = states.get(label)
  if (!s) { s = { failures: 0, openUntil: 0 }; states.set(label, s) }
  return s
}

export interface RetryOptions {
  /** 日志标签（同时作为失败计数/熔断的 key），如 'MCP' / 'SKILL' */
  label: string
  /** 最大重试次数（不含首次），默认 2 */
  maxAttempts?: number
  /** 基础退避毫秒，默认 500 */
  baseMs?: number
  /** 单次退避上限毫秒，默认 5000 */
  maxMs?: number
  /** 熔断阈值：连续失败达到此数后熔断，默认 5；0=禁用熔断 */
  circuitThreshold?: number
  /** 熔断时长毫秒，默认 60000 */
  circuitMs?: number
}

export interface RetryOutcome<T> {
  value?: T
  error?: string
  /** 是否因熔断被跳过（未实际发请求） */
  skipped: boolean
  attempts: number
}

/**
 * 带退避/熔断的重试执行器。失败时返回 { error }，不抛异常（调用方自行降级）。
 * 用法：
 *   const r = await withRetry(() => fetchX(), { label: 'MCP', maxAttempts: 2 })
 *   if (r.error) return fallback
 *   use(r.value)
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions,
): Promise<RetryOutcome<T>> {
  const maxAttempts = Number.isInteger(opts.maxAttempts) && opts.maxAttempts! >= 0
    ? opts.maxAttempts! : 2
  const baseMs = Number.isFinite(opts.baseMs) && opts.baseMs! > 0 ? opts.baseMs! : 500
  const maxMs = Number.isFinite(opts.maxMs) && opts.maxMs! > 0 ? opts.maxMs! : 5000
  const circuitThreshold = Number.isInteger(opts.circuitThreshold) && opts.circuitThreshold! >= 0
    ? opts.circuitThreshold! : 5
  const circuitMs = Number.isFinite(opts.circuitMs) && opts.circuitMs! > 0 ? opts.circuitMs! : 60000
  const st = stateOf(opts.label)
  const now = Date.now()

  // 熔断中：直接跳过，不发请求
  if (st.openUntil > now) {
    bargeDiag(`RETRY-CIRCUIT-OPEN label=${opts.label} remain=${st.openUntil - now}ms failures=${st.failures}`)
    return { error: 'circuit-open', skipped: true, attempts: 0 }
  }
  // 半开：熔断已过期，允许一次尝试（failures 保留，失败会重新熔断）

  let attempts = 0
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    attempts = attempt + 1
    try {
      const value = await fn(attempt)
      if (st.failures > 0) bargeDiag(`RETRY-RECOVER label=${opts.label} afterFailures=${st.failures}`)
      st.failures = 0
      st.openUntil = 0
      return { value, skipped: false, attempts }
    } catch (e) {
      const err = (e as Error).message
      st.failures += 1
      if (circuitThreshold > 0 && st.failures >= circuitThreshold) {
        st.openUntil = Date.now() + circuitMs
        bargeDiag(`RETRY-CIRCUIT-TRIP label=${opts.label} failures=${st.failures} openFor=${circuitMs}ms err=${err}`)
        return { error: err, skipped: false, attempts }
      }
      if (attempt < maxAttempts) {
        // 连续失败越多，基础退避越大；单次退避封顶 maxMs。
        const base = Math.min(baseMs * 2 ** Math.min(st.failures - 1, 6), maxMs)
        const backoff = Math.min(base, maxMs)
        bargeDiag(`RETRY label=${opts.label} attempt=${attempt + 1}/${maxAttempts} failures=${st.failures} backoff=${backoff}ms err=${err}`)
        await new Promise((r) => setTimeout(r, backoff))
      } else {
        bargeDiag(`RETRY-FAIL label=${opts.label} attempts=${attempts} failures=${st.failures} err=${err}`)
        return { error: err, skipped: false, attempts }
      }
    }
  }
  return { error: 'unreachable', skipped: false, attempts }
}

/** 当前失败状态（诊断用） */
export function retryState(label: string): Readonly<State> {
  const s = stateOf(label)
  return { failures: s.failures, openUntil: s.openUntil }
}

/** 重置某 label 的状态（测试用） */
export function resetRetryState(label?: string): void {
  if (label) states.delete(label)
  else states.clear()
}
