import type { AsrProvider } from '../asr'
import type { TtsProvider } from '../tts'
import type { AgentService } from './agentService'
import type { DataService } from './dataService'
import type { ClientMessage, DetailContext, Lang, LocationInfo, McpServerConfig, ReportPayload, ServerEvent, ServerErrorCode } from '../protocol'
import type { GatewayConfig, AsrConfig, LlmConfig, TtsConfig } from '../config'
import type { VoiceConfig, ResolvedCapabilities } from '../voiceConfig'
import type {
  ContentSource, ContentSourceFactory, ContentResolverFactory, ContentExecutor,
  ContentExecutorDeps, ContentCandidateFetcher, ContentDashDeps,
} from './content/types'
import { formatMemories, type MemoryStore, type RequestLocation } from './tools'
import { preferenceKeywords } from './memory'
import { ensureAdtsFile, adtsKeyFor } from './media/mediaAdts'
import { MediaPlaybackCapability, createMediaPlaybackDeps, type MediaResolver } from './media/MediaPlaybackCapability'
import { MediaControl, detectVolumeCommand, detectSubtitleCommand, detectPlayModeCommand } from './media/mediaDetect'
import { cacheExternalAudio, getCachedAudioDuration, type MediaFetcher } from './media/mediaCache'
import { messages } from '../i18n'
import { TIMEOUT_DEFAULTS, resolveSessionTimeouts, type ResolvedTimeouts } from '../timeouts'
import { isNoise, isForeignNoise, resemblesSpoken, stripTrailingEcho, pcmRms, pcmZcr } from '../asr/noiseFilter'
import { ABS_FLOOR_RMS } from '../vad/energyVad'
import { AsrCorrector, type CorrectionEntry } from './asr/asrCorrector'
import type { CorrectionSyncer } from './asrCorrectionSync'
import type { AutoLearnEngine } from './autoLearn'
import { skillPromptAddon, type Skill, type SkillContext } from './skills/types'
import { fetchRemoteSkills, skillsToPromptAddon } from './remoteSkills'
import { sanitizeForSpeech } from '../tts/sanitize'
import { EnergyVad } from '../vad/energyVad'
import { EchoGuard } from '../vad/echoGuard'
import { buildHealth } from './health'
import { EchoCanceller } from './echoCanceller'
import { appendFile } from 'node:fs'
// ===== 关键链路日志（长期保留，不因定位完成而删除）=====
// 【2026-11-22】bargeDiag 迁到 diagLog.ts：同步 appendFileSync 改内存缓冲 + 异步落盘，
// 消除播报期高频同步 I/O 阻塞 iOS NodeMobile 事件循环。re-export 保持 controller 调用不变。
import { bargeDiag, setDiagStage } from '../diagLog'
import { setGlobalApiKey } from './credentialStore'
export { bargeDiag }
let bargeDiagAt = 0
/** 累计收到的音频帧数（每 50 帧落一条），与 pb 状态/节流无关，确认网关是否真的在收帧 */
let bargeFrames = 0
let bargeLoudFrames = 0
/** AEC 前后能量诊断计数（每 200 帧一条 AEC-ENERGY 日志，长期保留） */
let aecDiagFrames = 0
/** 播报期全 0 静音帧跳过 AEC 的累计计数（每 500 条落一条日志，长期保留） */
let silentAecSkipped = 0

/** 播报期间最多排几句用户插话，超出直接拒收。 */
const MAX_QUEUE = 3

/** 深度思考（params.think=true）时的 LLM 硬超时：推理链实测可达 88s，15s 会误砍卡「正在思考」。
 *  普通轮的超时走 timeouts.ts（设置页可配）。 */
const THINK_LLM_TIMEOUT_MS = TIMEOUT_DEFAULTS.llmThinkMs

/** 自动记忆抽取时，喂给抽取引擎的「最近用户原话」最多保留几句（足够判断稳定性即可）。 */
const MAX_HISTORY_TURNS = 8

/** 自动记忆合并（摘要）触发阈值默认值：记忆条数达到此值后，每隔 CONSOLIDATE_EVERY 轮抽取合并去重一次。 */
const DEFAULT_CONSOLIDATE_THRESHOLD = 30

/** 自动记忆合并（摘要）频率默认值：每这么多次抽取触发一次合并（避免每次都打 LLM）。 */
const DEFAULT_CONSOLIDATE_EVERY = 5

/**
 * 文本级回声判定的能量门槛：rms ≥ 此值时，即使文本与刚播报内容雷同，也按真人说话放行。
 * 真机铁证（2026-11-26）：用户说「统计下年级和班级的数量」rms≈0.033，与刚播报的
 * 「统计一下年级和班级」文本相似度命中，被当回声 ECHO-DROP，报表出不来。
 * 真人近场说话 rms≈0.01~0.11，播报余音≈0.001，故取 0.012 留足余量：
 * 低能量（rms<0.004，见 echoByEnergy）无论文本一律拦；高能量文本雷同判据不再单独生效。
 */
const ECHO_TEXT_MAX_RMS = 0.012

/**
 * VAD 确认开口（started）时，preroll 前置帧喂给 ASR 的最低能量门槛。
 * 【2026-11-28 真机铁证】"统计"清辅音起音 rms≈0.003（低于 ABS_FLOOR 0.008），
 * 必须保留它首字才不丢；但 preroll 里 rms≈0.001 的纯静音底噪帧若也一股脑喂给
 * SenseVoice，会脑补出「我/嗯」幻觉、且音频越长处理越慢（出字 11s）。
 * 取 0.002：留住 0.003 的起音、挡掉 0.001 的底噪。仅用于 started 的 preroll 补喂；
 * 常规帧仍用 ABS_FLOOR_RMS(0.008) 挡远场杂音。
 */
const PREROLL_MIN_RMS = 0.002

/**
 * 真人会用的极短应答/单字指令（配合 VAD 幻觉二级判断）。这些单字虽然 VAD 语音短，
 * 但是有意义的用户输入，不能当打嗝幻觉丢弃。与 isNoise 的 FILLERS（无语义语气词）不同——
 * 这里是「有语义的单字」，宁可放行交给下游，也不误杀。
 * 数字选号由 /^\d+$/ 单独放行，不在此集合。
 */
const EFFECTIVE_SHORT_WORDS = new Set([
  '好', '好的', '是', '对', '行', '可以', '停', '走', '滚', '去', '来', '要', '不要',
  '在', '给', '嗯', '啊', '继续', '再来', '下一首', '下一', '第一', '第二', '第三',
])

/** 默认 ASR 同音纠错器（确定性、零误纠）。懒加载，避免模块加载时的 pinyin 初始化开销。 */
let defaultAsrCorrector: AsrCorrector | null = null
function getDefaultAsrCorrector(): AsrCorrector {
  if (!defaultAsrCorrector) defaultAsrCorrector = new AsrCorrector()
  return defaultAsrCorrector
}

/** 网关启动时把 SQLite 词表灌入默认纠错器（管理接口改词后也调它即时刷新）。 */
export function loadAsrCorrections(corrections: readonly CorrectionEntry[]): void {
  getDefaultAsrCorrector().load(corrections)
}

/** 单个语音会话的业务编排：ASR → 智能体 → TTS，并记录日志到数据库。 */
export interface VoiceSessionDeps {
  agentFactory: (
    llm: LlmConfig,
    lang: Lang,
    timezone?: string,
    locationProvider?: () => LocationInfo | null,
    memoryStore?: MemoryStore,
    memoryContext?: string,
    requestLocation?: RequestLocation,
    getNowPlaying?: () => { title: string; artist?: string; contentType?: string } | null,
    autoMemory?: boolean,
    mcpServers?: McpServerConfig[],
    /** MCP 连接失败重试次数（0=不重试，缺省 2）：注册 MCP server 时按此重连。 */
    mcpRetryCount?: number,
    /** MCP session 定时探活间隔（毫秒，缺省 30s）：失效自动重连。 */
    mcpSessionCheckMs?: number,
    autoLearnEngine?: AutoLearnEngine,
    promptAddon?: string,
    getDetailContext?: () => DetailContext | null,
    /** 报表下发：agentService 解析问数结果后回调，会话层转成 media.report 下发（用 deps.send，重连后指向新 socket）。 */
    onReport?: (payload: ReportPayload) => void
  ) => AgentService | Promise<AgentService>
  /** 本次会话启用的 skill 模块；由网关按配置加载，会话 start 时各 create 一个实例。 */
  skillModules?: import('./skills/types').SkillModule[]
  /** 按解析出的能力配置构造 ASR/TTS 实例（voice 来自 session.start，故在 start 时构建） */
  createAsr: (cfg: AsrConfig) => AsrProvider
  createTts: (cfg: TtsConfig) => TtsProvider
  /** TTS 连接预热开关（默认开）：真机首句慢在 TLS 建连，定稿即预热；测试传 false 避免污染合成断言。 */
  ttsWarmup?: boolean
  /** 把客户端设置的语音服务配置展开成三套能力配置 */
  resolveVoice: (voice?: VoiceConfig, timeouts?: ResolvedTimeouts) => ResolvedCapabilities
  data: DataService
  /** ASR 纠错同步器：有则 learn_correction 工具可用（本地学习+择机上传 9529） */
  correctionSyncer?: CorrectionSyncer
  send: (event: ServerEvent) => void
  sendAudio: (bytes: Uint8Array) => void
  /** 往 role=pcm 原生直连发文本控制帧（如 tts.stop）。原生据此丢弃在途音频帧，
   *  避免 cancel 后已发出的帧重启 AudioTrack（真机：打断后 236ms 又在播）。H5/旧基座无此字段则跳过。 */
  sendPcmControl?: (event: { type: string }) => void
  asrEndpointMs: number
  /** 构造内容源（按客户端 playback.source）；测试可注入桩避免联网，缺省由装配层提供内置源。 */
  contentSourceFactory: ContentSourceFactory
  /** 把内容源适配成系统能力层 resolver；由装配层提供（核心不 import 具体源/resolver）。 */
  contentResolverFactory: ContentResolverFactory
  /** 构造内容执行器（音乐等业务）；由装配层提供，核心只认 ContentExecutor 接口。 */
  contentExecutorFactory: (deps: ContentExecutorDeps) => ContentExecutor
  /** dash 依赖（needsProxy 等）由装配层注入，核心不 import 具体内容域。 */
  contentDashDeps: ContentDashDeps
  /** 候选检索器（MusicBrainz）；测试可注入桩避免联网。 */
  candidateFetcher?: ContentCandidateFetcher
  /** ASR 同音错字纠正（定稿时当场纠，让「我说」框显示正确文字）。测试可注入桩；缺省用内置 AsrCorrector。 */
  asrCorrect?: (text: string) => string
  /** 外部音频本地短链缓存：下载 mp3 落盘返回 /media/s/<key>.mp3。测试默认 no-op（返回 null→回退原 url）。 */
  mediaCache?: (url: string, fetcher?: MediaFetcher) => Promise<string | null>
  /** 单轮 LLM 超时（毫秒）：超时主动舍弃本轮、断开下行播放、立即播友好兜底。测试注入更小值。 */
  llmTimeoutMs?: number
  /** TTS 帧间看门狗（毫秒）：上游挂起不产帧时断开本句，对话链绝不卡死。测试注入更小值。 */
  ttsFrameGapMs?: number
  /**
   * 设备稳定标识（来自客户端上报的 deviceId）；用于命令日志/会话落库归属设备。
   * 缺省空：旧客户端未上报，会话不进注册表、不复用。
   */
  deviceId?: string | null
  /** 会话显式结束（session.end）时回调：控制器据此从注册表移除，下次 start 视为全新 */
  onEnded?: () => void
  /** 懒加载定位的等待超时（毫秒）：客户端取不到/拒绝/离线时兑现为 null；测试可压短 */
  locationRequestTimeoutMs?: number
  /** 网关运行配置：用于会话建连时一次性探测 ASR/TTS/LLM 就绪状态，未就绪则下发提示音。
   *  注入了 capabilityProbe 时可省略（测试用）；生产路径始终传入。 */
  config?: GatewayConfig
  /**
   * 能力就绪探测（返回各能力 reachable 与否）；缺省走网关 /api/health 同一套带缓存逻辑。
   * 测试可注入桩，避免真打 ASR/TTS/LLM 服务、又能精确控制「哪些能力不可用」。
   */
  capabilityProbe?: () => Promise<import('./health').HealthReport | null>
  /** 自动记忆合并（摘要）触发阈值：记忆条数达到此值才周期性合并去重（缺省见模块常量） */
  consolidateThreshold?: number
  /** 自动记忆合并（摘要）频率：每这么多次抽取触发一次合并（缺省见模块常量） */
  consolidateEvery?: number
}

export class VoiceSessionService {
  private active = false
  private cancelled = false
  /**
   * 「跳过当前句」标志：播报/思考中重新喊唤醒词时置位，只让当前这句的在途下发停止，
   * 不 ++turn、不置 cancelled、不清队列——runTurn 的 while 据此继续消费下一句。
   * 与 cancelled 正交：cancelled 作废整条链，skipRequested 只作废链里的当前一项。
   * 每句在 runTurn 循环顶部复位。
   */
  private skipRequested = false
  /** 当前是否有一轮回答在跑（含思考、生成、播报） */
  private processing = false
  private endpointTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 独立的静音兜底定稿定时器（2026-11-26）。与 endpointTimer 分开：后者被 vad.voiced
   * 反复续期，背景音乐下永不到期；本 timer 只随「出新字」顺延，停说后到点必定定稿。
   * 首个有效 partial 时启动、每次出新字 clear+重设、到点直接入 finalizeChain。
   */
  private finalizeFallbackTimer: ReturnType<typeof setTimeout> | null = null
  /** 本轮是否已因 partial 兜底条件（完整句/字数上限）强制定稿过，防同轮重复定稿。 */
  private forcedFinalizeThisTurn = false
  /** partial 兜底定稿的字数上限：来自设置页「播放设置」，缺省 30。见 maybeForceFinalizeByPartial。 */
  private finalizeMaxChars = 30
  /** partial 兜底定稿的有字超时（ms）：出了字但多久仍无 final 就强制定稿，缺省 10000。 */
  private finalizeTimeoutMs = 10000
  /** 并行 TTS 合成数上限：来自设置页「播放设置」，缺省 4，防并发打满 TTS 后端。 */
  private ttsConcurrency = 4
  /** 活跃的播报队列（主轮+兜底可能并存）：打断/结束/超时时统一 abort 在途合成。 */
  private readonly activeSpeechQueues = new Set<SpeechQueue>()
  /**
   * 报表口播（2026-11-26）：问数 MCP 工具慢，LLM 流先 done 无文字，工具结果迟到时补一句
   * 固定口播。processing=true 时暂存 pending 交 runTurn 消费；reportCueTurn/lastReportSig 双重去重。
   */
  private pendingReportCue = false
  private reportCueTurn = -1
  private lastReportSig = ''
  /**
   * 【首字提速·2026-11-27】TTS 连接预热时间戳。
   * 真机诊断铁证：首句 ttfb=3079ms、后续句仅 283ms——设备端到 TTS 服务的 TLS 建连占了首字
   * 延迟的大头（连接池复用后立刻变快）。用户说完到播报之间 LLM 思考 1–3s 正好用来建连：
   * 定稿即异步发一个极短合成并丢弃，正式合成时连接已就绪。失败静默、绝不影响主链。
   */
  private ttsWarmupAt = 0
  /**
   * 预热保活定时器：连接池 keep-alive 约 4s，而 LLM 思考常 5–15s（问数工具更久），
   * 一次性预热会在正式合成前失效（实测首句仍 1249ms、ttfb 1125ms 重新建连）。
   * 思考期间每 3s 预热一次保活，第一句真正合成时停——首句 ttfb 稳定在几百毫秒。
   */
  private ttsWarmupTimer: ReturnType<typeof setInterval> | null = null
  /** 本轮预热次数：上限 20（约 60s）。问数工具可能思考很久，避免无限刷预热请求。 */
  private ttsWarmupCount = 0
  /** 本轮首个有效 partial 的时间戳（有字超时兜底用），0=本轮还没有字。 */
  private firstPartialAt = 0
  /** 【2026-11-27·快速出字】本轮是否已下发 asr.speech-start（VAD 开口占位）：防 preroll 多帧重复发。 */
  private speechStartSent = false
  /** 本轮最近一次真实人声（vad.voiced）的时间戳：完整句兜底据此判断用户是否真的停说了。 */
  private lastVoicedAtMs = 0
  /** 上次下发过的 partial 文本：仅新文本才续期端点，重复文本不算"还在出字"。 */
  private lastAsrPartialText = ''
  /** 【2026-11-27】本轮是否已有成功定稿（非空文本已下发给 LLM）。用于拦「重复定稿」：
   *  真机铁证 14:00:55 成功定稿「统计下各年级的班级数量。」进了问数，14:00:56 又来一次空定稿，
   *  G 兜底误判 noSpeech 播「没听清」——字都出来了却说没听清。已有成功定稿时空定稿直接静默丢弃。 */
  private roundHadFinalText = false
  /** 会话级时间预算（设置页「超时设置」下发，已按范围收敛）；缺省用 timeouts.ts 默认值。 */
  private timeouts: ResolvedTimeouts = resolveSessionTimeouts()
  private lang: Lang = 'zh-CN'
  /** 用户时区（IANA），时间类工具按它返回；缺省东 8 区 */
  private timezone = 'Asia/Shanghai'
  /** 设备最近一次上报的位置；位置类工具实时读取它 */
  private location: LocationInfo | null = null
  /** 懒加载定位：位置/天气工具需要位置但会话尚无时，挂起的 resolver；到达后统一兑现 */
  private pendingLocation: Array<(loc: LocationInfo | null) => void> = []
  /** 是否已向客户端发过 client.location.request（避免并发工具重复下发） */
  private locationRequestSent = false
  private locationRequestTimer: ReturnType<typeof setTimeout> | null = null
  /** 音乐播放源：无配置、始终可用（SomaFM 电台 + B 站搜索兜底），随会话构建 */
  private musicSource: ContentSource | undefined = undefined
  /**
   * 最后一次播放的百科/诗词媒体（tts）：「重新播放」要重现它而不是找歌。
   * 记下重播所需的全部字段——音频 url/本地短链、封面、字幕行、标题；音乐重播仍走 lastTrack。
   */
  private lastTtsMedia: {
    url: string; title: string; audioPath?: string; cover?: string;
    lines: Array<{ time: number; text: string }>
  } | null = null
  /** 最近一次 session.start 带下来的语音来源配置：供 announceCapabilityProblems 按「实际会用的那套能力」
   *  探测就绪状态（而非永远探测网关默认的内置），与 /api/health 的 provider-aware 探测保持一致。 */
  private lastVoice: VoiceConfig | undefined = undefined
  /**
   * 分批 TTS 正在下发中（SpeechQueue 未 drain 完）。逐批流水线播放时，批与批之间原生会检测到
   * 短暂静默而误发 playback_done；此时不能当成"整轮播完"去 resolvePlayback / 发 tts.idle，
   * 否则前端提前收尾（状态变"本轮完成/正在听"）、runTurn 提前推进、退下后 cancelled 掐掉剩余批次。
   * 只有全部批次下发完（ttsDispatching=false）后到来的 playback_done 才是真播完。
   */
  private ttsDispatching = false
  /** 跨轮记忆相关引用（来自设备长期记忆），首次建连时拉取并缓存，重武装时复用，避免重复拉取。 */
  private memoryStore: MemoryStore | undefined = undefined
  private memoryContext: string | undefined = undefined
  /** 上次建 agent 用的 LLM 配置指纹：重武装时若来源未变则保留原 agent（对话历史不丢），
   *  仅当来源真变了（如切到 DashScope）才重建 LLM 客户端，让「切换来源」立即生效。 */
  private lastLlmKey: string | null = null
  /** 默认循环播放次数（含当前这一遍）；0/1 表示不循环，缺省 3。每次新播放经 media.play 的 loop 带入。 */
  private defaultLoop = 3
  /** 默认播放音量（0–1），缺省 0.5；每次新播放开始时经 media.volume 下发，供「调大/调小」相对增减。 */
  private defaultVolume = 0.5
  /** 是否自动循环播放：开启后每次新播放默认按 defaultLoop 遍数循环；关闭（缺省）则只在显式「循环 N 遍」或手动循环时才循环。 */
  private autoLoop = false
  /** 自动字幕开关：来自客户端设置页 session.start.playback.autoSubtitle，缺省开启。经 player deps 读取。 */
  private autoSubtitle = true
  /** 自动记忆（自动抽取）开关：来自客户端设置页 session.start.memory.auto，缺省关。开启时助手才会主动沉淀长期记忆。 */
  private autoMemory = false
  /** 自动记忆合并（摘要）阈值：来自客户端设置页 session.start.memory.consolidateThreshold，缺省走模块常量/网关配置。 */
  private consolidateThreshold = DEFAULT_CONSOLIDATE_THRESHOLD
  /** 自动记忆合并（摘要）频率：来自客户端设置页 session.start.memory.consolidateEvery，缺省走模块常量/网关配置。 */
  private consolidateEvery = DEFAULT_CONSOLIDATE_EVERY
  /** 最近几句用户原话（仅真实对话轮次）：作为抽取引擎的上下文，判断哪些事实值得长期记住。 */
  private recentUserTurns: string[] = []
  /** 自动抽取累计次数：用于节流合并（摘要）触发频率。 */
  private autoExtractRuns = 0
  /**
   * 本次会话的 skill 实例（由 deps.skillModules 各 create 一个）。偏好追问等业务规则
   * 已迁进 skill，状态在实例闭包里；网关只在对应时机按序调用生命周期钩子。
   */
  private skills: Skill[] = []
  /** 所有启用 skill 的提示词片段拼接结果（构造 agent 时一次算好，传给 agentFactory）。 */
  private skillPromptAddon = ''
  /**
   * 当前打开的结构化详情上下文（通用，不绑死业务 kind）：打开详情时设、关闭/换商品/会话结束时清。
   * 每轮 reply 前注入 LLM systemPrompt，使助手能基于当前详情介绍、围绕它聊天。
   * 存在会话层而非 skill 闭包，确保重武装/切来源重建 agent 时不丢。
   */
  private detailContext: DetailContext | null = null
  private mode: 'wake' | 'dialog' = 'dialog'
  private sessionRowId = 0
  private agent: AgentService | null = null
  /** MCP 服务器列表：来自客户端 session.start.mcp.servers，建连时交给 agentFactory 注册进工具箱；重建/结束时据此关闭旧客户端。 */
  private mcpServers: McpServerConfig[] = []
  /** MCP 连接失败重试次数（设置页可配，0=不重试，缺省 2）：传给 agentFactory 注册时重连。 */
  private mcpRetryCount = 2
  /** MCP session 定时探活间隔（毫秒），缺省 30s：服务端重启后 session 失效靠它自动发现并重连。 */
  private mcpSessionCheckMs = 30000
  /** 【2026-11-27】远端 Skill 动态加载：设置页开关 + 重试次数（来自 session.start.skill）。 */
  private skillEnabled = true
  private skillRetryCount = 2
  private readonly deviceId: string | null = null
  /** 本次会话的 ASR / TTS 实例：在 start() 里按客户端设置的语音配置构建（地址/密钥/参数来自设置） */
  private asr!: AsrProvider
  private tts!: TtsProvider
  /**
   * 客户端持续上行（含静音），所以句末不再靠「收不到数据」判断：
   * 只有 VAD 判为语音的帧才喂给 ASR，最后一个人声帧之后静音够久才定稿。
   */
  private readonly vad = new EnergyVad()
  /**
   * 播报期软件回声消除：用下发的 TTS 作参考，从上行采集里减掉扬声器回声，只留真人插话再送 VAD/ASR。
   * 原生/AEC 硬件消不干净的 TTS 回声是「播报期插话识别成 TTS 内容」的根因，这里在网关侧补上。
   */
  private readonly aec = new EchoCanceller()
  /** 本句是否推过 TTS 参考（没推参考时 AEC 输出=原样，避免非播报期误处理）。 */
  private aecActive = false
  /** 轮次编号：旧轮的在途回调据此作废，避免两轮抢着发事件。 */
  private turn = 0
  /** 是否已经给客户端发过 tts.start（音频帧下发中）。 */
  private speaking = false
  /**
   * 客户端还在播这一句：从 tts.start 起，到 playback_done 回执（或超时）为止。
   * 比 speaking 更晚结束 —— tts.end 只代表下发完，尾音还在扬声器里，
   * 这段时间的上行帧照样是回声，门控必须继续生效。
   */
  private playbackPending = false
  /** AEC 失效兜底：连续被自己的回声打断就降级成半双工。 */
  private readonly echo = new EchoGuard()
  /** 当前是否已通知客户端处于半双工，避免重复下发。 */
  private halfDuplex = false
  // 【2026-11-24 砍插话+duck】删除 ducked / bargeInDuringPlayback / duckReleaseTimer 三字段，
  // 连同 updateDuck/setDuck/forceFeed/bargeIn 整条"播报期插话"链。播报期上行已静音，
  // 用户的打断只靠端侧 KWS 喊唤醒词（session.cancel），ASR 不再在播报期收声。
  /** 当前轮还没播完时识别到的用户插话，播完后依次交给大模型。 */
  private readonly queue: string[] = []
  /** 最近送进 TTS 的原文，用于把「收回来的自己的声音」判成回声丢弃。 */
  private readonly spoken: string[] = []
  /** 最近几句"用户自己说过的话"（定稿）。用于拦播报期的尾音重复定稿：
   *  真机铁证 2026-11-24：用户说"今天的天气怎么样？"定稿后，尾部"今天的天气。"的音频
   *  被 ASR 缓存 3 秒、在播报期才定稿(pb=true)，被当插话入队出现"1 条排队"。
   *  这不是回声（rms 真人级 0.07、不在 spoken 里），是用户自己话的延迟尾音。 */
  private readonly userSaid: string[] = []
  /**
   * 最后一次下发音频之后的回声保护窗口（毫秒）：窗口内定稿的文本一律按回声对待。
   * 播放结束（含被打断）后仍留一小段尾巴，盖住扬声器余音经空气/回路传回麦克风的延迟。
   */
  /** 本轮已下发的音频字节数，用于估算播放时长做握手超时兜底。 */
  private downlinkBytes = 0
  /**
   * 本次播放窗口是否已发过 tts.idle。armPlaybackWait（每句开头）清零，emitTtsIdle 置位。
   * 正常由原生 playback_done 回执发一次；iOS 曾出现原生打了「TTS idle detected」但回执没到网关
   * （真机铁证：syslog 有 idle、网关 diag 无 PB-DONE），导致前端永远等不到 tts.idle、卡在
   * 「正在播报」直到 watchdog 强制收尾，此时会话已被 T1/T2 退下 → 变成「正在听」却识别不了。
   * 兜底：播放计时器按已下发字节估算音频播完后，若回执仍没来就补发一次。幂等保证一轮只发一次，
   * Android 回执正常时兜底计时器已被清掉、永不触发——对 Android 零影响。
   */
  private ttsIdleSentForTurn = false
  /** 等待客户端「播完」回执的 resolve；processing 会一直保持到它触发。
   *  参数 fallback=true 表示计时器自然到期（回执可能丢失），需补发 tts.idle；
   *  false 表示原生回执已到或主动取消，不要补发。 */
  private playbackResolve: ((fallback: boolean) => void) | null = null
  private playbackTimer: ReturnType<typeof setTimeout> | null = null
  /** 定稿串行链：多个 endpoint 定时器重叠时逐句处理，不丢句也不抢同一段缓冲。 */
  private finalizeChain: Promise<void> = Promise.resolve()

  /**
   * 媒体播放系统能力（唯一实例）：skill 与 play_media 工具共用，状态唯一。
   * send 用闭包指向 deps.send——bindTransport 换连接后仍能下发到存活 socket。
   */
  private media: MediaPlaybackCapability
  /** 通用媒体控制（系统能力，非 skill）：音量/字幕/播放模式/pause/resume/stop/replay。 */
  private mediaControl!: MediaControl // start() 里按当前 lang 构造
  /** 内容播放执行器（由装配层注入实现）：选曲/候选/口播，核心只认通用接口。 */
  private content!: ContentExecutor // start() 里构造

  constructor(private readonly deps: VoiceSessionDeps) {
    this.deviceId = deps.deviceId ?? null
    const mediaDeps = createMediaPlaybackDeps({
      send: (e) => this.deps.send(e),
      ensureAdtsFile,
      needsProxy: this.deps.contentDashDeps.needsProxy,
      adtsKeyFor,
    })
    // 媒体解析能力用 getter 延迟读当前 musicSource（session.playback.source 在 session.start 才确定，
    // 且切换来源后要立即生效）；换源只换 source，能力层与 skill 都不动。
    mediaDeps.resolver = {
      resolve: (params) => this.musicResolver().resolve(params),
      next: (params) => this.musicResolver().next?.(params) ?? Promise.resolve(null),
      getSubtitle: (title, artist) => this.musicResolver().getSubtitle?.(title, artist) ?? Promise.resolve(null),
    }
    this.media = new MediaPlaybackCapability(mediaDeps)
  }

  /** resolver 缓存：源变了（切换来源）才重建，其余时候复用。 */
  private cachedMusicSource: ContentSource | undefined = undefined
  private cachedMusicResolver: MediaResolver | undefined = undefined

  /** 按当前内容源取 MediaResolver（换源即时生效，能力层/skill 不感知）。 */
  private musicResolver(): MediaResolver {
    if (!this.musicSource) {
      // 无源：返回空 resolver，高层方法会解析失败、由调用方回退 LLM（不谎报「没这首歌」）
      return { resolve: async () => null }
    }
    if (this.cachedMusicSource !== this.musicSource || !this.cachedMusicResolver) {
      const resolver = this.deps.contentResolverFactory(this.musicSource)
      this.cachedMusicSource = this.musicSource
      this.cachedMusicResolver = resolver
      return resolver
    }
    return this.cachedMusicResolver
  }

  /**
   * 重新挂载传输闭包：同一设备重连时，复用旧会话实例但换成新连接的 ws 收发。
   * 控制器在每次新建/复用连接后调用，确保 send/sendAudio 指向当前存活的 socket。
   */
  bindTransport(send: (event: ServerEvent) => void, sendAudio: (bytes: Uint8Array) => void): void {
    this.deps.send = send
    this.deps.sendAudio = sendAudio
  }

  handleText(raw: string): void {
    let msg: ClientMessage
    try {
      msg = JSON.parse(raw) as ClientMessage
    } catch {
      bargeDiag(`CTRL-PARSE-FAIL raw=${raw.slice(0, 160)}`)
      this.sendError('LLM_ERROR', '无法解析控制消息')
      return
    }
    switch (msg.type) {
      case 'session.start':
        this.location = msg.location ?? null
        // 音乐播放源：来自客户端设置页（session.start.playback.source），缺省百度；
        // 始终可用（SomaFM 电台 + B 站搜索兜底），音乐工具始终注册。
        this.musicSource = this.deps.contentSourceFactory(msg.playback?.source)
        // 自动字幕开关：来自客户端设置页（session.start.playback.autoSubtitle），缺省开启。
        this.autoSubtitle = msg.playback?.autoSubtitle ?? true
        // 默认循环次数 / 默认音量：来自客户端设置页（session.start.playback），缺省 3 / 0.5；
        // 不合法值归一到安全默认：循环次数取非负整数（0/1 均表示不循环），音量收敛到 [0,1]。
        // 音量状态以默认值为起点，后续语音「调大/调小」在其上相对增减。
        const pb = msg.playback
        this.defaultLoop = typeof pb?.defaultLoop === 'number' ? Math.max(0, Math.floor(pb.defaultLoop)) : 3
        this.defaultVolume = typeof pb?.defaultVolume === 'number' ? Math.min(1, Math.max(0, pb.defaultVolume)) : 0.5
        this.autoLoop = typeof pb?.autoLoop === 'boolean' ? pb.autoLoop : false
        // partial 兜底定稿字数上限：来自设置页「播放设置」，缺省 30；合法范围 10–200，防误配。
        this.finalizeMaxChars = typeof pb?.finalizeMaxChars === 'number'
          ? Math.min(200, Math.max(10, Math.floor(pb.finalizeMaxChars))) : 30
        // 有字超时兜底：缺省 10000ms，合法范围 2000–60000。
        this.finalizeTimeoutMs = typeof pb?.finalizeTimeoutMs === 'number'
          ? Math.min(60000, Math.max(2000, Math.floor(pb.finalizeTimeoutMs))) : 10000
        // 并行 TTS 合成数上限：来自设置页「播放设置」，缺省 4；合法范围 1–10，防并发打满 TTS 后端。
        this.ttsConcurrency = typeof pb?.ttsConcurrency === 'number'
          ? Math.min(10, Math.max(1, Math.floor(pb.ttsConcurrency))) : 4
        this.media.syncVolumeFromClient(this.defaultVolume)
        // 自动记忆开关：来自客户端设置页（session.start.memory.auto），缺省关。
        // 仅控制助手是否主动沉淀长期记忆；手动指令（记录下 / 帮我记 等）始终生效。
        this.autoMemory = typeof msg.memory?.auto === 'boolean' ? msg.memory.auto : false
        // 合并（摘要）阈值/频率：优先用客户端设置页下发的 per-session 值（非负整数，0 表示每轮都合并），
        // 否则回退到网关运行配置（VoiceSessionDeps 注入），再不行用模块常量。收敛到 >=0 的整数。
        const toPosInt = (v: unknown, fallback: number): number => {
          const n = Number(v)
          return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
        }
        this.consolidateThreshold = toPosInt(msg.memory?.consolidateThreshold, this.deps.consolidateThreshold ?? DEFAULT_CONSOLIDATE_THRESHOLD)
        this.consolidateEvery = toPosInt(msg.memory?.consolidateEvery, this.deps.consolidateEvery ?? DEFAULT_CONSOLIDATE_EVERY)
        // MCP 服务器列表：来自客户端设置页（session.start.mcp.servers），缺省空（不连接任何服务器）。
        // 建连会话据此连上并把工具注册进助手工具箱；单个失败不影响会话（在 agentFactory 内跳过）。
        this.mcpServers = msg.mcp?.servers ?? []
        // MCP 连接重试次数：0-10 整数，缺省 2（老客户端未下发时也不至于不重试）；越界收敛。
        // 0 是合法值（用户明确不重试），不能用 || 缺省，要用 Number.isInteger+范围判断。
        const rawRetry = Number(msg.mcp?.retryCount)
        this.mcpRetryCount = Number.isInteger(rawRetry) && rawRetry >= 0 && rawRetry <= 10
          ? rawRetry : 2
        // session 探活间隔：5s~300s，缺省 30s；越界/非法回落默认。
        const rawCheck = Number(msg.mcp?.sessionCheckMs)
        this.mcpSessionCheckMs = Number.isFinite(rawCheck) && rawCheck >= 5000 && rawCheck <= 300000
          ? rawCheck : 30000
        // Skill 动态加载配置（设置页「Skill 设置」）：开关缺省 true，重试次数 0-10 缺省 2。
        this.skillEnabled = msg.skill?.enabled !== false
        const rawSkillRetry = Number(msg.skill?.retryCount)
        this.skillRetryCount = Number.isInteger(rawSkillRetry) && rawSkillRetry >= 0 && rawSkillRetry <= 10
          ? rawSkillRetry : 2
        // 时间预算：来自设置页「超时设置」；越界/非法值由 resolveSessionTimeouts 收敛。
        // 必须在 start() 之前，rearm 时要把这份预算带进 ASR/TTS 实例。
        this.timeouts = resolveSessionTimeouts(msg.timeouts)
        void this.start(msg.sessionId, msg.lang, msg.timezone, msg.mode, msg.voice)
        // ASR/TTS/LLM 未就绪时，网关没法用语音播报，改为下发预录提示音，让用户「听得见地」知道；
        // 探测有 15s 缓存，连重连/重唤醒都便宜，不每次真打服务。不下发具体文案（提示音已含人声）。
        void this.announceCapabilityProblems()
        break
      case 'session.location':
        // 连接后或位置变化时刷新最新位置，不影响其它会话状态；
        // 同时兑现所有挂起的位置请求（懒加载定位：工具等这次上报才继续）
        this.location = {
          latitude: msg.latitude,
          longitude: msg.longitude,
          address: msg.address,
        }
        this.resolvePendingLocation()
        break
      case 'session.playback':
        // 播放设置实时更新：设置页改了播放源后由客户端随本消息推来，
        // 立即按新 source 重建音乐源，无需重连/重唤醒即可生效（下次点歌/换一首就用新源）。
        // 缺省/未知值回退到百度，与 session.start 同一套解析逻辑。
        this.musicSource = this.deps.contentSourceFactory(msg.source)
        // 自动字幕开关实时切换：设置页打开/关闭后由客户端随本消息推来。
        if (typeof msg.autoSubtitle === 'boolean') this.autoSubtitle = msg.autoSubtitle
        // 默认循环次数 / 默认音量同样可随设置页实时刷新，下次新播放（点歌/换一首）即生效。
        if (typeof msg.defaultLoop === 'number') this.defaultLoop = Math.max(0, Math.floor(msg.defaultLoop))
        if (typeof msg.defaultVolume === 'number') this.defaultVolume = Math.min(1, Math.max(0, msg.defaultVolume))
        if (typeof msg.autoLoop === 'boolean') this.autoLoop = msg.autoLoop
        break
      case 'session.cancel':
        this.cancel()
        break
      case 'session.skip_current':
        bargeDiag(`SKIP-CURRENT recv drop=${msg.dropText ?? ''} pb=${this.playbackPending} proc=${this.processing} queue=${this.queue.length}`)
        this.skipCurrent(msg.dropText)
        break
      case 'session.end':
        this.end()
        break
      case 'session.playback_done':
        // 【2026-11-22 彻底修复】tts.idle 的唯一权威出口 = 原生播空回执。
        // 分批流水线播放时，批与批之间原生会检测到短暂静默而误发 playback_done——这不是真播完。
        // 若 ttsDispatching=true（还有批次在合成/下发中），忽略它：不 resolvePlayback、不发 tts.idle，
        // 否则前端提前收尾（状态变"本轮完成/正在听"）、runTurn 提前推进、退下后掐掉剩余批次。
        if (this.ttsDispatching) {
          bargeDiag(`PB-DONE IGNORED (分批间隙误判) pb=${this.playbackPending} queue=${this.queue.length} turn=${this.turn}`)
          break
        }
        bargeDiag(`PB-DONE recv pb=${this.playbackPending} queue=${this.queue.length} speaking=${this.speaking} ` +
          `turn=${this.turn} cancelled=${this.cancelled} downlink=${this.downlinkBytes} -> tts.idle`)
        this.resolvePlayback('pcm-done')
        this.emitTtsIdle('pcm-done')
        break
      case 'session.diag':
        // 临时诊断：客户端 onPcm 真实状态落盘（定位后移除）
        bargeDiag(
          `CLIENT state=${msg.state} speaking=${msg.speaking} cue=${msg.cue} `
          + `muted=${msg.muted} frames=${msg.frames} rms=${msg.rms} connected=${msg.connected} pb=${this.playbackPending}`
          + (msg.trace ? ` trace=${msg.trace}` : '')
        )
        break
      case 'music.next':
        // 客户端点「换一首 / 换个风格」（协议消息名保留）：委托内容执行器解析下一首。
        void this.content.nextFromClient(msg.genre)
        break
      case 'music.volume':
        // 客户端拖动滑块回执当前音量：保持网关音量状态同步，保证后续的「调大/调小」相对增减准确。
        if (Number.isFinite(Number(msg.volume))) {
          this.media.syncVolumeFromClient(Number(msg.volume))
        }
        break
      case 'client.detail':
        // 客户端打开/关闭单条详情：通用设当前详情上下文并广播 skill（如 detail_chat 反问要不要介绍）。
        // 不绑死业务 kind，商品/开源项目/未来的产品介绍都走这一条。
        void this.setCurrentDetail(
          msg.action === 'select'
            ? { kind: msg.kind, index: msg.index, title: msg.title, fields: msg.fields ?? [] }
            : null
        )
        break
    }
  }

  /**
   * 通用：设置/清除「当前详情上下文」并广播给所有 skill 的 onDetailOpen/onDetailClose 钩子。
   * 两条入口都汇聚到这里：客户端点详情（client.detail）、网关下发 media.detail(selectedIndex)
   * （见 sendDetailOpen 拦截）。不绑死业务 kind——任何详情类型都自动获得「反问介绍」等通用能力。
   */
  private async setCurrentDetail(context: DetailContext | null): Promise<void> {
    const prev = this.detailContext
    // 同一条详情重复 select 不重复反问（幂等）
    if (context && prev && prev.kind === context.kind && prev.index === context.index
        && prev.title === context.title && prev.fields.length === context.fields.length) return
    this.detailContext = context
    for (const skill of this.skills) {
      try {
        if (context) await skill.onDetailOpen?.(context)
        else await skill.onDetailClose?.()
      } catch (err) {
        console.warn('[skills] detail 钩子抛错，已跳过:', (err as Error)?.message)
      }
    }
  }

  /**
   * 拦截业务 skill 下发的「打开单条详情」事件（media.detail + selectedIndex），
   * 自动设当前详情上下文并广播——这样业务 skill 只管发详情，不写死任何「介绍」逻辑。
   * 从 items 里取选中项（1 起）的 title/fields 作通用上下文。
   */
  private noteDetailFromEvent(e: ServerEvent): void {
    if (e.type !== 'media.detail' || e.selectedIndex == null || !e.items.length) return
    const item = e.items.find((x) => x.index === e.selectedIndex) ?? e.items[e.selectedIndex - 1]
    if (!item) return
    void this.setCurrentDetail({
      kind: e.kind,
      index: e.selectedIndex,
      title: item.title,
      fields: (item.fields ?? []).map((f) => ({ label: f.label, value: f.value })),
    })
  }

  /**
   * 音乐/音量/记忆等「意图明确」的指令直连拦截，确定性落地、绕开大模型。
   * 复用于两处：
   *  - finalizeUtterance 的空闲实时定稿；
   *  - runTurn 里排队句的回放（否则排队句会被丢给大模型，由 skill 提示引导大模型播放，
   *    破坏「按歌手浏览要给候选列表让用户选」的直连行为）。
   * 调用方负责保证「不在播报中」（playbackPending=false）并自行下发 asr.final；
   * 不在此处再判 playbackPending/processing——回放时 processing 仍为 true 属正常。
   * 返回 true 表示已被直连命令消费。
   */
  private async handleDirectCommand(text: string): Promise<boolean> {
    // 通用媒体控制（音量/字幕/播放模式/pause/resume/stop/replay/loop）由系统能力层处理，
    // 与内容 skill 无关；内部 detect 顺序已保证 playMode/pause/stop 不被音乐 play 抢匹配。
    if (await this.mediaControl.handle(text)) return true
    // skill 调度放在这里（mediaControl 之后）：内容 skill 的 play 正则含裸
    // 「播放/放」，若提前会抢走「播放新闻/切换播放模式…」；放在这些守卫之后才安全。
    // 百科(33)/诗词(35) skill 排在音乐(40)之前，time/weather/auspicious 不含播放词不受影响。
    // 百科 skill 在好价（detectProductQuery，调度之后）之前被消费——「查百科」含「查」不会被好价误中。
    if (await this.dispatchDirectCommand(text)) return true
    // 裸内容兜底（"周杰伦"）：detect 未覆盖的单一名词，交 skill 的 onBareQuery。
    // 通用控制（pause/resume/stop/replay/loop）已由 mediaControl 在此前消费。
    if (await this.dispatchBareQuery(text)) return true
    // 商品/好价由 deals skill（priority 950，最靠后）在 dispatchDirectCommand 里消费，
    // 不抢记忆/音量/字幕/播放模式/音乐等既有直连命令。
    return false
  }

  /**
   * 时间/日期直连：本地时钟按会话时区取值，直接口播，零网络、零 LLM。
   * 按识别出的意图分流——问时间只报时分；问日期（星期几 / 几月几号）必须报全
   * 「X年X月X日 星期X」；两样都问就都报。日期文案按 lang 本地化（weekday 由 Intl 产出）。
   */


  /**
   * 通用自动学习（数据源直连）：把"识别词 → 数据源返回的规范词"交给 autoLearn 引擎。
   * 引擎按已注册规则判断学什么（同音纠错是第一条），直连层不关心具体规则。
   * 百科/诗词等数据源会把识别词纠正成规范词（李存旭→李存勖、滕王格世→滕王阁序），
   * 这是现成的学习信号，不必等 LLM 调工具（本地小模型不支持 function calling）。
   */
  private async autoLearnCorrection(wrong: string | null, correct: string | null): Promise<void> {
    const w = (wrong ?? '').trim()
    const c = (correct ?? '').trim()
    if (!w || !c || w === c) return
    const syncer = this.deps.correctionSyncer
    if (!syncer) return
    try {
      // 引擎命中时会统一打带 source/rule 的 AUTO-LEARN 日志，这里不再重复打
      await syncer.autoLearn(w, c, { source: 'direct' })
    } catch {
      // 学习失败不影响主流程
    }
  }

  /**
   * 首次 start 时构造 skill 实例（含提示词片段）。ctx 用 getter 读会话的当前值——
   * skill 生命周期可能跨重武装（agent/memoryStore 会变），getter 保证它总拿到最新的。
   * 已在 onSessionReset('cancel'/'end') 里清状态，但实例本身保留（重武装不丢跨轮上下文，
   * 与旧的 pendingMemory 语义一致）。
   */
  private ensureSkills(): void {
    if (this.skills.length > 0) return
    const modules = this.deps.skillModules ?? []
    if (modules.length === 0) return
    const self = this
    const ctx: SkillContext = {
      get lang() { return self.lang },
      get timezone() { return self.timezone },
      get deviceId() { return self.deviceId },
      get data() { return self.deps.data },
      get memoryStore() { return self.memoryStore },
      get agent() { return self.agent },
      // 包装 send：任何 skill 下发「打开单条详情」(media.detail + selectedIndex) 都自动
      // 设当前详情上下文并广播，业务 skill 零改动即获得「反问介绍」等通用能力，不写死业务。
      send: (e) => {
        self.noteDetailFromEvent(e)
        self.deps.send(e)
      },
      speak: (t) => self.speakReply(t),
      queueRemaining: () => self.queue.length,
      getLocation: () => self.getLocation(),
      requestClientLocation: () => self.requestClientLocation(),
      // 媒体播放系统能力：skill 与工具共用这一个实例，状态唯一。
      media: self.media,
      // 内容播放请求：内容 skill 识别意图后委托通用执行器（实现由装配层注入）。
      content: {
        play: async (text) => { await self.content.run('play', text); return true },
        next: async (text) => { await self.content.run('next', text); return true },
        recommend: async (text) => { await self.content.run('recommend', text); return true },
        // 选号由核心在 finalizeUtterance 的回声比对前调 player.selectCandidate，这里返回 false 避免重复消费。
        select: async () => false,
        setCandidates: (items, query) => self.content.setCandidates(items, query),
        clearDeals: () => self.dispatchClearOtherCandidates(),
      },
      // 通用内容能力（音频落盘/时长/dash 短链）：skill 只调能力，不自己实现。
      mediaTools: {
        cacheAudio: (url) => (self.deps.mediaCache ?? cacheExternalAudio)(url),
        audioDuration: (path) => getCachedAudioDuration(path),
        ensureAdts: (raw) => ensureAdtsFile(raw),
        adtsKey: (raw) => adtsKeyFor(raw),
      },
      // 跨业务状态由核心持有：百科/诗词的「重新播放」记忆 + ASR 同音纠错学习。
      rememberTtsMedia: (media) => { self.lastTtsMedia = media },
      autoLearn: (wrong, correct) => self.autoLearnCorrection(wrong, correct),
      // 长期记忆偏好关键词（纯读取）：各内容 skill 在无明确内容时据此个性化推荐，好价据此排序。
      getPreferenceKeywords: async () => {
        try {
          return preferenceKeywords((await self.memoryStore?.list()) ?? [])
        } catch {
          return []
        }
      },
    }
    this.skills = modules.map((m) => m.create(ctx))
    this.skillPromptAddon = skillPromptAddon(modules, self.lang)
  }

  /**
   * 【2026-11-27 远端 Skill 动态加载】从 19529 拉 skill 清单+正文，追加到 skillPromptAddon
   * （本地 skill 片段已在 ensureSkills 算好）。失败静默、不影响助手其余能力。
   * @param voice 来自 session.start 的服务地址/密钥（skill 接口与语音同源）
   */
  private async loadRemoteSkillAddon(voice?: VoiceConfig): Promise<void> {
    if (!this.skillEnabled) return
    const baseUrl = (voice?.url ?? '').trim()
    if (!baseUrl) return
    const { skills } = await fetchRemoteSkills(baseUrl, voice?.apiKey || undefined, this.skillRetryCount)
    const addon = skillsToPromptAddon(skills)
    if (addon) this.skillPromptAddon = this.skillPromptAddon
      ? `${this.skillPromptAddon}\n${addon}` : addon
  }

  /**
   * 直连意图调度：按 skill 的 priority 升序（ensureSkills 已排序）依次询问 onDirectCommand，
   * 任一 skill 返回 consumed=true 即短路，不再走后续 skill / LLM。
   * 业务规则全在各 skill 内；这里只做调度，不含任何意图识别或执行逻辑。
   * 单个 skill 抛错吞掉、继续下一个，不拖垮会话（同 MCP 的失败跳过）。
   */
  private async dispatchDirectCommand(text: string): Promise<boolean> {
    for (const skill of this.skills) {
      try {
        const r = await skill.onDirectCommand?.(text)
        if (r?.consumed) return true
      } catch (err) {
        console.warn('[skills] onDirectCommand 抛错，已跳过:', (err as Error)?.message)
      }
    }
    return false
  }

  /** 裸内容查询兜底：按 priority 依次询问 skill 的 onBareQuery（网关不 import 具体裸查询识别）。 */
  private async dispatchBareQuery(text: string): Promise<boolean> {
    for (const skill of this.skills) {
      try {
        if (await skill.onBareQuery?.(text)) return true
      } catch (err) {
        console.warn('[skills] onBareQuery 抛错，已跳过:', (err as Error)?.message)
      }
    }
    return false
  }

  /** 通用执行器选中带 bvid 的候选后，按序问 skill 谁能播这条外部视频音轨。 */
  private async dispatchExternalVideo(c: { bvid?: string; title: string; cover?: string }): Promise<void> {
    for (const skill of this.skills) {
      try {
        if (await skill.playExternalVideo?.(c)) return
      } catch (err) {
        console.warn('[skills] playExternalVideo 抛错，已跳过:', (err as Error)?.message)
      }
    }
  }

  /** 通用媒体 stop 时通知所有 skill 清跨轮播放上下文（新闻待选列表等）。 */
  private dispatchMediaStop(): void {
    for (const skill of this.skills) {
      try {
        skill.onMediaStop?.()
      } catch (err) {
        console.warn('[skills] onMediaStop 抛错，已跳过:', (err as Error)?.message)
      }
    }
  }

  /** 是否有 skill 挂起了语音报号可选候选（商品列表等），供幻觉判断放行单字数字。 */
  private anySkillHasCandidates(): boolean {
    return this.skills.some((s) => s.hasCandidates?.() === true)
  }

  /** 定稿时语音选择某 skill 的候选（商品「第二件」），须早于回声比对调用。 */
  private async dispatchCandidateSelection(text: string): Promise<boolean> {
    for (const skill of this.skills) {
      try {
        if (await skill.onCandidateSelection?.(text)) return true
      } catch (err) {
        console.warn('[skills] onCandidateSelection 抛错，已跳过:', (err as Error)?.message)
      }
    }
    return false
  }

  /** 设置内容候选时清掉其它 skill 的候选（商品/音乐互斥）。 */
  private dispatchClearOtherCandidates(): void {
    for (const skill of this.skills) {
      try {
        skill.clearCandidates?.()
      } catch (err) {
        console.warn('[skills] clearCandidates 抛错，已跳过:', (err as Error)?.message)
      }
    }
  }

  /**
   * 一句定稿时按序调用所有 skill 的 onFinalize。任一 skill 返回 consumed=true 即表示这句
   * 被它消费，网关不再走后续直连命令 / LLM。单个 skill 抛错吞掉，不拖垮会话（同 MCP）。
   */
  private async dispatchFinalize(text: string): Promise<boolean> {
    for (const skill of this.skills) {
      try {
        const r = await skill.onFinalize?.(text)
        if (r?.consumed) return true
      } catch (err) {
        console.warn('[skills] onFinalize 抛错，已跳过:', (err as Error)?.message)
      }
    }
    return false
  }

  /** LLM 文本收尾时收集所有 skill 要追加的追问，按顺序拼成一段（同 TTS 链、无停顿）。 */
  private dispatchAgentReply(text: string, full: string): string {
    const parts: string[] = []
    for (const skill of this.skills) {
      try {
        const t = skill.onAgentReply?.(text, full)?.appendTts
        if (t) parts.push(t)
      } catch (err) {
        console.warn('[skills] onAgentReply 抛错，已跳过:', (err as Error)?.message)
      }
    }
    return parts.join('')
  }

  /**
   * 详情「要不要介绍」确认：在 dispatchFinalize 之前优先调用，避免 preference 等 skill
   * 抢先消费「好」。任一 skill 返回 consumed=true 即短路，不再走普通定稿/LLM。
   */
  private async dispatchIntroConfirm(text: string): Promise<boolean> {
    for (const skill of this.skills) {
      try {
        const r = await skill.onIntroConfirm?.(text)
        if (r?.consumed) return true
      } catch (err) {
        console.warn('[skills] onIntroConfirm 抛错，已跳过:', (err as Error)?.message)
      }
    }
    return false
  }

  /** 一句播完后按序调用所有 skill 的 onAfterSpeak（兜底追问）。 */
  private async dispatchAfterSpeak(text: string): Promise<void> {
    for (const skill of this.skills) {
      try {
        await skill.onAfterSpeak?.(text)
      } catch (err) {
        console.warn('[skills] onAfterSpeak 抛错，已跳过:', (err as Error)?.message)
      }
    }
  }

  /** 会话取消/结束/重武装时通知所有 skill 清状态。 */
  private dispatchSessionReset(reason: 'cancel' | 'end' | 'start'): void {
    for (const skill of this.skills) {
      try {
        skill.onSessionReset?.(reason)
      } catch (err) {
        console.warn('[skills] onSessionReset 抛错，已跳过:', (err as Error)?.message)
      }
    }
  }

  /** 记录本轮用户原话（仅真实对话轮次），供抽取引擎作为最近上下文；最多保留最近若干句。 */
  private pushUserTurn(text: string): void {
    const t = (text ?? '').trim()
    if (!t) return
    this.recentUserTurns.push(t)
    if (this.recentUserTurns.length > MAX_HISTORY_TURNS) this.recentUserTurns.shift()
  }

  /**
   * 自动记忆：开关开启时，每轮真实对话结束后异步抽取并沉淀长期记忆（不阻塞语音播报）。
   * - 抽取：把最近几句用户原话交给抽取引擎，得到可长期记住的稳定事实，按 key 覆盖写入。
   * - 摘要：记忆较多时周期性合并去重，避免无限膨胀；合并结果只会更少或持平，绝不放空。
   * 失败静默丢弃、不影响正常对话；抽取是异步的，会话若立刻结束可能来不及落库（下一轮再补）。
   */
  private async runAutoMemory(): Promise<void> {
    if (!this.autoMemory || !this.memoryStore || !this.agent) return
    try {
      const existing = await this.memoryStore.list()
      const extracted = await this.agent.extractMemories(this.recentUserTurns.slice(), existing)
      if (extracted.length === 0) return
      for (const e of extracted) {
        await this.memoryStore.save(e.key, e.value)
      }
      // 合并（摘要）：条数达标且每 N 轮触发一次；要求合并后条数 ≤ 合并前，防止模型误删把记忆清空。
      // 阈值/频率来自客户端设置页下发（per-session），回退网关运行配置，再回退模块常量，便于调参、不写死。
      const threshold = this.consolidateThreshold
      const every = this.consolidateEvery
      const total = existing.length + extracted.length
      this.autoExtractRuns += 1
      if (total >= threshold && this.autoExtractRuns % every === 0) {
        const latest = await this.memoryStore.list()
        const consolidated = await this.agent.consolidateMemories(latest)
        if (consolidated.length > 0 && consolidated.length <= latest.length) {
          await this.memoryStore.forget()
          for (const e of consolidated) await this.memoryStore.save(e.key, e.value)
        }
      }
    } catch {
      // 自动记忆失败不影响正常对话：静默丢弃，下一轮再试
    }
  }

  /**
   * 口播一句短确认：复用 TTS 下发链路（tts.start → 流式 → tts.end），不进 LLM。
   * 两种语境：
   * - 空闲直连（finalize 链，processing=false）：自管 turn 与播放等待（arm + tighten + await）。
   * - runTurn 串行链内（直连命令回放 / LLM 超时兜底，processing=true）：turn 与播放等待都归
   *   runTurn——这里绝不 ++this.turn（会把 runTurn 的 turn 快照弄失效、链 break、队列从此
   *   无人消费，正是「排队卡死」的根因），也不 arm/cancel 等待；runTurn 的 await playback
   *   等兜底句真正播完回执后才 shift 下一句，避免下一句被客户端抗重复挡掉而无声。
   */
  private async speakReply(text: string): Promise<void> {
    if (!this.processing) {
      const turn = ++this.turn
      this.cancelled = false
      this.spoken.length = 0
      this.downlinkBytes = 0
      const playback = this.armPlaybackWait()
      this.speaking = true
      this.playbackPending = true
      this.emitTtsStart()
      this.deps.send({ type: 'llm.delta', text })
      this.deps.send({ type: 'llm.done' })
      await this.speakTextChunks(text, turn)
      if (this.turn === turn && !this.cancelled) {
        this.speaking = false
        this.deps.send({ type: 'tts.end', durationMs: this.estimatedSpeechMs() })
      }
      this.tightenPlaybackTimeout()
      await playback
      return
    }
    // runTurn 链内：状态、事件、音频都发，但 turn/等待全归 runTurn
    this.speaking = true
    this.playbackPending = true
    this.emitTtsStart()
    this.deps.send({ type: 'llm.delta', text })
    this.deps.send({ type: 'llm.done' })
    await this.speakTextChunks(text, this.turn)
    if (!this.skipRequested && !this.cancelled) {
      this.speaking = false
      this.deps.send({ type: 'tts.end', durationMs: this.estimatedSpeechMs() })
    }
  }

  /**
   * 报表工具结果回调（2026-11-26）：照常下发 media.report；若本轮 LLM 流已结束（工具结果迟到），
   * 补一句固定口播。processing=true（工具在 stream 内返回）则暂存 pending 交 runTurn 消费。
   * 按 turn + 报表签名双重去重，同一轮多次 onReport 只播一次。
   */
  private notifyReport(report: ReportPayload): void {
    this.deps.send({ type: 'media.report', ...report })
    if (!this.active || this.cancelled) return
    const sig = `${report.title}|${report.blocks.length}`
    if (this.reportCueTurn === this.turn || this.lastReportSig === sig) return
    this.reportCueTurn = this.turn
    this.lastReportSig = sig
    if (this.processing) {
      this.pendingReportCue = true
      return
    }
    void this.speakReportCue()
  }

  /**
   * 报表迟到补口播：空闲态（runTurn 已退出）自增 turn、自管播放等待，只合成播放固定文案，
   * 不发 llm.delta/llm.done（前端已 replyDone，重复 done 会冲突），只走 tts.start/end/idle 既有通道。
   */
  private async speakReportCue(): Promise<void> {
    if (!this.active || this.cancelled) return
    const turn = ++this.turn
    this.cancelled = false
    this.reportCueTurn = turn
    this.spoken.length = 0
    this.downlinkBytes = 0
    const playback = this.armPlaybackWait()
    const cue = messages(this.lang).report.ready()
    // 把口播文字写进助手框：这一轮 LLM 没产出正文，界面 reply 是空的，
    // 只播声音不显示文字会让用户觉得「助手没出来」。按正常回答走 llm.delta → llm.done。
    this.deps.send({ type: 'llm.delta', text: cue })
    this.deps.send({ type: 'llm.done' })
    this.speaking = true
    this.playbackPending = true
    this.emitTtsStart()
    await this.speakTextChunks(cue, turn)
    if (this.turn === turn && !this.cancelled && !this.skipRequested) {
      this.speaking = false
      this.deps.send({ type: 'tts.end', durationMs: this.estimatedSpeechMs() })
    }
    this.tightenPlaybackTimeout()
    await playback
  }

  /**
   * 【首字提速·2026-11-27】异步预热 TTS 连接：真机诊断显示首句 ttfb 3079ms、后续句 283ms，
   * 差在设备端到 TTS 服务的 TLS 建连。用户说完 → LLM 思考 1–3s 期间正好建连，正式合成时
   * 连接已在池里，首字延迟从 ~3.2s 降到 ~0.3s。
   *
   * 只发一个极短合成并丢弃（不进 spoken、不碰下发/AEC），3 秒内不重复；
   * 失败静默——预热绝不能影响主链，也绝不能因为预热失败而误报 tts-error。
   */
  private warmupTts(): void {
    if (!this.active || this.cancelled) return
    // 测试环境关掉：预热会额外调一次 synthesize（"嗯"），污染「首句合成文本」类断言。
    if (this.deps.ttsWarmup === false) return
    const now = Date.now()
    if (this.ttsWarmupAt && now - this.ttsWarmupAt < 3000) return
    if (this.ttsWarmupCount >= 20) { this.stopTtsWarmup(); return }
    this.ttsWarmupAt = now
    this.ttsWarmupCount += 1
    void (async () => {
      try {
        const it = this.tts.synthesize('嗯')[Symbol.asyncIterator]()
        for (;;) {
          const n = await it.next()
          if (n.done) break
        }
        void it.return?.()
        bargeDiag(`TTS-WARMUP ok ms=${Date.now() - now}`)
      } catch (e) {
        bargeDiag(`TTS-WARMUP fail ms=${Date.now() - now} err=${(e as Error).message}`)
      }
    })()
  }

  /** 开始周期预热保活：定稿即建连，之后每 3s 续一次（< 连接池 4s keep-alive），首句合成时停。 */
  private startTtsWarmup(): void {
    if (this.deps.ttsWarmup === false) return
    if (this.ttsWarmupTimer) return // 已在保活，不重复起定时器
    this.ttsWarmupCount = 0
    this.ttsWarmupAt = 0
    this.warmupTts()
    this.ttsWarmupTimer = setInterval(() => this.warmupTts(), 3000)
  }

  /** 停止预热保活：第一句真正开始合成、或本轮结束/打断时调用（幂等）。 */
  private stopTtsWarmup(): void {
    if (this.ttsWarmupTimer) {
      clearInterval(this.ttsWarmupTimer)
      this.ttsWarmupTimer = null
    }
  }

  /**
   * skill 直连的一整段文本切成多批、串行流水线合成（与 runTurn 的流式分批同源）。
   * 绝不整段 synthesize：整段（天气实测 1MB/20s）要等全部 WAV 返回才有第一声，
   * 用户体感「文字早出来了、声音等很久」。遇标点立即切句、并行合成，首批合成完立刻出声，
   * 后续批按断句顺序接在链尾，首声延迟从整段时长降到一句时长。
   */
  private async speakTextChunks(text: string, turn: number): Promise<void> {
    const stale = () => this.turn !== turn || this.cancelled || this.skipRequested
    let sentChars = 0
    // 并行合成 + 按入队顺序下发；并发上限来自设置页（ttsConcurrency）。
    const queue = new SpeechQueue(
      (chunk, idx, signal) => this.synthesizeSentence(chunk, idx, signal),
      (result, idx, signal) => this.playSentence(result, idx, turn, signal),
      this.ttsConcurrency,
    )
    this.activeSpeechQueues.add(queue)
    // 首个 push 前就开保护窗：批次间隙原生误发的 playback_done 一律忽略，
    // 否则前端提前收尾、把后续批当成新一轮而掐掉。与 runTurn 流水线同一保护。
    this.ttsDispatching = true
    // 生产者：断出一句就入队——边断边播，不等整段切完。
    const pushChunk = (chunk: string): void => {
      sentChars += chunk.length
      this.deferPlaybackWaitForChunks(sentChars)
      queue.push(chunk)
    }
    let buf = text
    let cut = sentenceCut(buf)
    while (cut > 0) {
      const clean = sanitizeForSpeech(buf.slice(0, cut))
      if (clean) pushChunk(clean)
      buf = buf.slice(cut)
      cut = sentenceCut(buf)
    }
    const tail = sanitizeForSpeech(buf)
    if (tail) pushChunk(tail)

    try {
      await queue.drain()
      // 错误聚合：只有「整段一句都没合成成功」才提示；部分句子失败照常播其余句，不提示。
      // 整轮只发一次提示、只解一次播放等待。并行多句各自 resolve 会误解除整轮。
      if (queue.hadError && !queue.anySucceeded && !stale()) {
        this.deps.send({ type: 'client.cue', cue: 'tts-error' })
        this.playbackPending = false
        this.resolvePlayback('tts-aggregate')
      }
    } finally {
      this.ttsDispatching = false
      this.activeSpeechQueues.delete(queue)
    }
  }

  /** 供位置类工具实时读取会话最近一次上报的设备位置。 */
  getLocation(): LocationInfo | null {
    return this.location
  }

  /**
   * 懒加载定位：位置/天气工具被调用但本会话尚无位置时由工具回调。
   * 下发 client.location.request 让客户端请求授权并上报 session.location，
   * 等到上报（或超时）后兑现 promise；已在途则不重复下发。
   * 用户从不问位置相关问题时，会话全程不触碰定位，避免冷启动弹窗。
   */
  private requestClientLocation(): Promise<LocationInfo | null> {
    if (this.location) return Promise.resolve(this.location)
    return new Promise((resolve) => {
      this.pendingLocation.push(resolve)
      if (this.locationRequestSent) return
      this.locationRequestSent = true
      this.deps.send({ type: 'client.location.request' })
      // 客户端取不到/拒绝授权/离线：超时兑现为 null，工具回退到「位置不可用」话术。
      // 首次问天气要给足时间：客户端需先弹定位授权框（uni.authorize 最多等 1.5s 兜底），
      // 再走 GPS/网络冷启动定位（首 fix 常需数秒），旧默认 8s 不够 → 首次必报「无法获取位置」、
      // 第二次（权限已授、GPS 已热）才成功（真机铁证 2026-11-23）。放宽到 20s 让首次也能拿到。
      const timeoutMs = this.deps.locationRequestTimeoutMs ?? 20000
      this.locationRequestTimer = setTimeout(() => {
        this.locationRequestTimer = null
        this.resolvePendingLocation()
      }, timeoutMs)
    })
  }

  /** 位置上报到达后兑现所有挂起请求；超时也走这里（location 可能仍为空）。 */
  private resolvePendingLocation(): void {
    if (this.locationRequestTimer) {
      clearTimeout(this.locationRequestTimer)
      this.locationRequestTimer = null
    }
    this.locationRequestSent = false
    const resolvers = this.pendingLocation
    this.pendingLocation = []
    for (const r of resolvers) r(this.location)
  }

  handleBinary(chunk: Uint8Array): void {
    if (!this.active) return
    // 【边界防护】session.start 异步建 asr（含 await loadRemoteSkillAddon），WS 连上后
    // 音频帧可能先于 asr 实例到达（真机/测试都偶发），此时 asr 未初始化必须早退，否则
    // this.asr.push 抛 TypeError 打断整条帧链、导致后续音频全丢。
    if (!this.asr) return
    // 本帧 RMS（供 duck 触发与诊断共用）；复用 noiseFilter 的 pcmRms，避免重复实现
    const frameRms = pcmRms(chunk)
    // 【2026-11-23 根治 iOS CPU 超限被杀】播报期 iOS 上行全是全 0 静音帧
    // （AppProductWakeModule.m：_playRunning 时上行整帧静音，真人声只喂原生 KWS、不上行）。
    // 这些帧对 VAD/AEC/ASR/endpoint 零信息量，但长播报（新闻多句，几分钟）每秒 ~100 帧
    // ×（pcmRms 遍历 + vad.push + 诊断），把 iOS 单进程 Node 事件循环打满 → CPU 91% 被系统 kill、
    // 心跳 timer 饿死（stage 恒 frame-done、卡 188s/581s）。这里在入口直接早退：
    // 仍保留每 50 帧一条 TOTAL 诊断（不变）让帧到达可观测，其余全部跳过。
    // 【功能零损失】真人插话帧 rms>1e-6 不早退、照常走 AEC/VAD/ASR；非播报期不早退；
    // KWS 在原生侧独立跑、不经此路。Android 播报期上行真实静音帧(rms~0.0005)>1e-6 不早退。
    if (this.playbackPending && frameRms < 1e-6) {
      bargeFrames += 1
      if (bargeFrames % 50 === 0) {
        bargeDiag(`TOTAL frames=${bargeFrames} loud=${bargeLoudFrames} pb=true SKIP-SILENT`)
      }
      return
    }
    // 累计收帧诊断（每 50 帧一条，不受节流/pb 影响）：确认帧是否真的到达网关
    bargeFrames += 1
    if (frameRms > 0.008) bargeLoudFrames += 1
    if (bargeFrames % 50 === 0) {
      bargeDiag(`TOTAL frames=${bargeFrames} loud=${bargeLoudFrames} pb=${this.playbackPending}`)
    }
    // 帧一直会来，顺手把到期的回声抑制恢复掉
    if (this.halfDuplex && !this.echo.muted()) this.syncDuplex()
    // 软件 AEC：播报期把下发的 TTS 当参考，从这帧采集里减掉扬声器回声，只留真人插话。
    // 上面的 frameRms 用原始 chunk（要检测真人开口触发 duck），这里 VAD/ASR 用消除后的帧。
    // 没推过参考（非播报期）时 process 原样返回，零影响。
    //
    // 【2026-11-22 关键·长期保留】播报期全 0 静音帧跳过 AEC：
    // iOS 原生在播报期(_playRunning)上行一律全 0 帧（AppProductWakeModule.m:480，约 100 帧/秒），
    // 真人声根本不上行、只靠 KWS 原始帧打断。AEC.process 对每帧做 M=2048 阶 NLMS 卷积
    // （~200 万次浮点运算/帧 ×100 帧/秒 = 2 亿次/秒），全 0 帧（d=0）算出来只是 -dot，
    // 与全 0 同为静音、VAD 判定一致——跳过它数学上等价、零功能损失，却省掉最重的计算。
    // 这是 iOS 单进程事件循环被帧处理冲垮（HB-GAP 215s）的关键减负。
    // 【功能不缺失】真人插话帧(rms>=阈值)、非播报期帧、KWS 都完全不受影响：
    // 只跳过 rms≈0 的全 0 帧的 AEC，VAD.push/endpoint/ASR 门控全部照常执行。
    // 阈值收紧到 1e-6＝真正全 0 帧（iOS 上行全 0）；Android 真实静音帧 rms~0.0005 不会被跳过，
    // 保证 Android 的 AEC 滤波器 w 仍靠真实静音帧持续收敛、插话回声消除不受影响。
    const isAllSilentUplink = this.playbackPending && frameRms < 1e-6
    setDiagStage(isAllSilentUplink ? 'aec-skip-silent' : 'aec-process') // 【心跳埋点·长期保留】
    // 【2026-11-23 iOS CPU 死循环根治·CDP 抓栈铁证】卡死时 CDP Debugger.pause 抓到的 JS 栈：
    //   #0 EchoCanceller.process (bundle:118858 的 `for j<M 更新 w[j]`)
    //   #1 handleBinary → this.aec.process(chunk)  ← 根因就在这里
    // 原条件 `aecActive && !isAllSilentUplink` 缺 playbackPending 守卫：播报链异常中断/
    // 卡死时 aecActive 残留 true，之后**所有非播报期真实帧**都跑 O(n×M) 三重循环（每帧
    // 512×512×3≈78万次），V8 解释执行慢到事件循环饿死 → CPU 90% 被系统杀进程。
    // 修复：只有真在播报(playbackPending)时才跑 AEC——播报期才有回声需要消除；
    // 非播报期即使 aecActive 残留也不跑（无回声可消，且这帧正是要送 ASR 的真人声，
    // 跑 AEC 反而把真人声当回声消掉）。Android 播报期上行真实帧仍在 playbackPending 时走 AEC，
    // 回声消除不受影响；iOS 播报期不发帧、本就不进 AEC。两端功能都正确。
    const cleanChunk = (this.playbackPending && this.aecActive && !isAllSilentUplink)
      ? this.aec.process(chunk) : chunk
    // 【2026-11-23 诊断·常驻】播报期每 200 帧记一条 AEC 前后能量，验证回声消除效果
    // （raw 高、clean 仍高=AEC 没消干净→插话被回声盖住；clean 明显低=AEC 生效）。
    aecDiagFrames += 1
    if (this.playbackPending && this.aecActive && aecDiagFrames % 200 === 0) {
      bargeDiag(`AEC-ENERGY raw=${frameRms.toFixed(4)} clean=${pcmRms(cleanChunk).toFixed(4)}`)
    }
    if (isAllSilentUplink) {
      silentAecSkipped += 1
      if (silentAecSkipped % 500 === 0) {
        bargeDiag(`AEC-SKIP-SILENT count=${silentAecSkipped} pb=true rms=${frameRms.toFixed(4)}`)
      }
    }
    setDiagStage('vad-push') // 【心跳埋点·长期保留】
    // VAD/ASR 用消除回声后的帧，与思考/空闲期同一套门槛，不加 strict。
    const vad = this.vad.push(cleanChunk)
    setDiagStage('frame-done') // 【心跳埋点·长期保留】
    // 【2026-11-24 砍 duck】删 updateDuck 调用（播报期上行已静音，无真人帧可检测）。
    // 临时诊断：播报期每 400ms 记一条能量/门槛/VAD 结论（保留作常驻诊断）
    const diagNow = Date.now()
    if (this.playbackPending && diagNow - bargeDiagAt >= 400) {
      bargeDiagAt = diagNow
      let sum = 0
      const n = Math.floor(chunk.byteLength / 2)
      const dview = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      for (let i = 0; i < n; i += 1) {
        const s = dview.getInt16(i * 2, true) / 32768
        sum += s * s
      }
      const rms = n ? Math.sqrt(sum / n) : 0
      bargeDiag(
        `FRAME pb=${this.playbackPending} rms=${rms.toFixed(4)} thr=${this.vad.threshold.toFixed(4)} `
        + `noise=${this.vad.noiseFloor.toFixed(4)} voiced=${vad.voiced} speech=${vad.speech} `
        + `frames=${vad.frames.length} half=${this.halfDuplex} echoMuted=${this.echo.muted()}`
      )
    }
    // 【2026-11-24 砍插话+duck】删 forceFeed（播报期强喂人声帧给 ASR）：插话已砍、
    // 播报期 ASR 上行静音，没有真人帧需要强喂。只喂 AEC 消除回声后的 vad.frames。
    // 【2026-11-26 诊断·常驻】VAD 确认开口：记录 preroll 帧数/首帧能量，定位"首字偶尔丢"——
    // 若首字丢在 VAD 层（started 前被 absFloor 挡掉、preroll 帧数偏少），这条日志能看出来。
    if (vad.started) {
      // 能量包络：preroll 里超过 absFloor 的帧数 + 逐帧 rms 序列。判断首字丢在哪层的关键：
      // 若序列呈「低→高」渐强且 aboveFloor>0，说明首字起音已喂进 ASR，是模型层把"统计下"
      // 听成"记下"；若整段都低于门限，才是 VAD/采集层没捕到首字。
      const rmsSeq = vad.frames.map((f) => pcmRms(f))
      const aboveFloor = rmsSeq.filter((r) => r >= ABS_FLOOR_RMS).length
      const seq = rmsSeq.slice(0, 16).map((r) => r.toFixed(3)).join(',')
      // 【2026-11-27·语音判定诊断】只看有声帧的 ZCR（静音帧的 ZCR 被底噪主导、无意义）。
      // 真人浊音 ~0.1、噪声/咳嗽 0.18~0.5（19529 后端用 0.22 门控）。这条常驻日志用于判定
      // 反复误触发的 0.009 底噪尖峰到底是噪声（高 ZCR→可加门控）还是轻声（低 ZCR→不能加）。
      const zcrSeq = vad.frames
        .filter((f) => pcmRms(f) >= ABS_FLOOR_RMS)
        .map((f) => pcmZcr(f))
      const zcrAvg = zcrSeq.length ? zcrSeq.reduce((a, b) => a + b, 0) / zcrSeq.length : -1
      const zcrStr = zcrSeq.slice(0, 8).map((z) => z.toFixed(3)).join(',')
      bargeDiag(`VAD-START prerollFrames=${vad.frames.length} aboveFloor=${aboveFloor} curRms=${frameRms.toFixed(4)} zcr=${zcrAvg.toFixed(3)} zcrSeq=[${zcrStr}] rmsSeq=[${seq}]`)
      // 【2026-11-27·A 快速出字】VAD 确认开口（早于 ASR 出字 0.8s+）：立刻告知客户端显示
      // 「正在识别」占位，让用户开口瞬间就有反馈，不再盯空屏等首个 partial（偶发上游 4s 时尤其明显）。
      // 一轮只发一次；定稿/取消/新一轮由 speechStartSent=false 复位。
      if (!this.speechStartSent) {
        this.speechStartSent = true
        bargeDiag('ASR-SPEECH-START sent -> client placeholder')
        this.deps.send({ type: 'asr.speech-start' })
      }
    }
    for (const frame of vad.frames) {
      // 【首字保护 + 底噪过滤】started 时 vad.frames 是刚确认开口补喂的整段 preroll。
      // 首字起音渐强、辅音段能量低（"统"≈0.003 < ABS_FLOOR 0.008），过 ABS_FLOOR 会丢首字；
      // 但 preroll 里 rms≈0.001 的纯静音底噪帧若全喂给 SenseVoice，会脑补「我/嗯」幻觉、
      // 且音频越长处理越慢。故 started 时用更低的 PREROLL_MIN_RMS(0.002)：留起音、挡底噪。
      // 常规帧（非 started）仍过 ABS_FLOOR_RMS(0.008)，挡句间远场背景声/杂音。
      const minRms = vad.started ? PREROLL_MIN_RMS : ABS_FLOOR_RMS
      if (pcmRms(frame) < minRms) continue
      void this.asr.push(frame)
        .then((partial) => {
          // 临时诊断：记录每一条 ASR 返回的草稿原文与过滤决策
          if (this.playbackPending && partial) {
            const isN = isNoise(partial)
            const isF = isForeignNoise(partial, this.lang)
            const isEcho = this.playbackPending && resemblesSpoken(partial, this.spoken)
            bargeDiag(`PARTIAL text="${partial}" noise=${isN} foreign=${isF} echo=${isEcho}`)
          }
          // 实时草稿随识别下发：噪声幻觉碎片（The/Yeah 等纯英文虚词）不刷草稿；
          // 播报期间助手自己话被麦收回的回声草稿也不刷（resemblesSpoken 比对当前口播），
          // 但用户的插话草稿要照常下发——用户要求插话识别能显示出来、与「正在思考/正在播放」并存。
          if (
            partial &&
            !isNoise(partial) &&
            !isForeignNoise(partial, this.lang) &&
            !(this.playbackPending && resemblesSpoken(partial, this.spoken))
          ) {
            // 与定稿一致地去掉尾部重复词（「…怎么样？天气。」→「…怎么样？」），
            // 否则滚动草稿阶段就先闪一下多余的重复词，定稿又跳一下。
            this.deps.send({ type: 'asr.partial', text: stripTrailingEcho(partial) })
            // 【ASR 出字就续期】只要还在出【新】字，说明用户还在说话，端点计时必须重置、
            // 不能累计到点误截断（轻声/远场时 VAD 可能没确认 voiced，全靠 ASR 出字判断）。
            // 相同文本（滚动识别的稳定结果）不续期，否则说完话文本稳定后 timer 永远不触发。
            // resetVoicedAt=false：partial 是识别结果不是"刚有人声"，不动人声时间基准。
            const newPartial = stripTrailingEcho(partial)
            if (newPartial !== this.lastAsrPartialText) {
              this.lastAsrPartialText = newPartial
              this.armEndpoint(false)
              // 【静音兜底 timer 顺延】还在出新字说明用户仍在说话，顺延到点时间；
              // 与 endpointTimer 不同，本 timer 不看 vad.voiced，背景音乐不会把它顶到永久不到期。
              this.armFallbackFinalize()
            }
          }
          // 【partial 兜底定稿】VAD 静音端点在 iOS 上行/嘈杂环境下可能不触发（真机：
          // "昨天发生了什么？" partial 吐到完整句却无 final，前端卡"正在听"到超时）。
          // 三个兜底条件（满足其一即定稿，见 maybeForceFinalizeByPartial）：
          //  ① 完整句：以 。？！ 结尾且正文≥4 字；
          //  ② 字数上限（设置页「播放设置」可配，缺省30）：嘈杂处环境声被不停转文字时封顶；
          //  ③ 有字超时：出了字但 N 秒仍无 final（VAD 端点失效兜底）。
          // 定稿走 asr.finalize() 整段重识别（不是直接用 partial），结果与正常 final 一致。
          this.maybeForceFinalizeByPartial(partial)
        })
        .catch(() => undefined)
    }
    // 只有「AEC 消除回声后的真实人声」才重置句末计时：静音帧持续到达也会让计时器自然到期。
    // 【2026-11-24 砍插话+duck】删掉 forceFeed 兜底重置分支——forceFeed 是播报期强喂插话帧的
    // 遗留逻辑，插话已砍。只用 vad.voiced（AEC 后真实人声）重置，静音帧让计时自然到期。
    if (vad.voiced) this.armEndpoint()
  }

  /** 半双工状态只在切换时下发一次，避免每帧都刷事件。 */
  private syncDuplex(): void {
    const half = this.echo.muted()
    if (half === this.halfDuplex) return
    this.halfDuplex = half
    this.deps.send({ type: 'audio.duplex', mode: half ? 'half' : 'full' })
  }

  // 【2026-11-24 砍插话+duck】updateDuck/setDuck 整块删除：插话已砍、播报期 ASR 上行静音，
  // 检测真人开口压 TTS 音量的逻辑已成死代码。播报音量恒定，打断只靠端侧 KWS。
  // 注意：前端 duckMusic（播报压低媒体播放音量，播报优先于播放）是独立逻辑，保留不动。

  /** resetVoicedAt=true（VAD 确认真实人声）时同步更新人声时间基准；
   *  false（仅 ASR 出了新 partial）时只重置端点计时、不动基准——partial 是识别结果，
   *  不等于"刚有人声"，不能污染 quietEnough 的"距最近人声"语义。 */
  private armEndpoint(resetVoicedAt = true): void {
    if (resetVoicedAt) this.lastVoicedAtMs = Date.now()
    if (this.endpointTimer) clearTimeout(this.endpointTimer)
    // 句末静音等待统一用 asrEndpointMs（默认 2500ms）。
    // 曾经播报期压到 1000ms 是为对抗「播完才进队列」的妥协，但那个真因其实是
    // finalizeUtterance 里直连命令 await 播报占死链（已修），与 endpoint 时长无关；
    // 而 1000ms 太短——中文说话中途停顿常 >1s，导致「还没说完就定稿」「插话被切成多句」
    // （用户 2026-11-19 反馈）。真因修复后入队不再被阻塞，这里放宽到和空闲一致即可。
    // 绝不加「开口后 N 秒强制定稿」硬上限——长句 >N 秒会被截断。真人说话的 vad.voiced
    // 会自然续期，说完（静音）后 wait 到期即定稿；回声续期由 armEndpoint 触发条件解决
    // （播报期只认 AEC 后真实人声，见 handleBinary）。
    const wait = this.deps.asrEndpointMs
    this.endpointTimer = setTimeout(() => {
      this.endpointTimer = null // 触发后置空，避免与 partial 兜底重复 finalize
      // 端点正常定稿：清掉独立静音兜底 timer，避免它随后再触发一次重复 finalize。
      this.clearFallbackFinalize()
      // 串行而非丢弃：上一句还没交给大模型时，下一句也必须在链里排队等
      this.finalizeChain = this.finalizeChain
        .then(() => this.finalizeUtterance())
        .catch(() => undefined)
    }, wait)
  }

  /**
   * 独立静音兜底定稿 timer（2026-11-26）：只在「出新字」时顺延，不从 vad.voiced 续期。
   * 背景音乐等持续噪声把 vad.voiced 顶成常真时，endpointTimer 会被 armEndpoint 无限续期、
   * 永不触发；而 partial 文本稳定后 asr.push 返回 null，maybeForceFinalizeByPartial 的
   * timedOut 检查也不再执行——两条定稿路径同时断，用户说完却卡"正在听"。
   * 本 timer 只认新字：说完不再出新字 → finalizeTimeoutMs 到点必定定稿，补上这条断链。
   * 长句仍在持续出新字 → 每次顺延，不误截断。
   */
  private armFallbackFinalize(): void {
    this.clearFallbackFinalize()
    this.finalizeFallbackTimer = setTimeout(() => {
      this.finalizeFallbackTimer = null
      if (!this.active || this.cancelled) return
      // 兜底 timer 定稿：清掉 VAD 端点 timer，避免随后再触发一次重复 finalize。
      if (this.endpointTimer) { clearTimeout(this.endpointTimer); this.endpointTimer = null }
      bargeDiag(`FALLBACK-FINAL-ARM after=${this.finalizeTimeoutMs}ms text="${this.lastAsrPartialText.slice(0, 20)}"`)
      this.finalizeChain = this.finalizeChain
        .then(() => this.finalizeUtterance())
        .catch(() => undefined)
    }, this.finalizeTimeoutMs)
  }

  private clearFallbackFinalize(): void {
    if (this.finalizeFallbackTimer) {
      clearTimeout(this.finalizeFallbackTimer)
      this.finalizeFallbackTimer = null
    }
  }

  /**
   * partial 兜底定稿：VAD 静音端点在 iOS 上行/嘈杂环境可能不触发，导致 partial 出了完整句
   * 却永远没有 final、前端卡"正在听"。三个条件满足其一即提前定稿（都基于内容/字数，
   * 不用纯"开口后N秒"硬上限以免截断正常长句——唯一的时间条件是"出了字之后"的超时）：
   *  ① 完整句：以 。？！ 结尾且正文≥4 字；
   *  ② 字数上限 finalizeMaxChars（设置页可配，缺省30）：嘈杂处环境声被不停转文字时封顶；
   *  ③ 有字超时 finalizeTimeoutMs（设置页可配，缺省10000）：出了字后这么久仍无 final。
   * 定稿走 asr.finalize() 整段重识别，结果与正常 VAD 端点定稿一致。
   */
  private maybeForceFinalizeByPartial(partial: string | null): void {
    if (!partial || !this.active || this.cancelled) return
    // 噪声/外语碎片不参与兜底（与 asr.partial 下发同口径），避免把"The/Yeah"定稿成用户话
    if (isNoise(partial) || isForeignNoise(partial, this.lang)) return
    const text = stripTrailingEcho(partial).trim()
    const len = Array.from(text).length
    if (len === 0) return
    if (this.firstPartialAt === 0) {
      this.firstPartialAt = Date.now()
      // 有 partial 就说明识别到了人声，但 VAD 可能因轻声/远场(absFloorRms)没确认 voiced、
      // 导致 armEndpoint 从未被调用、端点 timer 不存在 → 说完永远不定稿。
      // 这里补设一个端点 timer 兜底：距首个 partial 一个 endpointMs 后定稿。
      // 用户继续说话时 vad.voiced 会按 armEndpoint 重设定时器，自然顺延，不会误截断。
      this.armEndpoint()
      // 【2026-11-26】同时启动独立静音兜底 timer。它不看 vad.voiced，背景音乐持续 voiced
      // 顶住 endpointTimer 时，仍能在本轮最后出字后 finalizeTimeoutMs 到点定稿。
      this.armFallbackFinalize()
    }
    // 完整句兜底必须加「用户确实停说了足够久」前提：SenseVoice 对滚动 partial 会自己补 ？
    // （"今天天气怎么样？"），用户话没说完、甚至句中停顿时 partial 就带标点；若只看标点立即
    // 定稿，就会把一句话切成两段（partial 出字变快后高频触发，真机一句话被切两段）。
    // 要求距最近一次真实人声（vad.voiced）已过 endpointMs（默认2500ms）——与 VAD 句末端点
    // 同一节奏：用户还在说/句中停顿 → 绝不由 partial 抢先定稿；说完后 VAD 端点会正常定稿，
    // 兜底仅在「停说够久却迟迟没 final」（VAD 端点失效）时补位，不回归卡"正在听"。
    // 时间基准：优先用最近真实人声；若 VAD 全程没确认 voiced（轻声/远场被 absFloorRms 挡住），
    // lastVoicedAtMs=0，此时用首个 partial 时间——有 partial 就说明确实识别到了用户说的话，
    // 停说够 endpointMs 仍无 final，一样允许兜底。否则两条定稿路径都断 → 卡"正在听"不定稿。
    const quietAnchor = this.lastVoicedAtMs > 0 ? this.lastVoicedAtMs : this.firstPartialAt
    const quietEnough = quietAnchor > 0 && Date.now() - quietAnchor >= this.deps.asrEndpointMs
    const complete = /[。？！?!]$/.test(text) && len >= 4 && quietEnough
    const tooLong = len >= this.finalizeMaxChars
    const timedOut = Date.now() - this.firstPartialAt >= this.finalizeTimeoutMs
    if (!complete && !tooLong && !timedOut) return
    if (this.forcedFinalizeThisTurn) return // 同一轮只兜底一次，后续 partial 不再重复
    this.forcedFinalizeThisTurn = true
    bargeDiag(`FORCE-FINAL partial="${text}" len=${len} reason=${complete ? 'complete' : tooLong ? 'maxChars' : 'timeout'}`)
    // 清掉 VAD 端点定时器与独立兜底 timer，避免它们与本次兜底定稿重复触发两次 finalize
    if (this.endpointTimer) { clearTimeout(this.endpointTimer); this.endpointTimer = null }
    this.clearFallbackFinalize()
    this.finalizeChain = this.finalizeChain
      .then(() => this.finalizeUtterance())
      .catch(() => undefined)
  }

  /** 上次「识别失败」提示时间：30s 节流，避免连环失败时提示音刷屏。 */
  private lastAsrFailNoticeAt = 0

  /** ASR 上游出错/超时的兜底提示：下发 asr-error 提示音（客户端本地播「没听清，再说一遍」）。
   *  noSpeech=true 表示「没有任何 partial、是静音/噪声误触发」：客户端据此快速回待唤醒，
   *  绕过提示音节流（它不是打扰用户的提示，而是纠正误触发的状态）。 */
  private notifyAsrFailed(noSpeech = false): void {
    // 待唤醒态（wake）用户还没开口对话，ASR 失败不该反复播「没听清，请重新说一遍」打扰用户。
    // P1 接入端侧 KWS 后 wake 态不再调 ASR，这条路径自然消失；当前先挡住误播。
    if (this.mode === 'wake') return
    const now = Date.now()
    const throttled = now - this.lastAsrFailNoticeAt < TIMEOUT_DEFAULTS.asrFailNoticeThrottleMs
    bargeDiag(`ASR-FAIL-CUE noSpeech=${noSpeech} throttled=${throttled} pb=${this.playbackPending} proc=${this.processing} queue=${this.queue.length}`)
    // 无语音误触发：必须每次都下发（快速回待唤醒的状态修正），不受提示音节流限制。
    if (throttled && !noSpeech) return
    this.lastAsrFailNoticeAt = now
    this.deps.send({ type: 'client.cue', cue: 'asr-error', noSpeech })
  }

  /**
   * 幻觉二级判断（配合 9529 的 Silero VAD）：VAD 说这段「真人语音极短」(<0.6s) 时，
   * 若文本既不是已知有效意图、也不是真人会用的单字实义/选号，就当噪声丢弃。
   *
   * 为什么需要它：声学上打嗝/吸鼻子和真人说「嗯/好」完全重叠（实测 ZCR/能量/时长都分不开），
   * 单靠声学门控要么漏幻觉、要么误杀真人。VAD 提供「说了多久真语音」这个可靠信号，
   * 再用「是否有效意图」做语义兜底——用的是业务本就要维护的意图识别（白名单），
   * 不是为噪声堆字黑名单，真人任何正常指令都不误伤。
   */
  private isHallucinationShort(text: string, speechDuration: number, hasSelectionContext = false): boolean {
    // skill 意图判断走各 skill 的 matchesIntent；确保实例已构造（正常在 start 里，此处兜底幂等）。
    this.ensureSkills()
    if (!Number.isFinite(speechDuration) || speechDuration < 0 || speechDuration >= 0.6) return false
    const t = text.trim()
    // 多字句一律放行：真人正常说话/选号（第二首）都是多字，打嗝幻觉是单字或纯数字。
    // 注意纯数字单独处理（见下）——「8」既可能是选号也可能是打嗝幻觉，靠上下文区分。
    if (Array.from(t).length > 1 && !/^\d+$/.test(t)) return false
    // 命中任何已知有效意图 → 放行。内容/商品 skill（音乐/时间/天气/百科/诗词/新闻/好价等）走各 skill 的
    // matchesIntent（网关不 import 具体 skill）；剩余通用控制（音量/字幕/记忆/播放模式）保留其 detect。
    if (
      this.skills.some((s) => s.matchesIntent?.(t)) ||
      detectVolumeCommand(t) || detectSubtitleCommand(t) ||
      detectPlayModeCommand(t)
    ) return false
    // 纯数字选号：只有在「刚给过候选列表/编号列表」的上下文里才是有效输入；
    // 否则单字数字（8/9）和打嗝/吸鼻子幻觉文本相同，短语音一律当幻觉拦。
    if (/^\d+$/.test(t)) return !hasSelectionContext
    // 真人会用的单字实义/应答 → 放行（好/停/是/对/走/滚…）
    if (EFFECTIVE_SHORT_WORDS.has(t)) return false
    // 短语音 + 既非有效意图、也非真人应答 → 幻觉（打嗝→我/你、吸鼻子→8、回声碎片）
    return true
  }

  private async finalizeUtterance(): Promise<void> {
    // 打断/关闭后串行链里可能还挂着定稿，不能让它再发 asr.final 或排队
    if (!this.active || this.cancelled) return
    // 真正开始定稿：清掉独立兜底 timer，防止 await asr.finalize() 期间 timer 到点
    // 再次入链造成重复 finalize（两条路径的终点都在这里汇合）。
    this.clearFallbackFinalize()
    // 只有确认用户说完了（静音够久）才定稿；中间结果从不触发回复
    let text: string
    try {
      text = await this.asr.finalize()
    } catch {
      // ASR 上游出错/超时：不能静默吞掉让用户以为卡死（用户要求有兜底、有提示）。
      // 节流下发 asr-error 提示音（客户端本地 mp3「没听清，再说一遍」），30s 内不重复。
      this.notifyAsrFailed()
      this.firstPartialAt = 0
      this.speechStartSent = false
      this.lastVoicedAtMs = 0
      this.lastAsrPartialText = ''
      this.forcedFinalizeThisTurn = false
      return
    }
    // 本轮音频已被 asr.finalize() 消费（它内部 reset 了 buffer），复位 partial 兜底标志，
    // 让下一轮能重新按「完整句/字数上限/有字超时」兜底定稿。
    this.firstPartialAt = 0
    this.speechStartSent = false
    this.lastVoicedAtMs = 0
    this.lastAsrPartialText = ''
    this.forcedFinalizeThisTurn = false
    // 【重复定稿防护】标记为「本轮已有成功定稿」，后续若兜底 timer 再触发一次空定稿，
    // 会在上面的 ASR-DUP-EMPTY-DROP 分支静默丢弃，不再误播「没听清」。
    this.roundHadFinalText = true
    // 新一轮真实定稿：清报表签名去重，允许「再查一次」重新播报口播
    this.lastReportSig = ''
    // 【2026-11-24 砍插话】删 bargeInDuringPlayback 标志的读取/清除（插话已砍）。
    if (!this.active || this.cancelled) return
    // 环境杂音被 ASR 误识别出的伪文本、以及播报被收回的回声，都静默丢弃，
    // 不进模型也不进队列，避免凭空多出一轮回答和 TTS。
    // isNoise 已覆盖 SenseVoice 对静音/音乐回声稳定冒出的英文虚词碎片（The/Yeah/oh…），
    // 这类碎片进 LLM 会胡乱追问「你说的The没听清」。按会话语言脚本过滤会误伤英文歌名
    // （Taylor Swift）和混排，故只在「极短纯拉丁虚词」层面拦，不按语言。
    // 去掉 SenseVoice 在句尾多吐的重复词（实机「今天天气怎么样？天气。」→「今天天气怎么样？」）：
    // 必须在所有下游分支（回声比对/队列/直连/LLM/asr.final）之前清洗，保证「我说」框与模型
    // 看到的是同一份干净文本。诊断同时记录 raw 原文，便于追溯 ASR 的原始输出。
    const rawText = text
    text = stripTrailingEcho(text)
    // ASR 同音错字当场纠（周杰轮→周杰伦、滕王格世→滕王阁序），让「我说」框显示正确文字，
    // 错字停在当轮、不流到下游意图识别/LLM。确定性零误纠，纠不动的原样保留。
    const corrected = (this.deps.asrCorrect ?? ((t: string) => getDefaultAsrCorrector().correct(t)))(text)
    if (corrected !== text) {
      bargeDiag(`ASR-CORRECT "${text}" → "${corrected}"`)
      text = corrected
    }
    // 临时诊断：定稿文本 + 噪声过滤结果，确认 endpoint 有没有触发、文本有没有被丢
    bargeDiag(
      `FINAL text="${text}"${text !== rawText ? ` raw="${rawText}"` : ''} pb=${this.playbackPending} noise=${isNoise(text)} `
      + `foreign=${isForeignNoise(text, this.lang)} echo=${resemblesSpoken(text, this.spoken)}`
      + ` vd=${this.asr.speechDuration ?? -1} rms=${(this.asr.lastRms ?? -1).toFixed(4)}`
    )
    if (!text || isNoise(text) || isForeignNoise(text, this.lang)) {
      // 【2026-11-27 重复定稿修复】本轮已有成功定稿（字都出来了、正在问数）：这次空定稿是
      // 多余的兜底 timer 重复触发，静默丢弃——绝不能再播「没听清」或快速回待唤醒打断。
      if (this.roundHadFinalText) {
        bargeDiag(`ASR-DUP-EMPTY-DROP hadFinal=true text="${text}" -> silent（本轮已定稿）`)
        return
      }
      // 【2026-11-27 真机修复】定稿为空/噪声：无论此前有没有 partial 都要给反馈。
      // 此前只在有 partial 时发 cue，但「上游全失败」时 partial 也全失败、lastAsrPartialText 为空，
      // 导致用户说了话却完全没提示（真机铁证：partial/final 全 FAILED + FINAL text="" 无任何 cue）。
      // 发 asr-error cue：客户端清草稿+重置 T1+播本地提示音，明确告知「没听清，请再说一遍」。
      // noSpeech=无 partial（静音/噪声误触发）→ 客户端快速回待唤醒，避免误触发循环卡死；
      // 有 partial（用户真说了话但 ASR 空）→ 保留 T1 续期等下一句。
      const hadPartial = !!this.lastAsrPartialText.trim()
      bargeDiag(`ASR-EMPTY-FINAL hadPartial=${hadPartial} -> asr-error noSpeech=${!hadPartial}`)
      this.notifyAsrFailed(!hadPartial)
      return
    }

    // VAD 幻觉二级判断：短语音 + 无有效意图 → 噪声丢弃（打嗝/吸鼻子/回声脑补的单字）。
    // 内置 SenseVoice 才有 speechDuration；上游 ASR（-1）跳过此判断，行为不变。
    if (this.isHallucinationShort(text, this.asr.speechDuration ?? -1, !!(this.content.hasPendingCandidates() || this.anySkillHasCandidates()))) {
      bargeDiag(`HALLUCINATION-DROP text="${text}" vd=${this.asr.speechDuration}`)
      return
    }

    // 【2026-11-23 回声必须在 skill 选号之前拦】music_skill.onFinalize 会把"第一条"当选号
    // 消费（在回声比对之前），导致播报回声"第一条"触发播放自激。在 dispatchFinalize 之前
    // 用**能量判据**拦回声：真人说"第一条"选号时 rms≈0.01+（放行），播报回声 rms≈0.001
    // 且 vd<0（拦）。文本判据(resemblesSpoken)也并列——它俩都命中过回声。
    {
      const vd0 = this.asr.speechDuration ?? -1
      const rms0 = this.asr.lastRms ?? -1
      // 只用纯能量判据：真人说"第一条"选号 rms≈0.01+（放行），播报回声 rms≈0.001（拦）。
      // 绝不用 vd 或文本判据——真人选号 vd 也=-1、文本也像播报内容，会误伤。
      const echoBeforeSkill = vd0 < 0 && rms0 >= 0 && rms0 < 0.004
      if (echoBeforeSkill) {
        bargeDiag(`ECHO-BEFORE-SKILL text="${text}" vd=${vd0} rms=${rms0.toFixed(4)}`)
        this.echo.noteBargeIn()
        this.syncDuplex()
        return
      }
    }
    // ── skill 定稿钩子（偏好追问等规则已迁进 skill）──
    // 只在空闲真实对话轮次处理（播报期插话的「好/嗯」会排队，由 runTurn 消费时再确认）。
    if (!this.playbackPending && !this.processing) {
      // 详情「要不要介绍」确认优先：必须在偏好追问等 onFinalize 之前，
      // 否则用户答「好」会被 preference 的 pending 抢先消费。
      if (await this.dispatchIntroConfirm(text)) return
      // 任一 skill 的 onFinalize 消费了这句就直接 return，不再走直连命令 / LLM。
      if (await this.dispatchFinalize(text)) return
    }

    // 【2026-11-23 回退"选号前回声早拦"】真机铁证：用户真实说"第一条"选新闻时 vd 也是 -1、
    // echo=true（文本像播报内容），被 early-drop 误杀 → 选号完全没反应。文本+vd 无法区分
    // "播报回声第一条"和"用户选号第一条"。回退到原逻辑：回声拦截放在选号之后，
    // 宁可偶尔自激也不能让用户无法选号。超长视频改用时长过滤（B站源≤10分钟）根治卡死。
    // 上一轮给过候选歌曲列表，这一句优先当作「选第几首 / 说歌名」解析。
    // 必须在下面的回声比对之前：用户说的「第二首」「稻香」正是刚口播过的词，
    // 否则会被 resemblesSpoken 当成播报回声丢掉，导致永远选不中。
    if (this.content.hasPendingCandidates() && await this.content.selectCandidate(text)) return
    // 上一轮给过商品编号列表，这一句优先当作「说编号 / 点商品名」解析。
    // 同样必须早于回声比对：「第二个」正是刚口播过的词。
    if (await this.dispatchCandidateSelection(text)) return

    // 上一轮「换一首」没找到同类型的其它歌，正等确认是否换其它风格（委托内容执行器）。
    if (await this.content.consumeNextFallback(text)) return

    // 播报（TTS）进行中：不放行成新轮次，但插话要排队——与思考阶段一致，
    // 当前句播完（或被「小熊小熊」跳过后）由 runTurn 依次消费。
    // 唤醒词识别靠 asr.queued/asr.rejected 把识别文本透传回客户端做「小熊小熊」比对：
    // 命中则客户端发 session.skip_current 跳当前句（招呼由客户端本地播），网关据 dropText
    // 把这句唤醒词从队列移除。助手自己刚念过的原话（回声）静默丢弃，且此分支不触发
    // 回声兜底静音，否则会连用户想用来打断的唤醒词一起掐掉。
    // 入队条件：播报进行中（播报期 ASR 已静音，正常收不到，仅兜底延迟定稿）。
    // 【2026-11-24 砍插话】删 bargeIn 分支（setDuck/bargeInDuringPlayback 已删）。
    if (this.playbackPending) {
      // 【2026-11-23 修播报回声自激】去掉 echoUntil 时间窗口：真机铁证播报结束后 22 秒才
      // 定稿出回声("第一条。")，8s/1.2s 窗口都拦不住。spoken 本身只留最近 6 句（短期记忆），
      // resemblesSpoken 用子串/75%严格匹配，像"刚播报过的内容"就是回声，无需时间窗口。
      if (resemblesSpoken(text, this.spoken)) return
      // 【2026-11-24 拦播报期尾音重复定稿】用户刚说过的话的尾部被 ASR 缓存、播报期才定稿
      // （"今天的天气怎么样？"→尾音"今天的天气。"），不是回声也不是新插话，是同一句的尾巴。
      // 只丢低能量尾音（真人没重新开口、rms≈0.001）；高能量说明用户真的又开口说了同一句，
      // 应入队——边合成边读提前 tts.start 后，真人插话会走进本分支，不能一律当尾音吞掉。
      // 能量口径与下方 echoByEnergy 一致：vd<0 且 0<=rms<0.004。
      const tailVd = this.asr.speechDuration ?? -1
      const tailRms = this.asr.lastRms ?? -1
      const tailByEnergy = tailVd < 0 && tailRms >= 0 && tailRms < 0.004
      if (resemblesSpoken(text, this.userSaid) && tailByEnergy) {
        bargeDiag(`TAIL-ECHO-DROP text="${text}" (与刚说过的话重复, vd=${tailVd} rms=${tailRms.toFixed(4)})`)
        return
      }
      this.enqueueDuringBusy(text)
      return
    }
    // 文本级回声兜底：刚播完的尾巴里仍可能混进助手说过的原话（含复述用户），
    // 播放结束后的保护窗口内按回声丢弃，避免被当成用户新的一句。
    // 【2026-11-23 修播报回声自激】同上：去掉 echoUntil 时间窗口，播报结束很久后定稿的
    // 尾音回声("第一条。")一样要拦。spoken 短期记忆 + resemblesSpoken 严格匹配足够。
    // 【2026-11-23 回声可靠判据】后端VAD判无真人语音(vd<0) 且整段音频能量极低
    // (lastRms<0.004，真人说话 rms≈0.01+，播报余音≈0.001) → 回声。
    // 【2026-11-26 修回声误杀】文本级判据（resemblesSpoken）只在低能量时生效：
    // 真机铁证——用户说「统计下年级和班级的数量」rms≈0.033（真人能量）与刚播报内容雷同，
    // 被旧逻辑当回声 ECHO-DROP，报表出不来。高能量（rms≥ECHO_TEXT_MAX_RMS）说明真人
    // 重新开口，即使文本雷同也必须放行，不能因"像刚播过的"就吞掉有效指令。
    const vd = this.asr.speechDuration ?? -1
    const rms = this.asr.lastRms ?? -1
    const echoByEnergy = vd < 0 && rms >= 0 && rms < 0.004
    const echoByText = rms >= 0 && rms < ECHO_TEXT_MAX_RMS && resemblesSpoken(text, this.spoken)
    if (echoByText || echoByEnergy) {
      bargeDiag(`ECHO-DROP text="${text}" vd=${vd} rms=${rms.toFixed(4)} byText=${echoByText} byEnergy=${echoByEnergy}`)
      this.echo.noteBargeIn()
      this.syncDuplex()
      return
    }

    // 唤醒模式只回识别结果给客户端做唤醒词匹配，不进入 LLM/TTS
    if (this.mode === 'wake') {
      this.deps.send({ type: 'asr.final', text, queueRemaining: 0 })
      return
    }

    // 当前轮还没跑完（未在应答 / 思考中）：不打断、不消费，仅把这句排进队列；
    // 排队句会在本轮播完后由 runTurn 回放，并同样走下面的直连拦截，
    // 避免被丢给大模型由 skill 提示引导大模型播放（破坏「按歌手浏览要给候选列表让用户选」）。
    if (this.processing) {
      this.enqueueDuringBusy(text)
      return
    }

    // 空闲：音乐/音量/记忆等意图明确的指令直连拦截，确定性落地，绕开大模型
    // （避免模型幻觉「说播放却没播放 / 说调音量却没调」）。没有音乐源时不拦截音乐类。
    // 这里统一下发一次 asr.final（「我说」卡片数据源）。
    //
    // ⚠️ 绝不在这里 `await handleDirectCommand(text)`：天气/时间/百科等直连命令内部
    // `await speakReply`，而 speakReply 在 processing=false 时会 `await playback` 死等
    // 整段播报（几十秒）→ finalizeUtterance 卡住 → finalizeChain 一直 busy → 播报期所有
    // 插话定稿排队饿死，直到播报播完才集中定稿＝「播完才进队列」（2026-11-19 埋点铁证）。
    // 改为首句也统一走 runTurn：runTurn 内 processing=true，speakReply 走「不 await playback」
    // 分支，播放等待由 runTurn 自己的 await playback 统一管理；runTurn 内也会再拦一次直连
    // 命令（幂等，见 runTurn 里的注释）。这样 finalizeChain 在下发后立刻释放，插话能及时定稿。
    // 记住这句用户定稿，供后续拦"播报期尾音重复定稿"（见 userSaid 字段注释）
    this.userSaid.push(text)
    if (this.userSaid.length > 4) this.userSaid.shift()
    this.deps.send({ type: 'asr.final', text, queueRemaining: this.queue.length })
    // 首字提速：定稿即开始预热 TTS 连接并周期保活，趁 LLM 思考期把 TLS 建连做掉。
    this.startTtsWarmup()
    void this.runTurn(text)
  }

  /**
   * 当前轮还没跑完（思考 / 播报）时把这句排进队列，并把识别原文经 asr.queued 透传回客户端：
   * 客户端据此更新「我说」右上角的排队数，并对 text 做「小熊小熊」匹配——命中就发
   * session.skip_current 跳过当前句（招呼由客户端本地播），网关据 dropText 把这句唤醒词移除。
   * 队列满时不入队，但仍发 asr.rejected（带 text）：让客户端在队列满时也能识别唤醒词打断，
   * 而不是把唤醒词连同拒收一起吞掉。
   */
  private enqueueDuringBusy(text: string): void {
    if (this.queue.length >= MAX_QUEUE) {
      this.deps.send({
        type: 'asr.rejected',
        text,
        reason: 'queue-full',
        message: messages(this.lang).queue.full(),
      })
      return
    }
    this.queue.push(text)
    this.deps.send({
      type: 'asr.queued',
      text,
      position: this.queue.length,
      size: MAX_QUEUE,
      message: messages(this.lang).queue.accepted(this.queue.length, MAX_QUEUE),
    })
    // 插话定稿若恰好落在 runTurn 退出之后（此刻 while 已因「shift 到空」break、
    // processing=false、finally 兜底也已执行完），队列项就没人消费——必须主动 kick。
    this.kickQueueWhenIdle()
  }

  /**
   * 无 runTurn 在跑时主动 kick 一轮消费队首。播报期插话「定稿晚于播报结束」时，队列会在
   * runTurn 退出后才被填入，runTurn 的 while 与 finally 兜底都赶不上——必须在这里补一刀。
   * 入队路径与 runTurn finally 的兜底共用本入口：processing 检查放在 shift 之前，谁先把
   * processing 置真谁负责消费，另一个直接返回，杜绝「两路 kick 各 shift 一句、其中一句
   * 因 processing 已真被 runTurn 开头 return 丢弃」的竞态。
   */
  private kickQueueWhenIdle(): void {
    if (!this.active || this.cancelled || this.processing || this.queue.length === 0) return
    const next = this.queue.shift()
    if (!next) return
    bargeDiag(`QUEUE-KICK runTurn text="${next}" remain=${this.queue.length}`)
    // 这条路径不经过 runTurn 的 while 顶部（那句 asr.final 在 runTurn 外部），
    // 这里补发让「你说」卡片切到这句插话，与正常 shift 路径一致。
    this.deps.send({ type: 'asr.final', text: next, queueRemaining: this.queue.length, fromQueue: true })
    void this.runTurn(next)
  }

  /**
   * 串行跑完一整条链：当前回答 → 等客户端播完 → 队首插话 → …
   * processing 在整条链（含等播完）结束前一直为 true，中途定稿的句子只会进队列。
   * 这样既不会两轮 turn 号互相踩踏，也保证下一句的识别内容要等播完才显示。
   */
  private async runTurn(text: string): Promise<void> {
    if (this.processing) return
    this.processing = true
    // 整条链共用一个 turn：串行执行，不存在两轮互相踩踏。
    // cancel / start 会 ++turn，链据此自行退出。
    const turn = ++this.turn
    this.cancelled = false
    try {
      let current: string | undefined = text
      while (current !== undefined) {
        // 新的一句开始：清除上一句可能的「跳过当前」标志。
        // 必须在 armPlaybackWait 之前复位，否则被跳过的当前句会让下一句也被误停。
        this.skipRequested = false
        // 每一句的播报内容与上一句无关，清空回声比对样本
        this.spoken.length = 0
        this.downlinkBytes = 0
        // 先建好等待再开播：客户端可能在音频下发完之前就回执播完
        const playback = this.armPlaybackWait()
        let ttsStarted = false
        let directHandled = false
        try {
          this.deps.data.insertCommandLog(this.deviceId, current, 'pending')
          // 排队回放的句子先过 skill 定稿钩子：播报期问「要不要记」后用户的「好」排到这里，
          // 由 preference skill 此时才真正落库（finalizeUtterance 里 pb=true 不处理确认）；
          // 播报期插话的偏好句也在这里补 stage，runAgent 才能把追问拼进同一段 TTS。
          // 详情介绍确认同样优先于偏好确认（播报期插话排队的「好」也要能对上）。
          if (await this.dispatchIntroConfirm(current)) {
            directHandled = true
          } else if (await this.dispatchFinalize(current)) {
            directHandled = true
          } else {
            // 排队回放的句子也要走直连拦截（音乐/音量/记忆），不能丢给大模型自动播放；
            // 首句已由 finalizeUtterance 拦过，这里再拦一次是幂等的（非指令会返回 false）。
            directHandled = await this.handleDirectCommand(current)
          }
          if (!directHandled) ttsStarted = await this.runAgent(current, turn)
        } catch (err) {
          this.sendError('LLM_ERROR', (err as Error).message)
        }
        if (this.turn !== turn || this.cancelled) break
        // 【报表迟到补口播】工具结果在 stream 内返回时会置 pendingReportCue。
        // 若本轮无 TTS（正是问数工具慢的场景），用本轮已 arm 的 playback 播一句报表口播，
        // 置 ttsStarted=true 走正常 await playback，不再走 turn-no-tts（否则口播被掐断）。
        // 已有原口播则丢弃 pending，避免重复。绝不 ++turn/重 arm。
        if (this.pendingReportCue && this.turn === turn && !this.cancelled) {
          this.pendingReportCue = false
          this.reportCueTurn = turn
          if (!ttsStarted && !directHandled) {
            ttsStarted = true
            this.speaking = true
            this.playbackPending = true
            this.emitTtsStart()
            // 【2026-11-27 真机修复】这条 runTurn 内补口播路径此前只发 TTS、没发 llm.delta，
            // 导致「报表已生成，请看屏幕」播了但助手框空白。与 speakReportCue 一致补发文本。
            const reportCue = messages(this.lang).report.ready()
            this.deps.send({ type: 'llm.delta', text: reportCue })
            this.deps.send({ type: 'llm.done' })
            await this.speakTextChunks(reportCue, turn)
            if (!this.skipRequested && !this.cancelled) {
              this.speaking = false
              this.deps.send({ type: 'tts.end', durationMs: this.estimatedSpeechMs() })
            }
          }
        }
        // 必须等这一句真正播完，才轮到下一句：否则会掐掉尾音、
        // 也会让「你说」提前跳到下一句识别内容。
        if (ttsStarted || directHandled) {
          this.tightenPlaybackTimeout()
          await playback
        } else this.cancelPlaybackWait('turn-no-tts')
        if (this.turn !== turn || this.cancelled) break
        // 一句播完后的 skill 兜底钩子（preference skill 在这里兜底追问「要不要记」；
        // 主路径是同链追问 onAgentReply，这里 asked 已 true 时自然 no-op）。
        await this.dispatchAfterSpeak(current)
        if (this.turn !== turn || this.cancelled) break
        // 真实对话轮次（非直连命令）结束后，异步抽取并沉淀长期记忆；直连命令（音乐/音量/记忆等）
        // 不进抽取，避免把「放首歌」「清空记忆」这类指令本身当成偏好记下来。
        if (!directHandled) {
          this.pushUserTurn(current)
          void this.runAutoMemory()
        }
        const next = this.queue.shift()
        if (!next) break
        // 让客户端把界面切到这句，并同步权威剩余数（客户端不靠 ±1 猜测）
        this.deps.send({ type: 'asr.final', text: next, queueRemaining: this.queue.length, fromQueue: true })
        current = next
      }
    } finally {
      this.processing = false
      this.stopTtsWarmup()
      // 【报表迟到兜底】工具结果晚于上面消费点到达时（runTurn 已退），processing 刚置 false，
      // 在这里补一次口播。此时 reportCueTurn 仍是旧 turn，speakReportCue 会 ++turn 作废旧轮回调。
      if (this.pendingReportCue && this.active && !this.cancelled) {
        this.pendingReportCue = false
        void this.speakReportCue()
      }
      // 整轮播报结束：停掉软件 AEC，避免空闲期用残留的旧 TTS 参考误消环境声/下一句人声。
      if (this.aecActive) { this.aec.reset(); this.aecActive = false }
      // 队列卡死兜底（真机铁证：skip/break/await playback 提前退出后，队列还剩句子却无人消费，
      // 界面停在「已完成」但队列有内容不动）：会话仍 active、未被取消、且队列非空时，
      // 主动 kick 一轮消费队首。用 setTimeout(0) 异步调度，避免在本轮 finally 内重入。
      // 与 enqueueDuringBusy 的补刀共用 kickQueueWhenIdle（processing 检查在 shift 之前），
      // 两路不会重复消费、也不会把 shift 出的句子丢给一个正在跑的 runTurn。
      if (this.active && !this.cancelled && this.queue.length > 0) {
        setTimeout(() => this.kickQueueWhenIdle(), 0)
      } else if (this.active && !this.cancelled && this.queue.length === 0) {
        // 队列已全部消费完：通知客户端清掉排队角标。否则插话进队列后、最后一句播完，
        // 前端 queuePending 卡在最后值不再归零（「队列没出」真机现象）。
        this.deps.send({ type: 'queue.drained' })
      }
    }
  }

  /** 先建好「等播完」的 Promise，再开始下发，避免回执早于等待而丢失。 */
  private armPlaybackWait(): Promise<void> {
    this.cancelPlaybackWait('arm-new-window')
    // 新播放窗口：重置 tts.idle 幂等标志（每句各自收尾一次）
    this.ttsIdleSentForTurn = false
    return new Promise<void>((resolve) => {
      const done = (fallback: boolean) => {
        // 【关键日志·长期保留】播放等待处结：fallback=true 表示 timer 自然到期（回执丢了），
        // false 表示回执到达/主动取消。必须能区分，禁止定位后删除。
        bargeDiag(`PB-WAIT-DONE fallback=${fallback} turn=${this.turn} downlink=${this.downlinkBytes}`)
        if (this.playbackTimer) clearTimeout(this.playbackTimer)
        this.playbackTimer = null
        this.playbackResolve = null
        // 播完（或超时）后关闭回声门控窗口（duck 已砍，无需恢复音量）
        this.playbackPending = false
        // 计时器自然到期（回执可能丢失）：补发一次 tts.idle，避免前端卡「正在播报」直到 watchdog。
        // 原生回执正常到达时走不到这（timer 已被 resolvePlayback 清掉），对 Android 零影响。
        if (fallback) this.emitTtsIdle('playback-timeout')
        resolve()
      }
      this.playbackResolve = done
      // 用固定上限兜底，客户端没回执也不会把队列卡死；
      // 下发完音频后会按实际时长收紧。
      this.playbackTimer = setTimeout(() => done(true), TIMEOUT_DEFAULTS.playbackAckMs)
    })
  }

  /** 分批流水线播报：把 playback 兜底等待延长到覆盖整轮，避免早期批次时 30s 兜底就到期
   *  提前 resolve await playback → 会话退下掐掉剩余批次。按总字数估算整轮时长（~0.3s/字）+余量。 */
  private deferPlaybackWaitForChunks(totalChars: number): void {
    if (!this.playbackTimer || !this.playbackResolve) return
    clearTimeout(this.playbackTimer)
    const ms = Math.max(TIMEOUT_DEFAULTS.playbackAckMs, totalChars * 320 + 10_000)
    const done = this.playbackResolve
    this.playbackTimer = setTimeout(() => {
      this.playbackPending = false
      this.playbackTimer = null
      this.playbackResolve = null
      // duck 已砍，无需恢复音量
      // 长播报整轮兜底计时器到期：回执大概率丢了，补发 tts.idle（幂等）
      done(true)
    }, ms)
  }

  /** 按本窗口已下发的音频字节估算播完时长（24kHz/16bit/mono=48000 字节/秒=48 字节/ms）。
   *  随 tts.end 下发给客户端设「精确收尾 timer」，专治 iOS 网关 DATA_STALL 时 tts.idle
   *  下发不出来、客户端干等 60s watchdog 导致「唤醒后只能聊一次」。tts.idle 正常到达
   *  客户端会清掉该 timer，故对 Android（回执正常）零影响。留 1.5s 余量覆盖句尾。 */
  private estimatedSpeechMs(): number {
    return Math.round((this.downlinkBytes / 48) + 1500)
  }

  /** 音频下发完后按实际时长收紧超时，避免客户端断线时白等 30 秒。 */
  private tightenPlaybackTimeout(): void {
    const resolve = this.playbackResolve
    if (!resolve) return
    if (this.playbackTimer) clearTimeout(this.playbackTimer)
    // 24kHz/16bit/mono = 48000 字节/秒。余量从 1.5s 提到 4s：确认句常被切成多段
    // （"正在为你播报："+标题+"，请稍等。"），段间 TTS 合成 ttfb 实测可达 3.4s，
    // 纯音频时长估算不含段间等待，余量太小会提前 fallback 补发 tts.idle → CANCEL
    // 掐掉尚在收尾的播报（真机"播报没播完/打架"）。回执正常到达时 timer 已被清，零影响。
    const estimatedMs = (this.downlinkBytes / 48000) * 1000 + 4000
    const waitMs = Math.max(2000, estimatedMs)
    bargeDiag(`PB-WAIT-ARM turn=${this.turn} downlink=${this.downlinkBytes} estimateMs=${waitMs}`)
    // 这是最准的「应该已播完」时刻：回执到这里还没来基本可判定丢失，补发 tts.idle（幂等）。
    // Android 回执远早于此时到达、timer 已被清，走不到这里。
    this.playbackTimer = setTimeout(() => resolve(true), waitMs)
  }

  private cancelPlaybackWait(source = '?'): void {
    // 【关键日志·长期保留】记录谁清掉了 playback 兜底 timer。iOS 真机曾出现
    // 25s playback-timeout 兜底未触发、回执晚 212s，怀疑 timer 被某条路径 clear。
    // 只有看到这条日志才知道是哪个调用点清的，禁止定位后删除。
    bargeDiag(`PB-TIMER-CLEAR cancel source=${source} hadTimer=${!!this.playbackTimer} turn=${this.turn}`)
    if (this.playbackTimer) clearTimeout(this.playbackTimer)
    this.playbackTimer = null
    // 让正在 await 的链立刻解除阻塞，链随后会检查 cancelled 自行退出
    // 传 false：主动取消绝非「播完」，不能补发 tts.idle
    this.playbackResolve?.(false)
    this.playbackResolve = null
  }

  // 【2026-11-22】原 scheduleAuthoritativeTtsIdle 已删除：tts.idle 统一由 playback_done 发，
  // 覆盖所有播报路径（runAgent + speakReply 直出），不再用只覆盖 runAgent 的定时器。

  private resolvePlayback(source = '?'): void {
    // 【关键日志·长期保留】记录谁解除了播放等待。回执到达、TTS 失败、打断都会走这里，
    // done(false) 内部会清 timer；必须能追溯，禁止定位后删除。
    bargeDiag(`PB-TIMER-CLEAR resolve source=${source} hasResolve=${!!this.playbackResolve} turn=${this.turn}`)
    // 传 false：这是「回执到了」触发的解除等待，tts.idle 由调用方走 emitTtsIdle 统一发。
    // TTS 失败路径也调它解除等待，那些路径本就不该发 tts.idle。
    this.playbackResolve?.(false)
  }

  /**
   * 下发 tts.stop：除了给 JS 主连接的 ServerEvent，还必须在 role=pcm 原生直连上发一条文本帧。
   * 真机铁证：cancel 后已发出的音频帧还在 WS/原生队列里，236ms 后到达原生 → writePcmFrame
   * 看到 !playRunning 又 startPlayback，把刚停掉的播报重新拉起来，多响 6~12 秒。
   * 原生收到这条文本帧后设 discard 标志，丢弃在途帧直到下一个 tts.start（新句）才放行。
   */
  /**
   * 让原生丢弃在途音频帧。必须无条件调用（不受 wasPlaying 限制）：
   * 真机铁证打断时 playbackPending 可能已是 false，若按 wasPlaying 判断就不发控制帧，
   * 在途帧 236ms 后重启 AudioTrack，而控制帧下一次才到（晚 15s），discard 形同虚设。
   * 没在播时发 discard 也无害——下一个 tts.start 会清除标志。
   */
  private discardInFlightAudio(source: string): void {
    try {
      this.deps.sendPcmControl?.({ type: 'tts.stop' })
      bargeDiag(`PCM-CTRL tts.stop sent source=${source} turn=${this.turn}`)
    } catch { /* 控制帧失败不影响主流程（旧基座没有该通道） */ }
  }

  private emitTtsStop(): void {
    this.deps.send({ type: 'tts.stop' })
    this.discardInFlightAudio('emitTtsStop')
  }

  /** 下发 tts.start：同步经 pcm 连接告知原生"新句开始、清除 discard 标志"。
   *  与 emitTtsStop 配对——tts.stop 让原生丢在途帧，tts.start 让原生放行新句帧。 */
  private emitTtsStart(): void {
    this.deps.send({ type: 'tts.start', format: 'pcm16', sampleRate: 24000 })
    try {
      this.deps.sendPcmControl?.({ type: 'tts.start' })
    } catch { /* 控制帧失败不影响主流程 */ }
  }

  /**
   * 幂等下发 tts.idle：一个播放窗口（armPlaybackWait 之间）只发一次。
   * 两个出口共用：原生 playback_done 回执（pcm-done）+ 播放计时器到期兜底（playback-timeout）。
   * Android 回执正常时走 pcm-done 置位，兜底计时器已被 clear、永不触发——行为与改动前一致。
   */
  private emitTtsIdle(source: string): void {
    if (this.ttsIdleSentForTurn) {
      bargeDiag(`TTS-IDLE SKIP already-sent source=${source}`)
      return
    }
    this.ttsIdleSentForTurn = true
    bargeDiag(`TTS-IDLE SEND source=${source} pb=${this.playbackPending}`)
    this.deps.send({ type: 'tts.idle' })
  }

  /**
   * 边生成边合成：LLM 流式出字，遇到句末标点就把这句立刻交给 TTS，
   * 让首声在 LLM 还没生成完时就响，显著降低语音延迟。
   * 节奏：首批有一整句就发（首声最快），之后攒够 ~75 字一批，批间流水线衔接。
   * turn 用于识别「这一轮已被打断」：旧轮的所有下发都要停。
   */
  /** @returns 是否发出过 tts.start（决定要不要等播放完成回执） */
  private async runAgent(text: string, turn: number): Promise<boolean> {
    if (!this.agent) return false
    // skipRequested 也视为「当前句已作废」：停止后续 delta 下发与 enqueue，
    // 但不清队列、不 ++turn，runTurn 的链得以继续播队首下一句。
    const stale = () => this.turn !== turn || this.cancelled || this.skipRequested
    let buffer = ''
    let ttsStarted = false
    let timedOut = false
    /** 本句已入队的字数：兜底计时按累计值延长，流式批次再多也不会把兜底缩短。 */
    let sentChars = 0
    // LLM 自由回答不设字数上限：界面显示与播报都完整输出。
    // 曾有个 100 字闸门（emittedChars/lengthCapped），超限就停发 llm.delta + enqueue——
    // 导致"总结十大瞬间"只列前几个、界面和播报都被砍。按用户要求移除，字数交给系统提示词
    // 的"言简意赅但要列全"约束，不再在代码里硬截断。
    // 【2026-11-22 原则：边合成边读，绝不一次合成整段】
    // 9529 TTS 接口非流式（整段合成完才返回 WAV），"流式"只能在网关侧做：
    // 断句后一句一批立刻合成，批间流水线（上一批在播、下一批在合成）。
    // 断句以标点收尾、绝不在字数处硬切：句末标点和逗号遇到就切，无标点继续攒到标点。
    // 整段一次 synthesize 仍会超时（300+ 字实测 42s），靠标点自然断批把单次合成压到一句长度。
    // TTS 消费者：并行合成 + 按入队顺序下发；stale/timedOut 的句子不下发（在途合成由 abortAll 掐断）。
    const queue = new SpeechQueue(
      (chunk, idx, signal) => this.synthesizeSentence(chunk, idx, signal),
      (result, idx, signal) => {
        // LLM 超时后本轮已放弃、改播 mp3 兜底，delta 阶段已入队的句子不能再下发，否则撞车。
        if (timedOut) return
        this.playSentence(result, idx, turn, signal)
      },
      this.ttsConcurrency,
    )
    this.activeSpeechQueues.add(queue)
    // 生产者：断出一句完整句子就入队（标点收尾）。首批顺带发 tts.start。
    const enqueue = (sentence: string): void => {
      const clean = sanitizeForSpeech(sentence)
      if (!clean) return
      if (!ttsStarted) {
        ttsStarted = true
        this.speaking = true
        this.playbackPending = true
        this.emitTtsStart()
        // 首批入队即开保护窗：SpeechQueue 会在 push 后立即启动消费者开始合成/下发，
        // 此刻 llm.done 还没到（LLM 仍在流式输出）。批次间隙原生误发的 playback_done 必须
        // 从这一刻起就被忽略，不能等 llm.done 才开保护——否则早期批次的误回执会被当整轮
        // 播完，提前 resolvePlayback/发 tts.idle，前端收尾、掐掉后续批次（真机踩过的坑）。
        this.ttsDispatching = true
      }
      sentChars += clean.length
      // 覆盖整轮分批（否则 armPlaybackWait 的兜底在早期批次就到期，提前 resolve 掐掉剩余批次）
      this.deferPlaybackWaitForChunks(sentChars)
      bargeDiag(`TTS-ENQ len=${clean.length} text="${clean.slice(0, 24)}"`)
      queue.push(clean)
    }
    // 超时看门狗：上游 LLM 卡住/冷启动慢时，主动舍弃本轮流式增量、断开下行播放，
    // 立即播友好兜底，不让用户干等、也不暴露技术故障（用户：「不要让用户觉得好慢」）。
    // 【空闲超时，不是总时长超时】每次收到正文/思考增量都把计时器续期——只要模型还在吐字就
    // 一直等。真机铁证：原实现是「整轮 15s 总超时」，"总结科比十大瞬间"这类长回答生成本身
    // 就要 16s+，到点被砍 → 播 llm-error、一个字都不说（14:58:37 收到识别、14:58:53 报错）。
    // 首包另给宽限：think 开启时推理模型首 token 可能要 60~90s（实测复杂问题 88s），
    // 故首个增量前用 THINK_LLM_TIMEOUT_MS(120s)；未开启思考仍用短超时快速兜底。
    const thinkEnabled = this.lastVoice?.params?.think === true
    const idleMs = this.deps.llmTimeoutMs ?? this.timeouts.llmMs
    const firstMs = this.deps.llmTimeoutMs ?? (thinkEnabled ? THINK_LLM_TIMEOUT_MS : this.timeouts.llmMs)
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let rejectTimeout: ((err: Error) => void) | null = null
    /** 重新计时：首包前用 firstMs，开始吐字后每次增量都按 idleMs 续期 */
    const armLlmTimeout = (ms: number) => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      timeoutTimer = setTimeout(() => rejectTimeout?.(new Error('LLM_TIMEOUT')), ms)
    }
    /** 有增量就续期（思考帧也算：思考期模型确实在工作，不能当卡死） */
    const bumpLlmTimeout = () => armLlmTimeout(idleMs)
    const replyPromise = this.agent.reply(
      text,
      (delta) => {
        if (stale() || timedOut) return
        bumpLlmTimeout()
        // 无字数闸门：llm.delta 全量下发，界面与播报都完整。
        this.deps.send({ type: 'llm.delta', text: delta })
        buffer += delta
        let cut = sentenceCut(buffer)
        while (cut > 0) {
          enqueue(buffer.slice(0, cut))
          buffer = buffer.slice(cut)
          cut = sentenceCut(buffer)
        }
        // 边生成边播：断出的一句已在 enqueue 里入队，SpeechQueue 自动启动消费者立即合成，
        // 不再等整段回复生成完，也不必等队尾全部断完。
      },
      (delta) => {
        // 思考过程只给界面看，不进 buffer、不进 TTS。
        // 【深度思考开关】关（默认，params.think 非 true）时不下发 llm.thinking：上游推理模型
        // 即便仍返回 reasoning_content（9529 统一映射成 thinking block），也不该显示思考框——
        // 用户既然关了深度思考，就不想看到推理链。仍要 bumpLlmTimeout（思考期模型在工作，
        // 不能因「没吐答案字」被当卡死），只是把思考内容丢弃。答案 content 照常走 onDelta。
        if (stale() || timedOut) return
        bumpLlmTimeout()
        if (!thinkEnabled) return
        this.deps.send({ type: 'llm.thinking', text: delta })
      }
    )
    // 超时后 replyPromise 仍在跑：挂个空 catch 避免产生未处理 rejection
    void replyPromise.catch(() => undefined)
    try {
      const full = await Promise.race([
        replyPromise,
        new Promise<string>((_, reject) => {
          rejectTimeout = reject
          armLlmTimeout(firstMs)
        }),
      ])
      if (stale()) {
        this.deps.data.insertCommandLog(this.deviceId, text, 'cancelled')
        return ttsStarted
      }
      // LLM 回复自动学习：用 learnFromAnchors 从识别原文取用户词、从 LLM 回复里按锚点
      // （《》/播放：）取规范词，再交规则链判学。比旧的滑动窗口 learnFromTexts 更准，
      // 且 homophone/source-correction 规则都有公共子串≥2护栏，不再误学"神父→神赋"。
      if (this.deps.correctionSyncer) {
        void this.deps.correctionSyncer.learnFromAnchors(text, full, { source: 'llm' })
      }
      enqueue(buffer)
      buffer = ''
      // skill 追问：把「要我帮你记下来吗？」等拼进同一条 TTS 链，和回答连续播——
      // 不再等播完回执后单独 speakReply（那样中间有 tts.end→tts.start 停顿，
      // 用户体感「播报停了、突然冒出一段」）。preference skill 的 onAgentReply 在这里
      // 置 asked=true 建立确认上下文。
      const appendTts = this.dispatchAgentReply(text, full)
      if (appendTts) {
        this.deps.send({ type: 'llm.delta', text: appendTts })
        enqueue(appendTts)
      }
      this.deps.data.insertCommandLog(this.deviceId, text, full.slice(0, 200))
      // 分批流水线合成下发。ttsDispatching 已在首批 enqueue 时置 true（见上），
      // 一直保持到整链 drain 完；期间原生批次间隙的 playback_done 一律忽略（不当整轮播完），
      // 避免前端提前收尾/退下掐掉剩余批次。
      // 【关键顺序】必须先把剩余句子入队（首批在流式增量里已入队并发过 tts.start）再发 llm.done：
      // 前端 llm.done 处理里 `if(!answerHasTts) markAnswerDone()` 会启动 T1(30s) 静默计时；
      // tts.start 到达才置 answerHasTts=true。若 llm.done 先到，T1 就开始跑，长播报超 30s →
      // T1→T2→standby→cancelled → 掐断剩余批次（真机铁证：847字/13批播报在第5批、
      // 距 tts.start 47s≈30+15 断）。换成 tts.start 先到后，llm.done 时 answerHasTts 已 true。
      // 尾巴（含未成句部分）已由 enqueue(buffer) 入队；首批可能早已在流式增量里发过 tts.start。
      bargeDiag(`TTS-SENTENCES chars=${sentChars} left=${queue.size}`)
      this.deps.send({ type: 'llm.done' })
      await queue.drain()
      this.activeSpeechQueues.delete(queue)
      // 错误聚合：只有「整段一句都没合成成功」才提示；部分句子失败照常播其余句，不提示。
      // 整轮只发一次提示、只解一次播放等待。并行多句各自 resolve 会误解除整轮。
      if (queue.hadError && !queue.anySucceeded && !stale() && !timedOut) {
        this.deps.send({ type: 'client.cue', cue: 'tts-error' })
        this.playbackPending = false
        this.resolvePlayback('tts-aggregate')
      }
      this.ttsDispatching = false
      if (ttsStarted && !stale()) {
        this.speaking = false
        // 所有批次音频已下发完毕、进入「等原生播空回执」阶段；downlinkBytes 用于估算应播完时刻。
        // 若之后既无 PB-DONE、也无 playback-timeout 兜底日志，说明 merge 卡在这之后。
        bargeDiag(`TTS-ALL-SENT turn=${this.turn} downlink=${this.downlinkBytes} -> await playback_done`)
        this.deps.send({ type: 'tts.end', durationMs: this.estimatedSpeechMs() })
        // tts.idle 由 playback_done（原生播空回执）统一发，覆盖所有播报路径。
      } else if (!ttsStarted && !stale()) {
        // 整句都不可念（大模型泄漏的控制符 / 空回复 / 只剩符号）：绝不当作正文念出来，
        // 给一句兜底口播，让人能自然重说一遍。兜底句有 TTS 下发，返回 true 让 runTurn
        // 等它播完回执再 shift 队列下一句。
        await this.speakReply(messages(this.lang).llmFallthrough())
        return true
      }
      return ttsStarted
    } catch {
      queue.abortAll()
      this.activeSpeechQueues.delete(queue)
      this.ttsDispatching = false
      if (stale()) return ttsStarted
      // 超时或任何 LLM 异常：主动舍弃本轮、断开下行、给友好兜底，不 sendError 技术错误。
      // 不 cancelPlaybackWait：兜底口播仍由 runTurn 的 await playback 等它真正播完——
      // 若提前解除，下一句会在兜底句还在播时下发，被客户端 isSpeaking 抗重复挡掉而无声，
      // asr.final 也被挡导致排队角标不动（「排队卡死」的完整因果链，2026-11-16 实锤）。
      timedOut = true
      if (ttsStarted) this.emitTtsStop()
      this.speaking = false
      this.playbackPending = false
      // LLM 失败兜底改用本地 mp3 提示音，不再用 TTS 念 llmUnavailable 文本——
      // TTS 本身可能也坏了，用 TTS 兜底等于没有兜底。mp3 打包在客户端、不依赖网关/TTS。
      this.deps.send({ type: 'client.cue', cue: 'llm-error' })
      // 【2026-11-27】助手框兜底文字：此前 catch 只发 llm.done 不发 llm.delta，
      // 用户看到「还在想」→ llm.done 收尾 → 助手框空白、什么提示都没有（真机铁证：
      // 问数工具全失败时）。补一句文本让助手框如实告知，不编造数据。
      this.deps.send({ type: 'llm.delta', text: messages(this.lang).llmUnavailable() })
      // 没有 llm.done 前端会停在 thinking 态，补发一个让界面收尾（LLM_ERROR 路径不发）
      this.deps.send({ type: 'llm.done' })
      // 返回 false：本轮没产生 TTS 播报，runTurn 会 cancelPlaybackWait 立即推进队列下一条。
      return false
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
    }
  }

  /**
   * 下发一句 TTS：流式合成逐帧转发。带帧间看门狗——上游（builtin / dashscope ws）挂起
   * 不产帧也不报错时，`queue.drain()` 会永久挂起且在 LLM 超时看门狗覆盖之外，整链死锁、
   * 队列再没人消费（用户要求「TTS 也要超时兜底，不能卡死对话」）。流式合成帧间隔为毫秒级，
   * 帧间超时即判上游挂死：断开本句、已收到的帧照播，tts.end 照常收尾，对话链继续。
   */
  /**
   * 阶段一：并行合成。只做 TTS 调用与收帧，不碰下发/AEC/播放回执——
   * 这样多句能真正并发，且不会因某句先完成就抢播（下发顺序由 SpeechQueue 按入队序号保证）。
   */
  private async synthesizeSentence(sentence: string, idx: number, signal: AbortSignal): Promise<SynthResult> {
    // 真正开始合成：停止预热保活，避免预热请求和正式合成抢连接/占并发槽。
    this.stopTtsWarmup()
    setDiagStage('tts-synth') // 【心跳埋点·长期保留】
    this.spoken.push(sentence)
    if (this.spoken.length > 6) this.spoken.shift()
    bargeDiag(`TTS-SYNTH#${idx} len=${sentence.length} text="${sentence.slice(0, 20)}"`)
    // gapMs 必须 > TTS 单次合成超时（tts/http.ts 的 TTS_TIMEOUT_MS=20s）。
    const gapMs = this.deps.ttsFrameGapMs ?? this.timeouts.ttsFrameGapMs
    const frames: Uint8Array[] = []
    let iterator: AsyncIterator<Uint8Array>
    try {
      iterator = this.tts.synthesize(sentence, signal)[Symbol.asyncIterator]()
    } catch (err) {
      bargeDiag(`TTS-FAIL#${idx} synth threw text="${sentence}"`)
      return { frames: [], error: err }
    }
    try {
      for (;;) {
        if (signal.aborted) return { frames: [], error: new Error('tts aborted') }
        let timer: ReturnType<typeof setTimeout> | null = null
        const next = await Promise.race([
          iterator.next(),
          new Promise<'gap-timeout'>((resolve) => {
            timer = setTimeout(() => resolve('gap-timeout'), gapMs)
          }),
        ])
        if (timer) clearTimeout(timer)
        if (next === 'gap-timeout' || next.done) {
          // 一帧都没收到就超时＝TTS 真没产出，记 error 由聚合层发提示；
          // 收到过部分帧的超时算正常截断，照已有帧播。
          if (next === 'gap-timeout' && !frames.length) {
            bargeDiag(`TTS-FAIL#${idx} gap timeout no frame text="${sentence}"`)
            return { frames: [], error: new Error('TTS gap timeout no frame') }
          }
          break
        }
        frames.push(next.value)
      }
    } catch (err) {
      bargeDiag(`TTS-FAIL#${idx} iter threw text="${sentence}"`)
      return { frames, error: err }
    } finally {
      void iterator.return?.()
    }
    return { frames }
  }

  /**
   * 阶段二：按序下发。只有真正 sendAudio 时才动回声保护/字节统计/诊断阶段——
   * 合成完成但还没轮到播放的句子绝不能碰这些，否则参考信号乱序会把真人声当回声消掉。
   */
  private playSentence(result: SynthResult, idx: number, turn: number, signal: AbortSignal): void {
    if (this.turn !== turn || this.cancelled || this.skipRequested || signal.aborted) return
    for (const frame of result.frames) {
      if (this.turn !== turn || this.cancelled || this.skipRequested || signal.aborted) return
      setDiagStage('tts-send-audio') // 【心跳埋点·长期保留】帧下发段
      this.downlinkBytes += frame.byteLength
      this.echo.onDownlink()
      // 播报首帧 reset 一次，句间延续系数覆盖回声尾（回声保护链只在真正下发时推进）
      if (!this.aecActive) { this.aec.reset(); this.aecActive = true }
      this.aec.pushReference(frame)
      this.deps.sendAudio(frame)
    }
    bargeDiag(`TTS-PLAYED#${idx} frames=${result.frames.length}`)
  }

  /**
   * 会话建连时一次性探测 ASR/TTS/LLM 就绪状态；任一未就绪就下发预录提示音，
   * 让用户「听得见地」知道能力缺失（此时网关还没法用语音播报，只能靠提示音）。
   * 探测走 /api/health 的同一套带缓存逻辑（15s 缓存），重连/重唤醒都便宜，不每次真打服务。
   * 与客户端 health watch 互补：watch 负责「运行中 ok→down」的瞬时变化，这里负责
   * 「建连那一刻就已不可用」的兜底——这种情形 watch 的 prev 为空、不会触发，容易静默失效。
   */
  private async announceCapabilityProblems(): Promise<void> {
    let report: import('./health').HealthReport | null = null
    try {
      report = this.deps.capabilityProbe
        ? await this.deps.capabilityProbe()
        : this.deps.config
          ? await buildHealth(this.deps.config, this.lastVoice)
          : null
    } catch {
      return
    }
    if (!report) return
    const down: Array<'asr-down' | 'tts-down' | 'llm-down' | 'network-down'> = []
    if (!report.asr.reachable) down.push('asr-down')
    if (!report.tts.reachable) down.push('tts-down')
    if (!report.llm.reachable) down.push('llm-down')
    if (!report.network.reachable) down.push('network-down')
    // 临时排查埋点：把探测结果落文件，真机上可经 run-as 读取，定位「发没发 cue」
    // 【异步】同步写改为异步，避免阻塞事件循环
    try {
      const home = process.env.GATEWAY_HOME ?? '.'
      appendFile(
        `${home}/gateway-debug.log`,
        `${new Date().toISOString()} probe down=${JSON.stringify(down)} report=${JSON.stringify(report)}\n`,
        () => {},
      )
    } catch {
      // 调试文件写失败不影响主流程
    }
    for (const cue of down) this.deps.send({ type: 'client.cue', cue })
  }

  private async start(
    _sessionId: string,
    lang: Lang,
    timezone?: string,
    mode: 'wake' | 'dialog' = 'dialog',
    voice?: VoiceConfig
  ): Promise<void> {
    this.lang = lang
    // 通用媒体控制（系统能力，非 skill）：按当前 lang 构造
    this.mediaControl = new MediaControl({
      media: this.media,
      lang: this.lang,
      send: (e) => this.deps.send(e),
      speak: (t) => this.speakReply(t),
      onStop: () => this.dispatchMediaStop(),
      defaultLoop: () => this.defaultLoop,
    })
    // 内容播放执行器（装配层注入实现）：依赖用 getter 读会话当前值，切源/重武装即时生效。
    // 只构造一次——它持有跨轮 pendingCandidates/nextFallback，重武装（复用会话）时重建会丢候选歌单。
    if (!this.content) {
      const executorDeps: ContentExecutorDeps = {
        lang: () => this.lang,
        speak: (t) => this.speakReply(t),
        send: (e) => this.deps.send(e),
        queueRemaining: () => this.queue.length,
        media: this.media,
        getSource: () => this.musicSource,
        candidateFetcher: this.deps.candidateFetcher,
        defaultLoop: () => this.defaultLoop,
        defaultVolume: () => this.defaultVolume,
        autoLoop: () => this.autoLoop,
        autoSubtitle: () => this.autoSubtitle,
        clearNewsContext: () => this.dispatchMediaStop(),
        hasPendingDeals: () => this.anySkillHasCandidates(),
        clearPendingDeals: () => this.dispatchClearOtherCandidates(),
        getLastTtsMedia: () => this.lastTtsMedia,
        playNewsVideo: (c) => this.dispatchExternalVideo(c),
        // 无明确内容时（如「放点音乐」「看。」），执行器据此从长期记忆偏好推荐候选，不自动播默认电台。
        getPreferenceKeywords: async () => {
          try {
            return preferenceKeywords((await this.memoryStore?.list()) ?? [])
          } catch {
            return []
          }
        },
      }
      this.content = this.deps.contentExecutorFactory(executorDeps)
    }
    // 用户没带时区或带的是非法值就退回东 8 区
    this.timezone = timezone?.trim() || 'Asia/Shanghai'
    this.mode = mode
    this.active = true
    this.lastVoice = voice
    // 通用 API Key（系统级）：所有工具调用都带上它（不只 MCP），对 LLM 透明。
    setGlobalApiKey(voice?.apiKey ?? '')
    // 构造 skill 实例与提示词片段（首次 start；重武装复用，状态由 cancel/end 清）。
    this.ensureSkills()
    // 【2026-11-27 真机/测试铁证】asr/tts 实例必须在 await 之前建好：session.start 后
    // 音频帧可能立刻到达（用户唤醒即开口 / 测试连发帧），若 asr 要等 loadRemoteSkillAddon
    // 这个网络 await 才创建，帧会先到 → this.asr undefined → 抛 TypeError、后续音频全丢。
    // 按客户端设置展开三套能力配置并构建实例：地址 / 密钥 / 参数一律来自设置，
    // 不再读网关硬编码。每次 start 重建（重武装也重建，状态由 reset 清空，跨轮记忆不丢）。
    const resolved = this.deps.resolveVoice(voice, this.timeouts)
    this.asr = this.deps.createAsr(resolved.asr)
    this.tts = this.deps.createTts(resolved.tts)
    // 新会话（或重武装）作废旧会话的在途回调与排队
    this.turn += 1
    this.cancelled = false
    this.processing = false
    this.speaking = false
    this.playbackPending = false
    this.queue.length = 0
    this.finalizeChain = Promise.resolve()
    this.cancelPlaybackWait('reset')
    this.echo.release()
    this.syncDuplex()
    this.asr.reset()
    this.vad.resetForSessionStart() // 保留唤醒后已缓存的起音帧，避免"统计一下"首字被清掉
    this.roundHadFinalText = false // 会话重置：本轮成功定稿标志归零
    this.speechStartSent = false
    // 远端 Skill（19529 /skills）动态加载：把服务端维护的指引追加进 systemPrompt，规则不在代码硬编码。
    // 只影响 agent 的 systemPrompt（agent 在下面构造），放在 asr 就绪后，避免挡住上行帧。
    await this.loadRemoteSkillAddon(voice)

    // 重新武装 vs 全新：agent 已存在即视为重武装。普通重唤醒/重连（来源未变）保留原 agent
    // （含本轮对话上下文，不丢）；仅当来源真的变了（如切到 DashScope）才重建 LLM 客户端，
    // 让「切换来源」立即生效，同时记忆已缓存直接复用、不丢长期记忆。
    const llmKey = JSON.stringify(resolved.llm)
    const rearm = this.agent !== null
    const llmChanged = this.lastLlmKey !== llmKey
    if (rearm && !llmChanged) {
      // 来源没变：保留原 agent（对话历史不丢），仅复位在途轮次与播放/回声状态。
      this.lastLlmKey = llmKey
      return
    }
    if (rearm) {
      // 来源变了：重建 agent（记忆已缓存复用，不丢长期记忆）；切来源本就发生在设置页、非对话中途，
      // 本轮对话历史随旧 agent 作废可接受。重建前先关掉旧 MCP 客户端（stdio 子进程 / 网络连接）。
      await this.agent?.closeMcp?.()
      this.agent = mode === 'wake'
        ? null
        : await this.deps.agentFactory(
            resolved.llm,
            lang,
            this.timezone,
            () => this.getLocation(),
            this.memoryStore,
            this.memoryContext,
            () => this.requestClientLocation(),
            () => this.media.getNowPlaying(),
            this.autoMemory,
            this.mcpServers,
            this.mcpRetryCount,
            this.mcpSessionCheckMs,
            this.deps.correctionSyncer?.engine,
            this.skillPromptAddon,
            () => this.detailContext,
            (report) => this.notifyReport(report)
          )
      this.lastLlmKey = llmKey
      return
    }

    // 全新会话：清空跨轮状态并重建 LLM（重武装/re-arm 走上面的早返回，不清商品候选）
    this.content.reset('start')
    this.dispatchSessionReset('start')
    this.recentUserTurns = []
    this.autoExtractRuns = 0
    // 报表口播去重状态：新会话清空，允许重新查询时重新播
    this.pendingReportCue = false
    this.reportCueTurn = -1
    this.lastReportSig = ''
    // 唤醒模式不需要 LLM，省掉一次模型实例构造
    // 加载该设备的长期记忆并注入系统提示（让助手「知道你的习惯」）；
    // memoryStore 同时交给工具层，供 remember/recall/forget 读写。无 deviceId 则无记忆。
    const memoryStore: MemoryStore | undefined = this.deviceId
      ? {
          save: (k, v) => this.deps.data.saveMemory(this.deviceId, k, v),
          list: () => this.deps.data.getMemories(this.deviceId),
          forget: (q) => this.deps.data.forgetMemory(this.deviceId, q),
        }
      : undefined
    const memoryContext = memoryStore
      ? messages(this.lang).memory.context(formatMemories(await this.deps.data.getMemories(this.deviceId)))
      : undefined
    // 缓存记忆相关引用，重武装时直接复用（记忆本就来自同一设备，无需重新拉取）。
    this.memoryStore = memoryStore
    this.memoryContext = memoryContext
    this.agent =
      mode === 'wake'
        ? null
        : await this.deps.agentFactory(
            resolved.llm,
            lang,
            this.timezone,
            () => this.getLocation(),
            memoryStore,
            memoryContext,
            () => this.requestClientLocation(),
            () => this.media.getNowPlaying(),
            this.autoMemory,
            this.mcpServers,
            this.mcpRetryCount,
            this.mcpSessionCheckMs,
            this.deps.correctionSyncer?.engine,
            this.skillPromptAddon,
            () => this.detailContext,
            (report) => this.notifyReport(report)
          )
    this.lastLlmKey = llmKey
    this.sessionRowId = await this.deps.data.createSession(this.deviceId, Date.now())
  }

  private cancel(): void {
    // 手动打断：作废当前轮、清空排队，在途回调靠 turn 号退出
    this.dispatchSessionReset('cancel')
    // 无条件让原生丢弃在途音频帧（不受 wasPlaying 判断限制，见 discardInFlightAudio 注释）
    this.discardInFlightAudio('cancel')
    // 【2026-11-23 真机铁证·播报打断后多响12秒】必须把 playbackPending 也算进来。
    // 音频已全部下发（speaking=false）但还在等原生播空回执（playbackPending=true）时，
    // 旧判断 wasSpeaking=false → 不发 tts.stop → 原生继续播那 25s 音频直到自然播完回执，
    // 界面已清（done）但还在响。与 skipCurrent 的 wasPlaying 口径对齐，打断必发 tts.stop。
    const wasPlaying = this.playbackPending || this.speaking
    this.turn += 1
    this.cancelled = true
    // 报表口播：丢弃待播，清去重签名（打断后重说同一句要能重新播）
    this.pendingReportCue = false
    this.reportCueTurn = -1
    this.lastReportSig = ''
    for (const q of this.activeSpeechQueues) q.abortAll()
    this.processing = false
    this.speaking = false
    this.playbackPending = false
    this.queue.length = 0
    // 注意：这里不清空 pendingCandidates（候选歌单）。cancel() 同时服务于
    // 重唤醒(REWAKE→session.cancel+session.start)与彻底退出(DISABLE/CANCEL)，
    // 而 agent 在重唤醒后是保留的（start() 的 agent!==null 早返回），
    // 为保持一致，正在等你「选第几首」的候选列表也应保留，否则重唤醒会丢掉选歌状态。
    // 候选列表只在新会话(start 全新分支)与会话结束(end)时清空。
    this.finalizeChain = Promise.resolve()
    this.cancelPlaybackWait('session-cancel')
    if (wasPlaying) this.emitTtsStop()
    // 手动打断证明是真人，解除回声兜底
    this.echo.release()
    this.syncDuplex()
    if (this.endpointTimer) clearTimeout(this.endpointTimer)
    this.clearFallbackFinalize()
    this.stopTtsWarmup()
    this.asr.reset()
    this.vad.reset()
    this.roundHadFinalText = false // 会话重置：本轮成功定稿标志归零
    this.speechStartSent = false
  }

  /**
   * 播报/思考中重新喊「小熊小熊」：只跳过当前这一句，队列照常继续。
   *
   * 与 cancel() 的本质区别：不 ++turn、不置 cancelled、不清 queue。turn/cancelled 是
   * 「整条链作废」的语义——一旦动它，runTurn 的 while 会在下一处 break，排队的句子
   * 就再没人消费。这里改用一个只作用于「当前项」的 skipRequested 标志：
   * 在途的 speakSentence / runAgent 看到它立即停止下发，但 runTurn 的链继续，
   * 解除播放等待后自然 shift 出队首下一句接着播。客户端的「我在」招呼由客户端本地播。
   * dropText：这句唤醒词刚被 enqueueDuringBusy 放进队列（经 asr.queued 透传给客户端匹配），
   * 不是用户指令——从队尾移除，避免 runTurn 把它当一句话交给 LLM。
   */
  private skipCurrent(dropText?: string): void {
    if (!this.active || this.cancelled) return
    // 没有正在跑的轮次就没什么可跳的，避免误伤空闲态
    if (!this.processing && !this.playbackPending) return
    // 无条件让原生丢弃在途音频帧（见 discardInFlightAudio 注释）
    this.discardInFlightAudio('skipCurrent')
    // 唤醒词本身不该进队列：从尾部找，确保删的是「刚识别的这一句」而非更早的重复文本。
    if (dropText) {
      const i = this.queue.lastIndexOf(dropText)
      if (i >= 0) this.queue.splice(i, 1)
    }
    // 音频已下发完（tts.end）时 speaking 已为 false，但客户端可能仍在播、等 playback_done；
    // 只要处于播放窗口就必须发 tts.stop，否则客户端 isSpeaking 不复位，下一句 tts.start
    // 会被它的抗重复挡掉，队列就卡住不播了。
    const wasPlaying = this.playbackPending || this.speaking
    this.skipRequested = true
    this.speaking = false
    this.playbackPending = false
    // 解除「等播完」阻塞：runTurn 的 await playback 立即返回，随后检查 turn/cancelled
    // 均未变（不在 break 条件里加 skipRequested），于是继续 shift 队列下一句。
    this.cancelPlaybackWait('skip-current')
    if (wasPlaying) this.emitTtsStop()
    // 真人打断，解除回声兜底，恢复全双工拾音，让下一句能被正常识别
    this.echo.release()
    this.syncDuplex()
    if (this.endpointTimer) clearTimeout(this.endpointTimer)
    this.clearFallbackFinalize()
    this.stopTtsWarmup()
    this.asr.reset()
    this.vad.reset()
    this.roundHadFinalText = false // 会话重置：本轮成功定稿标志归零
    this.speechStartSent = false
  }

  private end(): void {
    this.dispatchSessionReset('end')
    this.active = false
    this.cancelled = true
    for (const q of this.activeSpeechQueues) q.abortAll()
    this.turn += 1
    this.speaking = false
    this.playbackPending = false
    this.queue.length = 0
    this.content.reset('end')
    this.finalizeChain = Promise.resolve()
    this.cancelPlaybackWait('session-end')
    if (this.endpointTimer) clearTimeout(this.endpointTimer)
    this.clearFallbackFinalize()
    this.stopTtsWarmup()
    if (this.sessionRowId) this.deps.data.endSession(this.sessionRowId, Date.now())
    this.asr.reset()
    this.vad.reset()
    this.roundHadFinalText = false // 会话重置：本轮成功定稿标志归零
    this.speechStartSent = false
    // 会话显式结束：关掉 MCP 客户端（stdio 子进程 / 网络连接）后销毁对话记忆，
    // 下次 start 视为全新会话（不再保留历史/候选）。
    void this.agent?.closeMcp?.()
    this.agent = null
    // 从设备注册表移除；下次同一 deviceId 的 start 会新建会话而非复用。
    this.deps.onEnded?.()
  }

  private sendError(code: ServerErrorCode, message: string): void {
    this.deps.send({ type: 'error', code, message: messages(this.lang).errors[code] ?? message })
  }

  close(): void {
    this.active = false
    this.playbackPending = false
    this.queue.length = 0
    this.finalizeChain = Promise.resolve()
    this.cancelPlaybackWait('close')
    if (this.endpointTimer) clearTimeout(this.endpointTimer)
    this.clearFallbackFinalize()
    this.stopTtsWarmup()
    this.asr.reset()
    this.vad.reset()
    this.roundHadFinalText = false // 会话重置：本轮成功定稿标志归零
    this.speechStartSent = false
  }
}

/** 单句合成结果：帧数组按序下发，error 由整轮聚合处理（不在这里发 cue/resolve）。 */
interface SynthResult {
  frames: Uint8Array[]
  error?: unknown
}

interface SynthItem {
  idx: number
  text: string
  ctrl: AbortController
  promise?: Promise<void>
  result: SynthResult | null
}

/**
 * TTS 句队列：**并行合成 + 按断句顺序下发**。
 *
 * push 时立即启动该句合成（受并发上限约束，首句不等任何人），合成结果暂存；
 * 下发链严格按入队顺序取句——先 await 该句自己的合成结果，再逐帧下发。
 * 因此后句先合成完也绝不抢在前面的句子之前播（用户：「先合成的先播，不能先完成的播」）。
 * 所有句子共享取消信号，插话/打断时 abortAll 立即掐掉在途 fetch，不白跑到超时打满后端。
 */
export class SpeechQueue {
  private items: SynthItem[] = []
  private pendingSynth: SynthItem[] = []
  private activeSynth = 0
  private nextIndex = 0
  private tail: Promise<void> = Promise.resolve()
  private scheduled = false
  hadError = false
  /** 整轮是否至少有一句合成成功并下发过：只有「一句都没成功」才算整段失败才提示。 */
  anySucceeded = false

  constructor(
    private readonly synth: (text: string, idx: number, signal: AbortSignal) => Promise<SynthResult>,
    private readonly play: (result: SynthResult, idx: number, signal: AbortSignal) => Promise<void> | void,
    private readonly maxConcurrent = 4,
  ) {}

  push(text: string): void {
    if (!text) return
    const item: SynthItem = { idx: this.nextIndex++, text, ctrl: new AbortController(), result: null }
    this.items.push(item)
    this.pendingSynth.push(item)
    this.pumpSynth()
    this.schedule()
  }

  /**
   * 受并发上限约束地启动合成：首句立即开始，其余排队，完成一个补一个。
   *
   * 【首句独占·2026-11-27】首句（idx=0）启动后不立刻拉起其他句，等它合成完再并发其余。
   * 真机铁证：7 句同时发时首句 ttfb 2981ms、其余句仅 228ms——并发让 undici 把首句分到
   * 新建连接（设备端 TLS 建连 ~3s），没复用预热好的热连接；首句单独发时 ttfb 仅 ~100ms。
   * 首句合成完立即播放，其余句在播放期间并发合成，观感无损、首字大幅提前。
   */
  private pumpSynth(): void {
    while (this.activeSynth < this.maxConcurrent && this.pendingSynth.length) {
      const item = this.pendingSynth.shift()!
      this.activeSynth += 1
      item.promise = (async () => {
        try {
          item.result = await this.synth(item.text, item.idx, item.ctrl.signal)
        } catch (err) {
          item.result = { frames: [], error: err }
          this.hadError = true
        } finally {
          this.activeSynth -= 1
          this.pumpSynth()
        }
      })()
      if (item.idx === 0) break // 首句独占热连接：合成完（finally 回调 pumpSynth）再并发其余
    }
  }

  /** 下发链：严格按入队顺序，先等该句自己合成完再播，绝不「谁先完成谁先播」。 */
  private schedule(): void {
    if (this.scheduled || this.items.length === 0) return
    this.scheduled = true
    this.tail = this.tail.then(async () => {
      while (this.items.length) {
        const item = this.items.shift()!
        if (item.promise) await item.promise
        if (item.ctrl.signal.aborted) continue
        if (item.result?.error || !item.result) {
          // synthesizeSentence 把失败作为 result 返回（不抛），这里必须置位，
          // 否则整轮聚合收不到信号——合成失败一个提示音都不发（真 bug）。
          if (item.result?.error) this.hadError = true
          continue
        }
        try {
          await this.play(item.result, item.idx, item.ctrl.signal)
          // 有实际音频帧下发成功：整轮不算全失败，部分句子失败不提示。
          if (item.result.frames.length) this.anySucceeded = true
        } catch {
          this.hadError = true
        }
      }
      this.scheduled = false
      this.schedule()
    })
  }

  drain(): Promise<void> {
    this.schedule()
    return this.tail
  }

  /** 插话/打断：掐掉所有在途合成，避免白跑到超时打满 TTS 后端。 */
  abortAll(): void {
    for (const item of this.items) item.ctrl.abort()
    for (const item of this.pendingSynth) item.ctrl.abort()
  }

  get size(): number {
    return this.items.length
  }
}

/** 英文缩写（Mr./Dr./etc. 等）：其后的点不是句末，不能在这里切断。 */
const EN_ABBREV_BEFORE_PERIOD = /(?:^|[^A-Za-z])(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|No|Fig|Inc|Ltd|Co|Gen|Rev|Hon|Capt|Lt|Sgt)\.$/i

/**
 * 英文句号 `.` 是否为句末：排除小数、域名/邮箱/文件名、英文缩写、省略号这几种「点不是句末」的边界。
 * 判定：点被字母/数字夹住（3.14 / example.com / file.txt）→ 不是句末；
 * 点紧挨另一个点（... 省略号）→ 不在中间切；常见缩写（Mr./etc.）→ 不是句末；
 * 其余（点后是结尾、空白或中文/标点）才算句子边界。
 */
function isEnglishSentencePeriod(text: string, i: number): boolean {
  const prev = i > 0 ? text[i - 1] : ''
  const next = i + 1 < text.length ? text[i + 1] : ''
  if (prev === '.' || next === '.') return false // 省略号 ... 不在中间切
  if (/[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next)) return false // 小数 / 域名 / 文件名
  // 【2026-11-27 真机铁证】流式分批时 LLM 先吐「平均80.」，下一批才来「27」——
  // 此时 prev=数字、next=''（末尾），若当句末切就会把 80.27 拆成「平均80.」+「27」，
  // TTS 念成「平均八十」「二十七」，小数点丢失。前是数字且末尾时一律不切，继续攒。
  if (next === '' && /[0-9]/.test(prev)) return false
  if (EN_ABBREV_BEFORE_PERIOD.test(text.slice(0, i + 1))) return false // Mr. Smith / etc. And
  return next === '' || !/[A-Za-z0-9]/.test(next)
}

/**
 * 返回一句的切分位置（含标点），用于边生成边合成。切点【永远是完整标点】，绝不拦腰截断字数。
 * 遇到任意标点（句末标点 / 逗号 / 顿号 / 合法英文句号）立即切——句子更短、首字更快、并行度更高。
 * 英文句号按 isEnglishSentencePeriod 排除小数/域名/缩写/省略号；没有标点时不硬切，继续攒到标点收尾。
 */
export function sentenceCut(text: string): number {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '.') {
      if (isEnglishSentencePeriod(text, i)) return i + 1
      continue
    }
    // 【2026-11-26 播报首字提速】冒号（中/英）也作切分点：上游 TTS 整段返回 WAV，
    // 合成耗时随字数线性增长（15字≈21s、6字≈8s），且下发链严格保序——首句越长，
    // 后面所有短句都要等它。此前「各年级班级数量为：一年级4个，」15字因冒号不切而
    // 成为首句，把首字拖到 21s。冒号切开后首句「各年级班级数量为：」9字，首字提前。
    if (/[。！？；!?;，、,：:\n]/.test(ch)) return i + 1
  }
  return -1
}
