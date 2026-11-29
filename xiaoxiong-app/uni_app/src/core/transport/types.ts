/** 字幕行：time 为该行起始时间（秒，相对音轨开头），用于跟随播放进度高亮。 */
export interface SubtitleLine {
  time: number
  text: string
}

/**
 * 一行结构化信息（统一字段契约，与网关 protocol.ts 的 DetailField 镜像）。
 * label 已由网关按 lang 本地化，客户端只渲染 label+value，不认识任何具体字段名。
 */
export interface DetailField {
  label: string
  value: string
}

/**
 * 结构化内容卡片的一项（协议层稳定契约，与网关 protocol.ts 的 DetailItem 镜像）。
 * 固定槽位只有 index/title/image/link，其余属性统一走 fields[]：
 * 换数据源、新字段、新内容类型都不改本结构与卡片组件。
 * 不从网关 service/deals 导入类型，卡片与底层来源解耦。
 */
export interface DetailItem {
  index: number
  title: string
  /** 列表缩略图 */
  image?: string
  /** 详情大图；缺省时回退缩略图 */
  imageLarge?: string
  link?: string
  fields?: DetailField[]
}

// ───────────────────────── 报表展示区（与商品详情详情卡片完全独立） ─────────────────────────
// 报表走独立事件 media.report + 独立组件 features/report/，不复用 DetailItem/media.detail/features/detail。

/**
 * 报表展示区的一个「可展示块」（与网关 protocol.ts 的 ReportBlock 镜像）。
 * 容器不感知业务字段，只按 type 查注册表分派组件：
 *   table = 本地渲染表格（columns 列元数据 + rows 行数据分离）；
 *   image = 后端出图的 PNG（url 可为相对路径，按服务地址拼绝对后展示）。
 * 新增类型（text/chart/kv/webview…）只加一个分支 + 注册表项。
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

/** 服务端下行事件（与 contracts/README.md 保持一致） */
export type ServerEvent =
  /** VAD 确认用户开口（早于 ASR 出字）：客户端立刻显示「正在识别」占位 */
  | { type: 'asr.speech-start' }
  | { type: 'asr.partial'; text: string }
  /** queueRemaining 是服务端给出的队列剩余数，客户端据此同步，不靠本地猜测 */
  | { type: 'asr.final'; text: string; queueRemaining: number; fromQueue?: boolean }
  /** 当前轮还没播完，这句只识别不打断，排进队列 */
  | { type: 'asr.queued'; text: string; position: number; size: number; message: string }
  /** 网关队列已全部消费完：客户端据此清掉排队角标 */
  | { type: 'queue.drained' }
  /** 这句没被接收（队列满），message 是服务端本地化的原因；reason 标记队列满 */
  | { type: 'asr.rejected'; text: string; message: string; reason: 'queue-full' }
  | { type: 'llm.thinking'; text: string }
  | { type: 'llm.delta'; text: string }
  | { type: 'llm.done' }
  | { type: 'tts.start'; format: string; sampleRate: number }
  | { type: 'tts.stop' }
  /** durationMs=网关按实际音频字节估算的播完时长；iOS 网关停滞 tts.idle 不来时，客户端据此精确收尾 */
  | { type: 'tts.end'; durationMs?: number }
  /** 原生直连播空回执（经网关下发），客户端据此收尾，替代播报期不可靠的 weex idle 回调 */
  | { type: 'tts.idle' }
  | { type: 'audio.duplex'; mode: 'half' | 'full' }
  /** barge-in duck：播报期用户开口→压低 TTS（true）；说完→恢复（false） */
  | { type: 'audio.duck'; duck: boolean }
  /** 让客户端播放一段音频流（电台/歌曲）：客户端用独立播放器，不与 TTS 冲突。
   *  loop 为「总共播放几遍」，缺省/1 表示不循环；客户端播完最后一遍进入「已播完」态。
   *  proxy 标记该直链带防盗链需经网关 /music/stream 代理；频道→代理判定在网关侧，客户端只认此标记。
   *  cover 为与音频同源的封面图（如歌曲宝详情页），供播放器展示。 */
  | { type: 'media.play'; url: string; title: string; channel?: string; loop?: number; proxy?: boolean; cover?: string
      /** 音频来源方式：music=音乐/电台（默认），tts=第三方语音合成接口（如百科播报）。
       *  播放模式相同，客户端据此识别音频类型。 */
      source?: 'music' | 'tts'
      /** 音频短链相对路径：有值时下载 <httpBase>/<audioPath> 后本地播放
       *  （如 music/s/<key>.aac，音乐/评书/新闻视频音轨均走此短链），客户端不区分来源。 */
      audioPath?: string
      /** 【2026-11-28】有确认句 TTS 在播：起播时先压低媒体音量给播报让路，播完恢复。 */
      duck?: boolean }
  /** 让客户端停止当前播放 */
  | { type: 'media.stop' }
  /** 让客户端暂停当前播放 */
  | { type: 'media.pause' }
  /** 让客户端恢复（继续）播放 */
  | { type: 'media.resume' }
  /** 让客户端展示某首歌/视频的字幕（同源：来自当前播放源）。lines 为带起始时间的逐行字幕，客户端据此跟随播放进度高亮并支持复制。close=true 时收起字幕面板（语音「关闭字幕」下发）。 */
  | { type: 'media.subtitle'; title: string; artist?: string; lines: SubtitleLine[]; close?: boolean }
  /** 结构化内容卡片的全量状态快照（幂等，收到即整体替换；只展示不朗读）。
   *  kind 判别内容类型，容器不感知业务字段：deals=商品详情，未来扩展 text/project/chart/report/webview。
   *  deals 的 items 为编号列表；selectedIndex 省略/null 显示列表、为数字切详情、close=true 收起。
   *  详情数据与语音服务来源/数据源解耦，切来源不重置卡片。 */
  | {
      type: 'media.detail'
      kind: 'deals' | 'project'
      items: DetailItem[]
      selectedIndex?: number | null
      close?: boolean
    }
  /** 助手框正下方的报表展示区（与 media.detail 商品详情完全独立）：一次问数结果的整体快照。
   *  blocks 有序展示块，容器按 type 查注册表渲染；close=true 收起；只展示不朗读。 */
  | { type: 'media.report'; title: string; blocks: ReportBlock[]; close?: boolean }
  /** 让客户端把音乐音量设到指定值（0–1）；语音「音量 30% / 调大 / 调小」时由网关下发 */
  | { type: 'media.volume'; volume: number }
  /** 服务端需要设备位置时才下发，客户端据此请求定位授权并上报 session.location；不在建连时主动要 */
  | { type: 'client.location.request' }
  /** 语音「切换播放模式」：在悬浮小圆 / 普通播放条间切换；mode 省略=客户端自行 toggle，float/player=直接指定 */
  | { type: 'client.playMode'; mode?: 'float' | 'player' }
  /** 让客户端播一条提示音（打包内本地 mp3，唯一一份，不再经网关 HTTP 下发）；
   *  ASR/TTS/LLM 未就绪时网关没法用语音播报，改发预录提示音让用户听得见。
   *  asr-error 是运行中识别失败/超时的瞬时提示（health 不覆盖），网关节流下发。cue 为提示音名。 */
  | { type: 'client.cue'; cue: 'asr-down' | 'tts-down' | 'llm-down' | 'network-down' | 'asr-error' | 'llm-error' | 'tts-error'; noSpeech?: boolean }
  | { type: 'error'; code: string; message: string }

/** media.detail 事件负载：详情卡片的全量状态快照（供 useAssistant 持有、渲染器分派）。 */
export type MediaDetail = Extract<ServerEvent, { type: 'media.detail' }>

/** media.report 事件负载：报表展示区的全量状态快照（供 useAssistant 持有、渲染器分派）。 */
export type MediaReport = Extract<ServerEvent, { type: 'media.report' }>

export type SessionMode = 'wake' | 'dialog'

/** 客户端会话传输层：真实实现走 WebSocket */
export interface AssistantTransport {
  /** 建立连接并按模式开启会话（wake=只做识别用于唤醒词检测） */
  connect(mode?: SessionMode): Promise<void>
  /** 在当前连接上切换会话模式（重新下发 session.start） */
  startSession(mode: SessionMode): void
  /** 设置变更（语音来源 / 播放设置等）后重武装当前会话：在已连 socket 上重新下发 session.start，
   *  网关据此用新配置重建 ASR / TTS / LLM，无需重连（记忆与会话不丢）。未连时静默无操作。 */
  rearm(): void
  /** 连接是否仍可用：网关重启后本地标志会过期，必须以此为准 */
  isConnected(): boolean
  /** 订阅 WS 连接状态变化（网关是否当前连通）；订阅时立即回灌一次当前值 */
  onStatusChange(listener: (connected: boolean) => void): () => void
  /** 订阅「正在建连」状态变化（含自动重连每次尝试）；订阅时立即回灌一次当前值 */
  onConnecting(listener: (value: boolean) => void): () => void
  /** 订阅自动重连耗尽（连不上且不再自动重试）；订阅时若已耗尽立即回灌一次 */
  onReconnectExhausted(listener: () => void): () => void
  sendAudioChunk(chunk: ArrayBuffer): void
  /** 临时诊断：上报 onPcm 发送端状态到网关（定位后移除；Mock 可不实现） */
  sendDiag?(payload: { state: string; speaking: boolean; cue: boolean; muted: boolean; frames: number; rms: number; connected: boolean; trace?: string }): void
  sendCancel(): void
  /** 播报/思考中重新喊「小熊小熊」：只跳过当前句、保留队列（区别于 sendCancel 的整轮重来）。
   *  dropText 为命中唤醒词的识别原文，让网关把这句（经 asr.queued 入过队）从队列移除，不当成指令处理。 */
  sendSkipCurrent(dropText?: string): void
  /** 客户端点「换一首 / 换个风格」：下发 music.next 让网关解析下一首 */
  requestMusicNext(genre?: string): void
  /** 设置页保存后实时通知网关切换播放源/自动字幕开关，立即可用（无需重连） */
  notifyPlaybackSource(source: string, autoSubtitle?: boolean, defaultLoop?: number, defaultVolume?: number, autoLoop?: boolean): void
  /** 本地播放队列真正清空后回执，网关据此才消费排队的下一句 */
  notifyPlaybackDone(): void
  /** 客户端点「换一首 / 换个风格」：请网关用当前音乐源解析下一首 */
  requestMusicNext(genre?: string): void
  /** 客户端拖动音量滑块后上报当前音量（0–1），让网关保持音量状态同步 */
  reportVolume(volume: number): void
  /** 打开/关闭结构化详情的单条详情：网关据此设当前详情上下文并广播（通用，不绑死业务 kind） */
  sendClientDetail(payload: {
    action: 'select' | 'close'
    kind: string
    index?: number
    title?: string
    fields?: Array<{ label: string; value: string }>
  }): void
  close(): void
  onEvent(listener: (event: ServerEvent) => void): () => void
  /** 下行二进制音频帧（TTS PCM）；不支持时返回空订阅函数 */
  onAudio(listener: (chunk: ArrayBuffer) => void): () => void
}
