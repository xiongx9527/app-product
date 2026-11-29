import type { WakeProvider } from '../types'

/**
 * App 唤醒实现：uni-app 原生插件桥接。
 *
 * 插件名 app-product-wake，暴露：
 *   start({ words }) / stop() / onWake(cb) / onError(cb)（唤醒）
 *   startPcm / stopPcm / onPcmFrame / onPcmError（实时 PCM 采集，见 core/audio/appCapture.ts）
 *
 * Android / iOS 各自实现，JS 侧只有这一套接口；小程序与鸿蒙不是目标端。
 * 插件还没落地时 isSupported() 返回 false，界面会提示“原生唤醒未就绪”，
 * 不影响按住说话。
 */

interface NativeWakeModule {
  start?(options: { words: string[]; lang?: string }): void
  stop?(): void
  /** 原生 KWS 命中回调：payload 形如 { word: '小熊小熊' }，也可能无参（旧基座） */
  onWake?(callback: (payload?: { word?: string } | string) => void): void
  onError?(callback: (payload: { message?: string } | string) => void): void
  /** KWS 就绪回调：payload { ready: boolean } / 布尔值 / JSON 字符串（桥接形态不定） */
  onReady?(callback: (payload: { ready?: boolean } | boolean | string) => void): void
  /** 待唤醒态上行静音（唤醒前不调 ASR）：iOS 实现，Android 可缺省 */
  setStandbyMuted?(muted: boolean): void
  /** 开口活动：检测到用户开口(rms超阈值)/静默时回调，用于说话压低播报+播放。iOS 实现。
   *  DCloud 桥接形态不定(boolean/number)，回调体做归一化。 */
  onVoiceActivity?(callback: (active: boolean | number) => void): void
}

/**
 * 解析原生 KWS 就绪回调的 payload，兼容桥接的各种形态：
 * boolean / number(1|0) / { ready } / JSON 字符串 `{"ready":true}` / 字符串 "true"。
 * 解析不出明确 false 时按「就绪」处理——原生只有在引擎可用时才会回调（失败另有 onError），
 * 宁可放行让用户能喊词，也不要因为 payload 形态异常把可用能力误判成不可用。
 */
function parseReadyPayload(payload: unknown): boolean {
  if (typeof payload === 'boolean') return payload
  if (typeof payload === 'number') return payload !== 0
  if (typeof payload === 'string') {
    const s = payload.trim()
    if (s === '' ) return true
    if (s === 'true' || s === '1') return true
    if (s === 'false' || s === '0') return false
    try {
      const obj = JSON.parse(s) as unknown
      if (typeof obj === 'boolean') return obj
      if (typeof obj === 'number') return obj !== 0
      if (obj && typeof obj === 'object' && 'ready' in (obj as Record<string, unknown>)) {
        return !!(obj as { ready?: unknown }).ready
      }
      return true
    } catch {
      return true
    }
  }
  if (payload && typeof payload === 'object' && 'ready' in (payload as Record<string, unknown>)) {
    return !!(payload as { ready?: unknown }).ready
  }
  // null/undefined/{} 等无法判定的形态：按就绪处理（见函数注释）
  return true
}

function wakeWordOf(payload?: { word?: string } | string): string | undefined {
  if (!payload) return undefined
  if (typeof payload === 'string') return payload || undefined
  return payload.word || undefined
}

function loadPlugin(): NativeWakeModule | null {
  if (typeof uni === 'undefined') return null
  const scope = uni as unknown as {
    requireNativePlugin?: (name: string) => unknown
  }
  if (typeof scope.requireNativePlugin !== 'function') return null
  try {
    return scope.requireNativePlugin('app-product-wake') as NativeWakeModule
  } catch {
    return null
  }
}

export function createNativeWakeProvider(
  wakeWords: readonly string[],
  options: { lang?: string; onVoiceActivity?: (active: boolean | number) => void } = {}
): WakeProvider {
  let plugin: NativeWakeModule | null = null
  let bound = false
  let running = false
  let wakeHandler: ((word?: string) => void) | null = null

  function resolvePlugin(): NativeWakeModule | null {
    if (!plugin) plugin = loadPlugin()
    return plugin
  }

  function bind(instance: NativeWakeModule): void {
    if (bound) return
    bound = true
    // 每个回调注册独立容错：DCloud 桥接下某个方法调用失败不应阻断其余绑定，
    // 更不能让 start() 因此跳过（KWS 引擎在原生侧，回调注册失败只影响事件接收）。
    try {
      instance.onWake?.((payload) => {
        if (running) wakeHandler?.(wakeWordOf(payload))
      })
    } catch (e) { console.warn('[wake] onWake 绑定失败', e) }
    try {
      instance.onError?.((payload) => {
        // 原生层错误只记录，不打断会话；界面会展示最近一条错误
        const message =
          typeof payload === 'string' ? payload : payload?.message ?? '原生唤醒异常'
        console.warn('[wake]', message)
      })
    } catch (e) { console.warn('[wake] onError 绑定失败', e) }
    // 【2026-11-28】开口活动回调必须与 onWake 注册在同一个原生实例上：
    // 之前在 appCapture 的另一个 requireNativePlugin 实例上注册，回调永远不来。
    try {
      instance.onVoiceActivity?.((active) => {
        // DCloud 桥接形态不定：旧基座传 boolean/number，iOS 修复后传 { active }。
        // 统一归一化，避免标量形态在部分基座下丢失导致媒体播放不压低。
        let on = false
        if (typeof active === 'boolean') on = active
        else if (typeof active === 'number') on = active === 1
        else if (active && typeof active === 'object') on = (active as { active?: boolean | number }).active === true
          || (active as { active?: boolean | number }).active === 1
        options.onVoiceActivity?.(on)
      })
    } catch (e) { console.warn('[wake] onVoiceActivity 绑定失败', e) }
  }

  return {
    name: '原生 KWS',

    isSupported() {
      // 插件存在即视为支持 KWS。app-product-wake 在 Android/iOS 都已补齐 start/onWake/stop。
      // 注意：DCloud weex 桥接暴露的方法用 `typeof instance.start === 'function'` 判断不可靠
      // （真机实测方法列表里有 start/onWake，但 typeof 不为 function），会导致 KWS 被误判为不支持、
      // 永不启动。安全兜底交给 start() 的 try/catch + useAssistant.enable() 的 catch，
      // 方法真缺失时也不会再卡死。
      return resolvePlugin() !== null
    },

    start(onWake, onError) {
      wakeHandler = onWake
      const instance = resolvePlugin()
      if (!instance) return
      try {
        bind(instance)
        if (running) return
        running = true
        instance.start?.({ words: [...wakeWords], lang: options.lang })
      } catch {
        running = false
        onError?.('原生唤醒启动失败')
      }
    },

    onReady(callback) {
      // 原生 KWS 异步加载完成/失败会回调；必须在 start() 之前绑定（原生侧也有"已 ready 立即兑现"保护）
      const instance = resolvePlugin()
      if (!instance?.onReady) return
      try {
        instance.onReady((payload) => {
          // 原生回调的 ready 经 DCloud 桥的形态不稳定：boolean、number(1/0)、{ready}、
          // 甚至 JSON 字符串（Android invokeAndKeepAlive(JSONObject) 实测会桥成字符串）。
          // 旧逻辑只认 boolean/object，字符串 `{"ready":true}` 取 .ready 得 undefined →
          // 误判 failed → 界面显示「语音唤醒不可用」、点球才动（真机 2026-11-22 复现）。
          callback(parseReadyPayload(payload), payload)
        })
      } catch (e) { console.warn('[wake] onReady 绑定失败', e) }
    },

    setStandbyMuted(muted: boolean) {
      // 待唤醒态把上行 PCM 置静音，避免采集音频被网关当用户输入（唤醒前不调 ASR）。
      // iOS 原生实现；Android 暂缺省（无该方法时静默跳过）。
      try {
        resolvePlugin()?.setStandbyMuted?.(muted)
      } catch (e) { console.warn('[wake] setStandbyMuted 失败', e) }
    },

    stop() {
      if (!running) return
      running = false
      try {
        resolvePlugin()?.stop?.()
      } catch {
        // 忽略重复停止
      }
    },
  }
}
