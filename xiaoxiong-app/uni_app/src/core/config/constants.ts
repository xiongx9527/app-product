/** 语言可配置，默认中文 */
export const DEFAULT_LANGUAGE = 'zh-CN'

/** 时区可配置，默认东 8 区（中国标准时间） */
export const DEFAULT_TIMEZONE = 'Asia/Shanghai'

/**
 * 常用时区选项；值用 IANA 名，展示文案走 i18n（label 由页面按当前语言翻译）。
 * 默认且置顶东 8 区，其余按 UTC 偏移升序排列。
 */
export const TIMEZONE_OPTIONS: Array<{ value: string; i18nKey: string }> = [
  { value: 'Asia/Shanghai', i18nKey: 'settings.timezone.shanghai' },
  { value: 'Asia/Tokyo', i18nKey: 'settings.timezone.tokyo' },
  { value: 'Asia/Singapore', i18nKey: 'settings.timezone.singapore' },
  { value: 'Europe/London', i18nKey: 'settings.timezone.london' },
  { value: 'America/New_York', i18nKey: 'settings.timezone.newyork' },
  { value: 'America/Los_Angeles', i18nKey: 'settings.timezone.losangeles' },
  { value: 'UTC', i18nKey: 'settings.timezone.utc' },
]

/** 当前字幕（悬浮小圆当前句 / 字幕面板高亮行）字号档位 px；设置页按档位选，脏值收敛 */
export const SUBTITLE_FONT_SIZE_OPTIONS = [14, 18, 22, 26] as const
export const DEFAULT_SUBTITLE_FONT_SIZE = 18
/** 当前字幕颜色预设：只允许这几个 hex，避免自由输入写出非法样式；默认白色 */
export const SUBTITLE_COLOR_OPTIONS = ['#ffffff', '#6c8cff', '#5cd6b2', '#ffb38a', '#ff8ab5'] as const
export const DEFAULT_SUBTITLE_COLOR = '#ffffff'

/** 设置页「定时检查」间隔档位（毫秒）；默认 30s。脏值收敛到合法档位。 */
export const AUTO_CHECK_INTERVAL_OPTIONS = [10_000, 30_000, 60_000, 120_000] as const
export const DEFAULT_AUTO_CHECK_MS = 30_000

/**
 * duck 强度档位（2026-11-24）：三种 duck 共用一个强度。
 * 值是"压低后保留的音量的百分比"（0-100），传给原生 setDuckConfig。
 * 播报 duck 播放（TTS 说话时压背景媒体）不受开关控制、只受此强度控制，永远生效；
 * 中断前 duck（检测人声开口压播报/媒体给 KWS 让路）受 interruptDuck 开关 + 此强度控制。
 */
export const DUCK_LEVEL_OPTIONS = ['light', 'medium', 'heavy'] as const
export type DuckLevel = (typeof DUCK_LEVEL_OPTIONS)[number]
/** 各档位压低后保留的音量百分比（0-100），原生/媒体 duck 共用。 */
export const DUCK_LEVEL_PERCENT: Record<DuckLevel, number> = {
  light: 50,
  medium: 35,
  heavy: 20,
}
export const DEFAULT_DUCK_LEVEL: DuckLevel = 'medium'

/**
 * 【2026-11-28】唤醒检测灵敏度档位：控制播报期"检测人声开口压低播报给 KWS 让路"的
 * 能量门槛（rms）。灵敏度越高门槛越低、轻声也能触发 duck 让 KWS 听清唤醒词。
 * 档位是真相源（设置页可选），下发到原生时转成具体阈值数值——代码不硬编码阈值。
 */
export const DUCK_SENSITIVITY_OPTIONS = ['high', 'medium', 'low'] as const
export type DuckSensitivity = (typeof DUCK_SENSITIVITY_OPTIONS)[number]
/** 各灵敏度对应的 rms 检测门槛（2026-11-29 真机 VOICE-PROBE 铁证标定）：
 *  VPIO 系统 AEC 常开后，播报回声被消掉、播报期麦克风底噪实测 0.0000~0.0049；
 *  真人说话（非播报期）rms 0.046~0.062。旧阈值 0.003/0.005/0.008 落在底噪里，
 *  导致播报自己的残留回声就能触发 duck → 音量 0.70↔0.175 自激振荡（"自己压低自己"）。
 *  故上移到 0.010/0.016/0.025：底噪不触发、真人说话仍能触发。
 *  存量用户存的是档位名，改映射即生效，无需改配置。 */
export const DUCK_SENSITIVITY_RMS: Record<DuckSensitivity, number> = {
  high: 0.010,
  medium: 0.016,
  low: 0.025,
}
export const DEFAULT_DUCK_SENSITIVITY: DuckSensitivity = 'high'
/** duck 检测到人声后保持压低的时间（毫秒），配置化；默认 800ms。 */
export const DEFAULT_DUCK_RELEASE_MS = 800

/** 把任意输入收敛到列表里的合法时区，非法或缺省回退东 8 区 */
export function normalizeTimezone(value: unknown): string {
  const raw = String(value ?? '').trim()
  if ((TIMEZONE_OPTIONS as Array<{ value: string }>).some((o) => o.value === raw)) {
    return raw
  }
  return DEFAULT_TIMEZONE
}

/** 网关默认主机与端口：仅当构建期未注入 VITE_GATEWAY_WS_URL 时回退。
 * 真正的地址来源统一为 VITE_GATEWAY_WS_URL（由 dev 脚本按后端 PORT 注入 / .env 配置）；
 * 这里的默认值刻意与后端 config.ts 的 PORT 默认（8787）对齐，仅作兜底、不要当业务常量依赖。 */
export const DEFAULT_GATEWAY_HOST = '127.0.0.1'
export const DEFAULT_GATEWAY_PORT = 8787
export const DEFAULT_GATEWAY_WS_URL = `ws://${DEFAULT_GATEWAY_HOST}:${DEFAULT_GATEWAY_PORT}/ws`

/**
 * 固定对接的 MCP 服务：地址沿用「服务设置」里的语音服务地址（协议/host/端口），
 * 只拼下面这段固定路径。app 不提供手动添加 MCP server 的入口，内部只下发这一个。
 * model-proxy 对外同时支持 /mcp/sse（SSE）与 /mcp/（Streamable HTTP）。
 * 选 Streamable HTTP：单端点 POST，无需 SSE 长连接。真机实测 SSE 长连接在设备端
 * 经公网（花生壳）迟迟收不到 endpoint 事件，5s 内必超时导致 MCP 工具一个都注册不上；
 * 同一网络下 Streamable HTTP 的 initialize+tools/list 只要 0.3s（/api/mcp/tools 同路径）。
 */
export const MCP_ENDPOINT_PATH = '/mcp/'
/** SSE 传输的握手路径（设置页把传输协议切成 SSE 时使用；与 MCP_ENDPOINT_PATH 二选一） */
export const MCP_SSE_ENDPOINT_PATH = '/mcp/sse'
/** 固定 MCP server 的显示名（下发网关仅作标识，不影响工具名） */
export const MCP_SERVER_NAME = 'model-proxy'

export const SUPPORTED_LANGUAGES = ['zh-CN', 'en-US'] as const
export type AppLanguage = (typeof SUPPORTED_LANGUAGES)[number]

/** 语言名用各自母语展示，不随界面语言翻译 */
export const LANGUAGE_OPTIONS: Array<{ label: string; value: AppLanguage }> = [
  { label: '中文（简体）', value: 'zh-CN' },
  { label: 'English', value: 'en-US' },
]

/** 把系统语言、旧配置等任意输入收敛到支持的语言 */
export function normalizeLanguage(value: unknown): AppLanguage {
  const raw = String(value ?? '').trim()
  if ((SUPPORTED_LANGUAGES as readonly string[]).includes(raw)) {
    return raw as AppLanguage
  }
  const lower = raw.toLowerCase()
  if (lower.startsWith('zh')) return 'zh-CN'
  if (lower.startsWith('en')) return 'en-US'
  return DEFAULT_LANGUAGE
}

/** 首次启动跟随系统语言；取不到就中文 */
export function detectLanguage(): AppLanguage {
  try {
    const scope = globalThis as unknown as {
      uni?: {
        getSystemInfoSync?: () => { language?: string; locale?: string }
      }
    }
    const info = scope.uni?.getSystemInfoSync?.()
    const candidate = info?.language ?? info?.locale
    if (candidate) return normalizeLanguage(candidate)
  } catch {
    // 系统信息不可用时用默认语言
  }
  return DEFAULT_LANGUAGE
}
