/**
 * 网关 ↔ 客户端的 WebSocket 语音协议类型。
 * 与仓库根目录 contracts/README.md 保持一致：文本帧走 JSON 控制消息，
 * 二进制帧走音频（客户端→服务端=麦克风 PCM 16k/16bit/mono，
 * 服务端→客户端=TTS PCM pcm16/24000），方向天然区分上下行。
 */

import type { VoiceConfig } from './voiceConfig'
import type { SessionTimeouts } from './timeouts'

/** 字幕行：time 为该行起始时间（秒，相对音轨开头），用于客户端跟随播放进度高亮。 */
export interface SubtitleLine {
  time: number
  text: string
}

/**
 * 一行结构化信息（统一字段契约）。
 * 任何数据源、任何内容类型的「附加属性」都收敛成同一形状 label+value：
 * label 由网关按会话 lang 本地化，value 为纯文本。
 * 新增数据源 / 新增字段 = 网关映射里多一条 fields 项，
 * 不改本协议、不改事件、不改卡片、不改客户端状态结构。
 */
export interface DetailField {
  label: string
  value: string
}

/**
 * 结构化内容卡片的一项（协议层稳定契约，与底层数据源/内容类型解耦）。
 * 固定槽位只保留「任何内容都通用、且客户端要据此执行动作或渲染」的最小集合：
 *   index 编号 / title 标题 / image 主图 / link 主链接（复制、跳转目标）。
 * 其余一切属性（价格、商城、标签、时间、折扣、评分、许可证、语言……）
 * 一律走统一的 fields[]，使换源、加字段、加内容类型都不引发本结构或卡片改动。
 * 内部 Deal 可随数据源自由增删字段，唯一的桥是网关映射 toDetailItems()。
 */
export interface DetailItem {
  index: number
  title: string
  /** 列表缩略图 */
  image?: string
  /** 详情大图；缺省时客户端回退缩略图，避免小图被拉糊 */
  imageLarge?: string
  link?: string
  fields?: DetailField[]
}

/**
 * 当前打开的详情上下文（通用，供 LLM 基于它介绍/聊天、供 skill 反问）。
 * 从 DetailItem 提取最小通用信息，不绑死任何业务类型（商品/开源项目/产品介绍等通用）。
 */
export interface DetailContext {
  kind: string
  index?: number
  title?: string
  fields: DetailField[]
}

// ───────────────────────── 报表展示区（与商品详情详情卡片完全独立） ─────────────────────────
// 报表走独立事件 media.report + 独立组件 features/report/，不复用 DetailItem/media.detail/features/detail。
// 两者只是都遵循「结构化下行 + type→渲染器」范式，数据、状态、容器、生命周期都无关。

/**
 * 报表展示区的一个「可展示块」（协议层稳定契约，与客户端镜像）。
 * 报表由多个块顺序组成，容器不感知业务字段，只按 type 查注册表渲染：
 *   chart = 本地渲染的图表（与 table 同源数据，客户端推断 x/y 轴画柱状/条形/折线、可切明细表）；
 *   table = 本地渲染的表格（列元数据 columns + 行数据 rows 分离，借鉴 SQLBot 前端 data/chart 契约）；
 *   image = 后端出图的 PNG（url 可为相对路径，客户端按服务地址拼绝对后展示）。
 * 新增类型（text/kv/webview…）只加一个分支 + 客户端注册表项，容器与网关骨架不动。
 */
export type ReportBlock =
  | {
      type: 'chart'
      columns: Array<{ name: string; value: string }>
      rows: Array<Record<string, string | number>>
      /** 后端 chart.type（column/bar/line/pie/table）：决定工具栏提供哪些类型，与 PC 端一致 */
      chartType?: string
      /** 后端出图地址：有数据时挂在 chart 上供工具栏「下载/复制链接」，不单独下发 image 块 */
      imageUrl?: string
    }
  | {
      type: 'table'
      columns: Array<{ name: string; value: string }>
      rows: Array<Record<string, string | number>>
    }
  | { type: 'image'; url: string; title?: string }

/** 报表展示区载荷：一次问数结果 = 标题 + 若干有序展示块；close=true 收起。 */
export interface ReportPayload {
  title: string
  blocks: ReportBlock[]
}

export type Lang = 'zh-CN'

/** 设备上报的位置：经纬度必填，address 为系统定位回调附带的可读地址（城市/街道），可选。 */
export interface LocationInfo {
  latitude: number
  longitude: number
  address?: string
}

/** MCP 服务器传输方式：stdio（拉起本地子进程）/ sse（Server-Sent Events）/ http（Streamable HTTP）。 */
export type McpTransport = 'stdio' | 'sse' | 'http'

/**
 * 一个 MCP 服务器配置：由客户端设置页下发，网关据此在会话建连时连上并把其工具注册进助手工具箱。
 * stdio 方式会在网关侧按 command 拉起本地子进程；sse / http 走网络端点。
 */
export interface McpServerConfig {
  name: string
  transport: McpTransport
  /** stdio：要执行的命令（如 npx @modelcontextprotocol/server-filesystem） */
  command?: string
  /** stdio：命令参数 */
  args?: string[]
  /** stdio：子进程环境变量 */
  env?: Record<string, string>
  /** sse / http：服务器地址 */
  url?: string
  /**
   * sse / http：连接时附带的自定义请求头（鉴权用），如 Authorization: Bearer xxx、x-api-key: yyy。
   * 网关透传给底层 MCP 传输层（transportOpts.requestInit.headers），stdio 不使用。
   */
  headers?: Record<string, string>
  /** 仅启用的工具白名单；不填表示全部启用 */
  enabledTools?: string[]
  /** 禁用的工具黑名单 */
  disabledTools?: string[]
}

/** 客户端 → 服务端（文本控制帧） */
export type ClientMessage =
  | {
      type: 'session.start'
      sessionId: string
      lang: Lang
      /** 客户端本地 IANA 时区（如 Asia/Shanghai），用于时间类工具按用户时区返回，缺省走服务端本地时区 */
      timezone?: string
      /** 设备当前位置（经纬度 + 可选地址），用于位置类工具返回，缺省由 session.location 补齐 */
      location?: LocationInfo
      /** wake=只做 ASR（用于本地唤醒词检测，不跑 LLM/TTS）；dialog=完整对话，默认 */
      mode?: 'wake' | 'dialog'
      /**
       * 客户端设置页选的语音服务配置（内置 / DashScope + 地址 + Key + 各能力模型）。
       * 网关据此展开成 ASR / LLM / TTS 三套能力的真实地址与模型，不再依赖服务端写死的 .env。
       * model=LLM、asrModel=ASR、ttsModel=TTS（独立顶层字段），params.model=音色所属模型；详见 voiceConfig.ts。
       */
      voice?: VoiceConfig
      /**
       * 播放设置（音乐播放源等），来自客户端设置页。网关据此决定点歌走哪个来源；
       * 缺省按百度（B 站音轨 + 百度搜索兜底）。新增播放源时在此扩展 source 取值。
       */
      playback?: { source?: string; autoSubtitle?: boolean; defaultLoop?: number; defaultVolume?: number; autoLoop?: boolean; finalizeMaxChars?: number; finalizeTimeoutMs?: number; ttsConcurrency?: number }
      /**
       * 时间预算（来自客户端设置页「超时设置」）。全部可选，缺省用网关 timeouts.ts 的默认值；
       * 越界/非法值由网关按同一份范围收敛，不会因设置页填错把链路搞死。
       */
      timeouts?: SessionTimeouts
      /**
       * 推荐设置：好价商品每次推荐的条数，来自客户端设置页，缺省 3。
       * 网关据此作为好价工具未显式指定条数时的默认（工具上限 1–10）。
       */
      recommend?: { dealsCount?: number }
      /**
       * 记忆设置：来自客户端设置页。当前仅自动记忆（自动抽取）开关与合并（摘要）的相关参数。
       * 手动指令（记录下 / 帮我记 等）不受 auto 开关影响，始终生效。
       * consolidateThreshold / consolidateEvery 缺省由网关运行配置决定（环境变量可覆盖）。
       */
      memory?: {
        auto?: boolean
        /** 自动记忆合并（摘要）触发阈值：记忆条数达到此值才周期性合并去重。 */
        consolidateThreshold?: number
        /** 自动记忆合并（摘要）频率：每这么多次抽取触发一次合并。 */
        consolidateEvery?: number
      }
      /**
       * MCP 服务器列表：来自客户端设置页，由用户自行填写并开启。
       * 网关在会话建连时逐个连上、把它们的工具注册进助手工具箱，使语音助手能调用 MCP 工具。
       * 单个服务器连接失败不影响会话（跳过并继续）。缺省空（不连接任何 MCP 服务器）。
       */
      /** MCP server 连接失败重试次数（设置页可配，0=不重试，缺省 2）：网关按此重连，自愈公网抖动。 */
      mcp?: { servers?: McpServerConfig[]; retryCount?: number; sessionCheckMs?: number }
      /** Skill 动态加载配置：网关按此从 19529 拉 skill 清单/正文注入 systemPrompt；缺省 enabled=true。 */
      skill?: { enabled?: boolean; retryCount?: number }
      /**
       * 设备稳定标识：客户端持久化生成（一次），连接时随 WS URL query 与 payload 上报。
       * 网关据此把会话与连接解耦——同一设备的重连/重唤醒走「重新武装」复用会话，
       * 保留 LLM 对话记忆与待选歌单，不再因断线重连而失忆。缺省（旧客户端未上报）时
       * 每连接独立会话、不复用。
       */
      deviceId?: string
    }
  | { type: 'session.cancel' }
  /**
   * 播报/思考中重新喊唤醒词的「跳过当前句」：只停掉当前正在播报/处理的这句，
   * 保留队列、不终止整条 runTurn 链——当前句让出后队列里的句子继续播。
   * 与 session.cancel 的区别：cancel 会 ++turn + 清队列 + 重启会话（整轮重来），
   * skip_current 不动队列、不重启会话，客户端需自行播「我在」招呼。
   * dropText：这句唤醒词已被网关经 asr.queued 放进队列，它不是用户指令——
   * 客户端命中唤醒词时把识别原文带上，网关据此从队列移除，避免 runTurn 把它当一句话交给 LLM。
   */
  | { type: 'session.skip_current'; dropText?: string }
  | { type: 'session.end' }
  /** 客户端定位更新：连接后或位置变化时补报/刷新最新位置 */
  | { type: 'session.location'; latitude: number; longitude: number; address?: string }
  /** 播放设置实时更新：在已建立的会话里改了播放源/自动字幕开关，立即推给网关重建音乐源或刷新开关，无需重连/重唤醒 */
  | { type: 'session.playback'; source?: string; autoSubtitle?: boolean; defaultLoop?: number; defaultVolume?: number; autoLoop?: boolean }
  /** 客户端本地播放队列清空后回执：网关据此才消费排队的下一句 */
  | { type: 'session.playback_done' }
  /** 临时诊断：客户端上报 onPcm 发送端真实状态，网关落盘定位「播报插话识别不到」（定位后移除） */
  | { type: 'session.diag'; state: string; speaking: boolean; cue: boolean; muted: boolean; frames: number; rms: number; connected: boolean; trace?: string }
  /** 客户端点「换一首 / 换个风格」：网关用当前音乐源解析下一首并下发 media.play */
  | { type: 'music.next'; genre?: string }
  /** 客户端拖动音量滑块后回执当前音量（0–1），网关据此保持音量状态同步，供「调大/调小」相对增减用 */
  | { type: 'music.volume'; volume: number }
  /**
   * 客户端打开/关闭结构化详情卡片的单条详情（点列表项选中→select，详情退回列表或收起→close）。
   * 通用机制：网关据此把该条详情设为「当前详情上下文」并广播给所有 skill（如 detail_chat 反问要不要介绍），
   * 不绑死任何业务 kind——商品/开源项目/未来的产品介绍都走这一条。
   * title/fields 为客户端 DetailItem 已有数据，网关无本地快照时直接用它作 LLM 上下文。
   */
  | {
      type: 'client.detail'
      action: 'select' | 'close'
      kind: string
      index?: number
      title?: string
      fields?: Array<{ label: string; value: string }>
    }

/** 服务端 → 客户端（文本控制帧），与契约一致 */
export type ServerEvent =
  /** VAD 确认用户开口（早于 ASR 出字）：客户端立刻显示「正在识别」占位，改善出字慢的体感 */
  | { type: 'asr.speech-start' }
  | { type: 'asr.partial'; text: string }
  /** queueRemaining=网关队列此刻还剩几句；由服务端给出，客户端据此同步而不靠猜测 */
  | { type: 'asr.final'; text: string; queueRemaining: number; fromQueue?: boolean }
  /** 当前轮还没播完，这句只识别不回复，按序排队等本轮结束 */
  | { type: 'asr.queued'; text: string; position: number; size: number; message: string }
  /** 队列已全部消费完：客户端据此清掉排队角标（否则最后一句播完后角标卡住不消失） */
  | { type: 'queue.drained' }
  /** 这句没有被接收，message 为按 lang 本地化的原因 */
  /** reason 标记「队列满」拒收，客户端据此在固定提示区展示专用话术 */
  | { type: 'asr.rejected'; text: string; message: string; reason: 'queue-full' }
  | { type: 'llm.thinking'; text: string }
  | { type: 'llm.delta'; text: string }
  | { type: 'llm.done' }
  | { type: 'tts.start'; format: string; sampleRate: number }
  | { type: 'tts.stop' }
  /** durationMs=按实际下发音频字节估算的播完时长，供客户端设「精确收尾 timer」：
   *  iOS 网关 DATA_STALL 时 tts.idle 下发不出来，客户端靠它在正确时刻本地收尾、
   *  不再干等 60s watchdog 导致「唤醒后只能聊一次」。tts.idle 正常到达会清掉该 timer。 */
  | { type: 'tts.end'; durationMs?: number }
  /** 原生 PCM 直连播空的权威回执（经 role=pcm 到网关再下发），客户端据此收尾。
   *  播报期 weex 的 onPlaybackIdle 回调不可靠（铁证：只能靠 12s 兜底），用它替代。 */
  | { type: 'tts.idle' }
  /** half=回声兜底中，播报期间不拾音，用户需点「打断」；full=正常全双工 */
  | { type: 'audio.duplex'; mode: 'half' | 'full' }
  /** barge-in duck：播报期检测到用户开口，压低 TTS 音量（true）让 ASR 听清；说完恢复（false） */
  | { type: 'audio.duck'; duck: boolean }
  /** 让客户端播放一段音频流（如 SomaFM 网络电台）；客户端用独立播放器，不与 TTS 冲突。
   *  loop 为「总共播放几遍」，缺省/1 表示不循环；客户端播完最后一遍进入「已播完」态。
   *  proxy 标记该直链需经网关 /music/stream 代理：要么带防盗链（如 B 站，需 Referer），
   *  要么拒绝非浏览器 UA（如 SomaFM，原生 App 播放器会被 403）。客户端 InnerAudioContext
   *  无法自定义请求头，统一由网关带浏览器 UA/Referer 代拉。频道/直链→代理的判定由网关持有
   *  （源特有知识），客户端只认此标记，不再写死频道名 / host。
   *  cover 为与音频同源的封面图（如歌曲宝详情页 mp3_cover），供客户端播放器展示。 */
  | { type: 'media.play'; url: string; title: string; channel?: string; loop?: number; proxy?: boolean; cover?: string
      /** 音频来源方式：music=音乐/电台（默认），tts=第三方语音合成接口（如百科播报）。
       *  两者播放模式相同（都走 InnerAudioContext），但来源不同，客户端据此区分对待。 */
      source?: 'music' | 'tts'
      /** 音频短链相对路径：有值时客户端下载 <httpBase>/<audioPath> 后本地播放（如 music/s/<key>.aac）。
       *  下载后本地播是已验证可靠的链路：dash 直链 URL 过长会被截断。
       *  路径由网关持有（源特有知识），客户端只管拼 httpBase，不区分音乐/新闻。 */
      audioPath?: string
      /** 【2026-11-28】有确认句 TTS 在播：客户端起播时先压低媒体音量给播报让路，播完恢复。 */
      duck?: boolean }
  /** 让客户端停止当前播放 */
  | { type: 'media.stop' }
  /** 让客户端暂停当前播放（再响一声「暂停」用 media.resume 恢复） */
  | { type: 'media.pause' }
  /** 让客户端恢复（继续）被暂停的播放 */
  | { type: 'media.resume' }
  /** 让客户端展示某首歌/视频的字幕（同源：来自当前播放源）。
   *  lines 为带每行起始时间的逐行字幕，客户端据此跟随播放进度高亮并支持复制。
   *  close=true 时客户端收起字幕面板（语音「关闭字幕」指令下发），忽略 title/lines。 */
  | { type: 'media.subtitle'; title: string; artist?: string; lines: SubtitleLine[]; close?: boolean }
  /** 结构化内容卡片的全量状态快照（幂等，收到即整体替换；只展示不朗读）。
   *  kind 判别内容类型，容器不感知业务字段：deals=商品详情、project=开源项目，
   *  未来扩展 text/chart/report/webview。
   *  各 kind 的列表项统一用 DetailItem（固定槽位 + 统一 fields[]），换数据源不改事件结构。
   *  items 为编号列表；selectedIndex 省略/null 显示列表、为数字切详情、close=true 收起。
   *  详情数据与语音服务来源/数据源解耦，切来源不重置卡片，也不得塞进 session.start.voice.params。 */
  | {
      type: 'media.detail'
      kind: 'deals' | 'project'
      items: DetailItem[]
      selectedIndex?: number | null
      close?: boolean
    }
  /** 助手框正下方的报表展示区（与 media.detail 商品详情完全独立）：一次问数结果的整体快照。
   *  blocks 是有序展示块（table/image…），容器按 type 查注册表渲染；close=true 收起。
   *  title 由网关按会话 lang 取报表标题；只展示不朗读、不进 TTS。 */
  | { type: 'media.report'; title: string; blocks: ReportBlock[]; close?: boolean }
  /** 让客户端把音乐音量设到指定值（0–1）；语音「音量 30% / 调大 / 调小」时由网关下发 */
  | { type: 'media.volume'; volume: number }
  /** 服务端需要设备位置（位置/天气类工具被调用但会话尚无位置）时才下发，
   * 客户端据此请求定位授权并上报 session.location；不在建连时主动要位置，避免冷启动弹窗。 */
  | { type: 'client.location.request' }
  /** 语音「切换播放模式」：让客户端在「悬浮小圆」与「普通播放条」之间切换。
   *  mode 省略表示客户端自行 toggle 当前模式；指定 float/player 则直接切到对应模式。 */
  | { type: 'client.playMode'; mode?: 'float' | 'player' }
  /** 让客户端播一条「能力不可用 / 运行中瞬时失败」提示音（客户端打包内本地 mp3，唯一一份）：
   *  ASR/TTS/LLM 未就绪时，网关在本帧前无法用语音播报，改用预录提示音告知用户；
   *  asr-error 是运行中识别失败/超时的瞬时提示（health 不覆盖），由网关节流下发。
   *  只需传提示音名，客户端按名播放打包内文件，不下发具体文案（提示音已含人声）。 */
  | { type: 'client.cue'; cue: 'asr-down' | 'tts-down' | 'llm-down' | 'network-down' | 'asr-error' | 'llm-error' | 'tts-error'; noSpeech?: boolean }
  | { type: 'error'; code: ServerErrorCode; message: string }

/** 契约定义的错误码 */
export type ServerErrorCode =
  | 'AUTH_FAILED'
  | 'ASR_TIMEOUT'
  | 'LLM_ERROR'
  | 'RATE_LIMITED'
  | 'SESSION_CLOSED'
