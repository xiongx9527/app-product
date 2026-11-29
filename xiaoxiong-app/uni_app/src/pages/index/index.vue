<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { readScreenInfo, type ScreenInfo } from '@/core/adaptation/screen'
import { FLOAT_POSITION_PRESETS } from '@/core/adaptation/floatLayer'
import { appConfig, persistConfig } from '@/core/config'
import { DEFAULT_SUBTITLE_FONT_SIZE, DEFAULT_SUBTITLE_COLOR } from '@/core/config/constants'
import FloatLayer from '@/components/FloatLayer.vue'
import DetailRenderer from '@/components/DetailRenderer.vue'
import ReportPanel from '@/features/report/ReportPanel.vue'
import ReportBlocks from '@/features/report/ReportBlocks.vue'
import { useAssistant } from '@/features/assistant/useAssistant'
import { captureRecommendation } from '@/features/recommend/recommendStore'
import { toDisplayText } from '@/core/text/displayText'
import { toReplyHtml } from '@/core/text/replyHtml'
import {
  elapsedLabel,
  isSeekable,
  progressPercent,
  seekSeconds,
  totalLabel,
} from '@/core/audio/musicProgress'
import { t } from '@/core/i18n'
import { useThemeStyle } from '@/core/composables/useTheme'

// 根元素响应式绑定主题变量：设置页改主题并落盘后，返回本页会自动同步换色
const { themeStyle, dataTheme } = useThemeStyle()

const {
  state,
  transcript,
  reply,
  thinking,
  thinkingDone,
  replyDone,
  phase,
  phaseLabel,
  isSpeaking,
  halfDuplex,
  queuePending,
  queueFullMsg,
  liveText,
  speechPending,
  errorMessage,
  gatewayPreparing,
  gatewayFailed,
  wakeReady,
  wake,
  enable,
  interrupt,
  interruptSpeech,
  musicPlaying,
  musicPaused,
  musicEnded,
  musicLoopActive,
  musicLoopRemaining,
  musicVolume,
  setMusicVolume,
  reportVolume,
  musicError,
  musicErrorDetail,
  musicVisible,
  musicPreparing,
  musicTitle,
  musicCover,
  musicCurrent,
  musicDuration,
  musicLive,
  subtitle,
  subtitleVisible,
  copySubtitle,
  copied,
  toggleSubtitle,
  closeSubtitle,
  activeSubtitleIndex,
  currentSubtitleText,
  activeSubtitleSplit,
  stopMusic,
  pauseMusic,
  resumeMusic,
  replayMusic,
  cycleLoop,
  nextMusic,
  seekMusic,
  detailCard,
  selectDetail,
  closeDetailCard,
  reportCard,
  closeReportCard,
} = useAssistant()

/**
 * 助手推荐的好价商品（media.detail.kind=deals）自动收进本地列表，
 * 让「好价设置」里的列表入口能回看历史推荐。只在列表形态（未选中单条）时收，避免重复写。
 */
watch(detailCard, (d) => {
  if (d) captureRecommendation(d)
})

/** 悬浮小圆是否显示：开关打开 + 有内容在播放即可；无封面时显示占位唱片，所有播放内容同等对待 */
const floatDiscVisible = computed(
  () => appConfig.playback.floatPlayer === true && musicVisible.value,
)

/**
 * 切换播放模式（悬浮小圆 ↔ 普通播放条）：与语音「切换播放模式」共用同一份状态
 * appConfig.playback.floatPlayer，并落盘。这样手动切与语音切指向同一个真相源，
 * 不会像「临时收起标记」那样让语音再也切不回来。
 */
function onTogglePlayMode(): void {
  const next = !appConfig.playback.floatPlayer
  appConfig.playback.floatPlayer = next
  persistConfig()
  if (next) {
    // 开悬浮小圆：恢复字幕（悬浮态用大字显示当前歌词），与「关闭字幕」指令互不冲突——
    // 仅在有歌词数据时点亮，不会凭空造出字幕。
    if (subtitle.value) subtitleVisible.value = true
  } else {
    // 切到普通播放条：字幕面板该跟着出现——「自动显示字幕」开着且已有字幕数据（含「暂无字幕」
    // 的空列表）时点亮，否则用户从悬浮态切回来会看不到任何字幕框。之前这里调 closeSubtitle()
    // 把 visible 置 false，正是「手动切到普通模式后字幕框不出现」的原因。
    if (subtitle.value && (appConfig.playback.autoSubtitle ?? true)) subtitleVisible.value = true
  }
}

/** 切换按钮上的图标：指向「将要切到的模式」——悬浮态显示「切到播放条」，播放条态显示「切到悬浮小圆」 */
const floatPlayerIcon = computed(() =>
  appConfig.playback.floatPlayer ? '/static/icons/mode-bar.svg' : '/static/icons/mode-disc.svg',
)

/** 位置从设置读取（通用 FloatPosition 参数），非法值回退顶部居中 */
const floatDiscPosition = computed(
  () =>
    FLOAT_POSITION_PRESETS[appConfig.playback.floatPosition ?? 'top-center'] ??
    FLOAT_POSITION_PRESETS['top-center'],
)

/** 估算歌词占宽当量（中文/全角按 1 字，英数按 0.55 字） */
function lyricCharWidth(s: string): number {
  let n = 0
  for (const ch of s) n += /[\x00-\xff]/.test(ch) ? 0.55 : 1
  return n
}

/** 当前字幕字号/颜色：来自设置页预设，缺省 18px / 白色；作用于悬浮当前句与字幕面板高亮行 */
const subtitleActiveFontSize = computed(() => appConfig.playback.subtitleFontSize ?? DEFAULT_SUBTITLE_FONT_SIZE)
const subtitleActiveColor = computed(() => appConfig.playback.subtitleColor ?? DEFAULT_SUBTITLE_COLOR)

/** 悬浮歌词字号：以用户设置字号为上限，按容器宽度(200px)估算，超长句微缩（最低 12）。
 *  容器支持自动换行，故这里只做「尽量一行放下」的优化，放不下就折行，不再强制 nowrap 溢出。 */
const lyricFontSize = computed(() => {
  const base = subtitleActiveFontSize.value
  const w = Math.max(1, lyricCharWidth(currentSubtitleText.value))
  return Math.round(Math.max(12, Math.min(base, 190 / w)))
})

// 右上角状态栏已移除：连接/能力健康/权限状态不再常驻展示（见用户要求）。
// 网关连接状态仍由 useAssistant 内部消费（断线提示、健康播报等），仅不再渲染到页面右上角。

const screen = ref<ScreenInfo>(readScreenInfo())

// 内边距全部由 :style 内联注入，不依赖 scoped CSS 规则：
// uni-app 视图层在子页（如好价商品推荐用的 RecommendList）↔ 主页往返时，
// 偶尔会丢失主页 scoped 的 .page 规则，导致 paddingTop 归零、齿轮顶到状态栏（回归 bug）。
// 内联样式不受该问题影响，故 padding 全走这里。
// 竖屏顶部让出状态栏（statusBarHeight）+ 6px；横屏状态栏转到侧边、顶部无障碍，取适中 12px：
// 4px 太贴顶（显得「太高」）、statusBarHeight+6 又下移过多（显得「太低」），12px 为折中。
const isLandscape = computed(() => screen.value.width > screen.value.height)
const pageStyle = computed(() => {
  const top = isLandscape.value ? 24 : screen.value.statusBarHeight + 2
  return {
    paddingTop: `${top}px`,
    paddingLeft: '20px',
    paddingRight: '20px',
    paddingBottom: 'calc(24px + env(safe-area-inset-bottom))',
  }
})

const isActive = computed(() => state.value === 'listening' || state.value === 'confirming')
// 模型回复可能是 Markdown 或 HTML，统一转成 rich-text 能渲染的安全 HTML
// 工具返回的图表是相对图片 URL（如 /api/chart/image/xxx），以服务地址为 base 拼成可加载的绝对地址
const replyHtml = computed(() => toReplyHtml(reply.value, appConfig.voice.builtin.url))
// 思考过程会很长，界面只留最近一段，避免卡片被撑爆
const thinkingTail = computed(() => {
  const text = toDisplayText(thinking.value)
  return text.length > 240 ? `…${text.slice(-240)}` : text
})

// 拖动进度条时先用手指位置显示，松手才真正 seek，避免 timeupdate 把滑块拽回去
const seekPreview = ref<number | null>(null)
const musicProgress = computed(() => ({
  currentTime: musicCurrent.value,
  duration: musicDuration.value,
  live: musicLive.value,
}))
const musicSeekable = computed(() => isSeekable(musicProgress.value))
const musicPercent = computed(() => progressPercent(musicProgress.value, seekPreview.value))

/** 悬浮小圆外层环形进度：conic-gradient 按播放百分比画一圈（直播/未知时长固定 0）；
 * 民国铜色环，与老式播放器主题一致（原为科技蓝） */
const discProgressStyle = computed(() => {
  const pct = Math.min(100, Math.max(0, musicPercent.value))
  return {
    background: `conic-gradient(#c9a063 0%, #e7c987 ${pct}%, rgba(180,140,80,0.18) ${pct}%, rgba(180,140,80,0.18) 100%)`,
  }
})
const musicElapsed = computed(() => elapsedLabel(musicProgress.value, seekPreview.value))
const musicTotal = computed(() => totalLabel(musicProgress.value))

// 循环按钮角标：总播放遍数（含当前这一遍）= 剩余重播次数 + 1，随重播递减；
// 无限循环显示 ∞；未循环（loopRemaining 为 0）不显示。
const loopBadge = computed(() => {
  const r = musicLoopRemaining.value
  if (!Number.isFinite(r)) return '∞'
  return r > 0 ? String(r + 1) : ''
})

// 音乐音量：滑块控制 0–1；0 视为静音，图标切换为静音态。
const musicMuted = computed(() => musicVolume.value < 0.005)
// 喇叭放在播放进度之后，点它展开/收起竖向音量滑块（上下拖拉调音量），
// 避免再出现一条全宽滑杆。
const volExpanded = ref(false)

/** 收起音量面板：点页面其它地方、助手开始新一轮、切到悬浮播放器时都会调用。 */
function closeVolPanel(): void {
  volExpanded.value = false
}

/** 页面根点击：任何没被 .stop 拦住的点击都视为「其它焦点」，收起音量面板。 */
function onPageTap(): void {
  closeVolPanel()
}

// 助手开始一轮（唤醒/思考/播报）就收起：面板属于播放器局部控件，不该盖在对话内容上。
watch(phase, (p) => {
  if (p !== 'idle') closeVolPanel()
})
// 切到悬浮小圆后播放条整体隐藏，面板状态不能留到切回来时又自己弹开。
watch(floatDiscVisible, (v) => {
  if (v) closeVolPanel()
})
// 停止播放后整个播放条消失：面板状态同样复位，下次起播是收起态。
watch(musicVisible, (v) => {
  if (!v) closeVolPanel()
})

// 竖向音量轨道：按手指/鼠标在轨道内的纵向位置换算音量（轨道底部=0，顶部=1）。
// 原生 slider 仅横向、CSS 旋转后拖不动，这里用自定义轨道替代。
// 同时支持触摸与鼠标（桌面 :5173 用鼠标，没有触摸事件），用模板 ref 同步取轨道位置（H5 可靠），
// 拿不到时退回 uni.createSelectorQuery 缓存，供原生 App 兜底。
const volTrackRef = ref<unknown>(null)
let volTrackRect: { top: number; height: number } | null = null
let volDragging = false

function volRectFromRef(): { top: number; height: number } | null {
  const raw = (volTrackRef.value as { $el?: unknown } | null) ?? null
  const node = (raw && (raw as { $el?: unknown }).$el) ?? raw
  const el = node as { getBoundingClientRect?: () => { top: number; height: number } } | null
  const rect = el?.getBoundingClientRect?.()
  if (rect && Number.isFinite(rect.height) && rect.height > 0) return { top: rect.top, height: rect.height }
  return null
}

// 从触摸或鼠标事件里取视口 Y 坐标（clientY 两者通用；触摸走 touches[0].clientY）
function clientYOf(event: unknown): number {
  const e = event as { clientY?: number; touches?: Array<{ clientY?: number }> }
  if (typeof e.clientY === 'number') return e.clientY
  const t = e.touches?.[0]
  if (t && typeof t.clientY === 'number') return t.clientY
  return NaN
}

function applyVolFromY(event: unknown): void {
  const y = clientYOf(event)
  if (!Number.isFinite(y)) return
  const rect = volRectFromRef() ?? volTrackRect
  if (!rect) {
    // 退回异步查询并缓存，待后续 move 复用（本次先不跳变）
    uni.createSelectorQuery()
      .select('.vol-track')
      .boundingClientRect((r: unknown) => {
        const rr = r as { top: number; height: number } | null
        if (rr && rr.height) volTrackRect = { top: rr.top, height: rr.height }
      })
      .exec()
    return
  }
  volTrackRect = rect
  const frac = 1 - (y - rect.top) / rect.height
  setMusicVolume(Math.min(1, Math.max(0, frac)))
}

// 按下：开始拖动并立即按落点设一次音量；桌面端鼠标拖动监听 window，保证移出轨道仍跟手
function onVolStart(event: unknown): void {
  volDragging = true
  applyVolFromY(event)
  if (typeof window !== 'undefined') {
    window.addEventListener('mousemove', onVolMove)
    window.addEventListener('mouseup', onVolEnd)
  }
}

// 移动：仅在拖动中更新（触摸由元素上的 @touchmove 触发；鼠标由 window mousemove 触发）
function onVolMove(event: unknown): void {
  if (!volDragging) return
  applyVolFromY(event)
}

function onVolEnd(): void {
  volDragging = false
  if (typeof window !== 'undefined') {
    window.removeEventListener('mousemove', onVolMove)
    window.removeEventListener('mouseup', onVolEnd)
  }
  // 拖完上报最终音量，让网关音量状态与本地同步（供语音「调大/调小」相对增减准确）。
  // 只在上报用户拖动结果，不监听 musicVolume 变化，避免网关下发 media.volume 又被回执成环。
  reportVolume(musicVolume.value)
}

// 点喇叭图标：展开/收起音量滑块；图标本身按 musicMuted 显示静音态。
function onToggleVolExpand(): void {
  volExpanded.value = !volExpanded.value
  // 展开后预热轨道位置缓存：原生 App 没有 DOM 节点可同步读取，靠 selectorQuery 兜底，
  // 这样第一下拖动就有位置可算，不至于「点了没反应」。
  if (volExpanded.value) {
    nextTick(() => {
      uni.createSelectorQuery()
        .select('.vol-track')
        .boundingClientRect((r: unknown) => {
          const rr = r as { top: number; height: number } | null
          if (rr && rr.height) volTrackRect = { top: rr.top, height: rr.height }
        })
        .exec()
    })
  }
}

function readSliderValue(event: unknown): number {
  const detail = (event as { detail?: { value?: unknown } } | null)?.detail
  const value = Number(detail?.value)
  return Number.isFinite(value) ? value : 0
}

function onSeekPreview(event: unknown): void {
  if (!musicSeekable.value) return
  seekPreview.value = seekSeconds(readSliderValue(event), musicDuration.value)
}

function onSeekCommit(event: unknown): void {
  if (!musicSeekable.value) return
  seekMusic(seekSeconds(readSliderValue(event), musicDuration.value))
  seekPreview.value = null
}

function onStopMusic(): void {
  seekPreview.value = null
  stopMusic()
  // 停止播放：悬浮小圆与字幕一并收起。本地点停止不会走网关 media.stop 事件，
  // 但字幕数据仍在、subtitleVisible 仍为开，若悬浮态因此收起，下方「与悬浮互斥」的
  // 字幕面板会反向露出来，表现为「关掉音乐却冒出歌词框」。这里主动收起，和停止动作一致。
  closeSubtitle()
}

function onTogglePause(): void {
  seekPreview.value = null
  // 已自然播完：按钮即「继续播放」，点一下从头重播一遍
  if (musicEnded.value) {
    replayMusic()
    return
  }
  if (musicPaused.value) resumeMusic()
  else pauseMusic()
}

function onToggleLoop(): void {
  seekPreview.value = null
  cycleLoop()
}

function onNextMusic(): void {
  seekPreview.value = null
  nextMusic()
}

// 网关加载状态提示：启动中显示"网关启动中…"，加载完成短暂显示"已就绪"，
// 避免用户在这段时间喊唤醒词没反应、以为坏了（提示走固定区域行内文字，不弹浮层）。
const justReady = ref(false)
let justReadyTimer: ReturnType<typeof setTimeout> | null = null
watch(gatewayPreparing, (preparing, wasPreparing) => {
  if (justReadyTimer) { clearTimeout(justReadyTimer); justReadyTimer = null }
  justReady.value = false
  // true→false 且不是初始（wasPreparing 为真）、且不是启动失败，才算"加载完成"
  // 失败时由 errorMessage 显示"网关启动失败，点一下中间重试"，不能显示"已就绪"
  if (wasPreparing && !preparing && !gatewayFailed.value) {
    justReady.value = true
    justReadyTimer = setTimeout(() => { justReady.value = false; justReadyTimer = null }, 2500)
  }
})

const hint = computed(() => {
  // 网关加载状态最优先：让用户知道"正在启动/已就绪"，别对着没就绪的网关白喊
  if (gatewayPreparing.value) return t('gateway.preparing')
  // 首次安装冷启动：网关先就绪、KWS 模型还在加载（约 1-3s）。此时即便显示"已就绪"
  // 喊词也没用（KWS 还没 ready），要明确告诉用户"唤醒加载中"，别让他对着没准备好的模型白喊。
  if (justReady.value && wakeReady.value === 'loading') return t('hint.wakeLoading')
  if (justReady.value) return t('gateway.ready')
  // 静默提示与退出优先，其余按对话阶段说明「现在在干嘛」，免得用户以为卡住
  if (state.value === 'confirming') return t('hint.confirming')
  if (state.value === 'closing') return t('hint.closing')
  switch (phase.value) {
    case 'listening':
      // 【2026-11-28】待唤醒态的 phase 被 doneToListeningTimer 回落到 listening（媒体播放/确认句
      // 播完后），state 仍是 standby——此时必须显示"待唤醒"而非"正在听"（用户明确：播报完开始
      // 播放后状态应是待唤醒）。**前提是插话开关关闭**：插话开时保留边播边听，显示"正在听"。
      if (
        appConfig.general.bargeIn !== true &&
        (state.value === 'standby' || state.value === 'idle')
      ) return t('hint.standby')
      return t('hint.listening')
    case 'thinking':
      return t('hint.thinking')
    case 'replying':
      return t('hint.replying')
    case 'speaking':
      return halfDuplex.value ? t('hint.speakingHalf') : t('hint.speakingFull')
    case 'done':
      // 【2026-11-28】phase 可能因兜底定时器/媒体起播残留为 done，但助手其实还在出声
      // （下句 TTS 尚未切 speaking）或会话已回待唤醒。此时不能再显示"本轮完成"，
      // 按真实出声/会话态给文案，避免"还在播报却说本轮完成"。
      if (isSpeaking.value) return halfDuplex.value ? t('hint.speakingHalf') : t('hint.speakingFull')
      if (
        appConfig.general.bargeIn !== true &&
        (state.value === 'standby' || state.value === 'idle')
      ) return t('hint.standby')
      return t('hint.done')
    default:
      if (state.value === 'idle') return t('hint.idle')
      // 待唤醒态按 KWS 就绪情况给不同提示：加载中别让用户白喊，失败则引导点圆球
      if (wakeReady.value === 'loading') return t('hint.wakeLoading')
      if (wakeReady.value === 'failed') return t('hint.wakeFailed')
      return t('hint.standby')
  }
})

function onResize(): void {
  screen.value = readScreenInfo()
}

function openSettings(): void {
  uni.navigateTo({ url: '/pages/settings/settings' })
}

onMounted(() => {
  uni.onWindowResize(onResize)
  // 自动开启语音助手：开屏即连接网关进入待唤醒（设置项 general.autoConnect，默认开），
  // 免去手动点开关；关闭则需用户手动开启。
  if (appConfig.general.autoConnect) enable()
})

onUnmounted(() => {
  uni.offWindowResize(onResize)
  if (justReadyTimer) { clearTimeout(justReadyTimer); justReadyTimer = null }
  // 清掉音量拖动可能遗留的 window 监听，避免泄漏
  volDragging = false
  if (typeof window !== 'undefined') {
    window.removeEventListener('mousemove', onVolMove)
    window.removeEventListener('mouseup', onVolEnd)
  }
})

// 语音球防重复快速点击：双击/误触连击会让 enable(重复建连)、wake(重复唤醒)、
// interrupt(重复打断) 被触发多次。这里做节流——两次有效点击至少间隔 ORB_TAP_GUARD_MS，
// 间隔内的点击直接丢弃。用时间戳而非定时器加锁：不阻塞正常节奏，也不会把后续点击永久吞掉。
// elapsed < 0（系统时间被回拨）时不拦截，避免误锁死点击。
const ORB_TAP_GUARD_MS = 400
let lastOrbTapAt = 0

function onOrbTap(): void {
  const now = Date.now()
  const elapsed = now - lastOrbTapAt
  if (elapsed >= 0 && elapsed < ORB_TAP_GUARD_MS) return
  lastOrbTapAt = now
  // 点球即把注意力切回助手：音量面板这类局部控件先收起（避免盖在对话上）。
  closeVolPanel()
  // 正在 TTS 播报时点球 == 说「小熊小熊」：只打断当前这句文字播报，媒体播放器照常继续放。
  // 必须放在 state 分支最前面——播报（尤其百科/天气/新闻确认句等空闲直连口播）时 state 可能
  // 已是 standby，若落到 wake() 分支就只是重新唤醒、停不掉正在播的文字，正是用户反馈的现象。
  if (isSpeaking.value) {
    interruptSpeech()
    return
  }
  // 未开启时点圆球先开启；已在待唤醒时点圆球手动开始一轮（等同说「小熊小熊」）；
  // 对话进行中点圆球即打断（替代原底部「打断」按钮）
  if (state.value === 'idle') enable()
  else if (state.value === 'standby') wake()
  else if (isActive.value) interrupt()
}
</script>

<template>
  <view class="page" :class="[`bp-${screen.breakpoint}`, { landscape: isLandscape }]" :style="[pageStyle, themeStyle]" :data-theme="dataTheme" @tap="onPageTap">
    <view class="header">
      <view class="header-actions">
        <view class="gear" @tap="openSettings">⚙</view>
      </view>
    </view>

    <view class="stage" :style="isLandscape ? { marginTop: '-16px', paddingTop: '0px' } : {}">
      <view
        class="orb"
        :class="{ active: isActive, speaking: isSpeaking }"
        @tap="onOrbTap"
      >
        <view class="orb-core">
          <text class="orb-icon">{{ isSpeaking ? '◍' : '◉' }}</text>
        </view>
      </view>
      <text class="hint">{{ hint }}</text>
      <!-- 网关启动中 / 刚就绪的"已就绪"提示期内都不显示"待唤醒"胶囊，避免误导用户以为能喊唤醒词了：
           - state !== 'idle'：只有 ENABLE 成功后才脱离 idle（冷启动首帧还停在 idle）。
           - !gatewayPreparing / !gatewayFailed：启动中、启动失败都不显示。
           - !justReady：刚就绪那 2.5s 正显示"网关已就绪"提示，此时也不挂胶囊，等提示结束再显示。 -->
      <!-- 插话关 + 待唤醒态不显示 phase 胶囊：phase 被回落成 listening 时会显示"正在听"，与上面的
           "待唤醒" hint 矛盾；待唤醒只需 hint 一处文案即可（用户明确：播完开始播放后应是待唤醒，
           前提是插话开关关闭）。插话开时保持 phase 胶囊（边播边听状态）。 -->
      <text v-if="state !== 'idle' && !(state === 'standby' && appConfig.general.bargeIn !== true) && !gatewayPreparing && !gatewayFailed && !justReady" class="phase" :class="phase">{{ phaseLabel }}</text>
      <text v-if="liveText" class="live-text">{{ liveText }}</text>
      <!-- VAD 已开口、ASR 首字未出：显示占位，用户开口瞬间就有反馈，不盯空屏等 0.8s+识别 -->
      <text v-else-if="speechPending" class="live-text live-pending">{{ t('hint.recognizing') }}</text>
      <!-- 网关启动是正常过程，不显示「网关启动中」：启动阶段静默等待，确认连不上才播报 -->
      <text v-if="errorMessage" class="error">{{ errorMessage }}</text>
    </view>

    <view class="info-col">
    <view class="cards">
      <view class="card">
        <view class="card-head">
          <text class="card-label">{{ t('card.you') }}</text>
          <!-- 队列满提示与排队数量共用右上角同一徽标位置/款式：满时优先显示拒收话术 -->
          <text v-if="queueFullMsg" class="queue-badge">{{ queueFullMsg }}</text>
          <text v-else-if="queuePending > 0" class="queue-badge">{{ t('queue.badge', { count: queuePending }) }}</text>
        </view>
        <text class="card-text">{{ transcript || t('card.placeholder') }}</text>
      </view>
      <view v-if="thinking && !thinkingDone && !reply" class="card thinking">
        <view class="card-head">
          <text class="card-label">{{ t('card.thinking') }}</text>
          <text class="card-badge" :class="{ done: thinkingDone }">
            {{ thinkingDone ? t('card.done') : t('card.thinkingBadge') }}
          </text>
        </view>
        <text class="card-text thinking-text">{{ thinkingTail }}</text>
      </view>
      <view v-if="reply" class="card reply">
        <view class="card-head">
          <text class="card-label">{{ t('card.assistant') }}</text>
          <text class="card-badge" :class="{ done: replyDone }">
            {{ replyDone ? t('card.done') : t('card.generating') }}
          </text>
        </view>
        <rich-text class="card-text reply-rich" :nodes="replyHtml" />
      </view>
      <!-- 报表展示区：助手框正下方，与商品详情详情卡片（页面底部）完全独立。
           网关 media.report → reportCard；只展示不朗读、新一轮说话清空。 -->
      <ReportPanel
        v-if="reportCard"
        :title="reportCard.title"
        :has-chart="reportCard.blocks.some((b) => b.type === 'chart')"
        @close="closeReportCard"
      >
        <ReportBlocks :blocks="reportCard.blocks" />
      </ReportPanel>
    </view>

    <!-- 音量面板展开时的全屏透明遮罩：App 端事件冒泡不可靠，点面板以外任何地方都由遮罩收起。
         喇叭分组 z-index 高于遮罩，保证面板内拖动、再点喇叭仍可用。 -->
    <view v-if="volExpanded" class="vol-backdrop" @tap="closeVolPanel"></view>

    <!-- 播放条与悬浮小圆互斥：悬浮显示时隐藏播放条，避免两个播放器同时出现 -->
    <view v-if="musicVisible && !floatDiscVisible" class="music-bar">
      <view class="music-row">
        <!-- 民国留声机：大铜喇叭 + 唱片 + 唱针，作为大播放器左侧视觉主体；
             播放时喇叭暖光呼吸、唱片旋转、唱针‘放下’压片；暂停时喇叭收暗、停转、唱针‘拿起’ -->
        <view
          class="music-phono"
          :class="{ 'music-phono--playing': !musicPaused && !musicEnded && !musicPreparing, 'music-phono--paused': musicPaused || musicEnded || musicPreparing }"
        >
          <view class="phono__horn" />
          <view class="phono__tube" />
          <image v-if="musicCover" class="phono__record" :src="musicCover" mode="aspectFill" />
          <view v-else class="phono__record phono__record--placeholder" />
          <view class="phono__tonearm-base" />
          <view class="phono__tonearm" />
        </view>
        <view class="music-info">
          <text class="music-label" :class="{ paused: musicPaused, ended: musicEnded }">{{ musicPreparing ? t('music.preparing') : musicEnded ? t('music.ended') : musicPaused ? t('music.pausedLabel') : t('music.nowPlaying') }}</text>
          <text class="music-title">{{ musicTitle }}</text>
        </view>
        <view class="music-actions">
          <view class="music-ctrl" :class="{ primary: !musicPaused && !musicEnded }" :aria-label="t('music.next')" @tap="onNextMusic">
            <image class="music-icon" src="/static/icons/next.svg" mode="aspectFit" />
          </view>
          <view class="music-ctrl loop-ctrl" :class="{ primary: musicLoopActive }" :aria-label="musicLoopActive ? t('music.loopOff') + (loopBadge ? (' ' + loopBadge) : '') : t('music.loopOn')" @tap="onToggleLoop">
            <image class="music-icon" src="/static/icons/loop.svg" mode="aspectFit" />
            <text v-if="loopBadge" class="loop-badge">{{ loopBadge }}</text>
          </view>
          <view class="music-ctrl" :aria-label="t('music.stop')" @tap="onStopMusic">
            <image class="music-icon" src="/static/icons/stop.svg" mode="aspectFit" />
          </view>
          <view class="music-ctrl" :aria-label="t('music.playModeToggle')" @tap="onTogglePlayMode">
            <image class="music-icon" :src="floatPlayerIcon" mode="aspectFit" />
          </view>
          <view
            v-if="subtitle"
            class="music-ctrl"
            :class="{ active: subtitleVisible }"
            :aria-label="t('music.subtitleToggle')"
            @tap="toggleSubtitle"
          >
            <image class="music-icon" src="/static/icons/subtitle.svg" mode="aspectFit" />
          </view>
          <!-- 喇叭在顶行控制区：点它展开/收起音量面板。面板向上弹出（盖住上方内容而不是压住进度条），
               并在点页面其它地方 / 助手开始一轮时自动收起，避免「打开后就关不掉」。
               @tap.stop 防止开关自己的点击冒泡到页面根、刚展开又被收起。 -->
          <view class="vol-group">
            <view
              class="music-ctrl vol-ctrl"
              :class="{ muted: musicMuted, active: volExpanded }"
              :aria-label="musicMuted ? t('music.unmute') : t('music.mute')"
              @tap.stop="onToggleVolExpand"
            >
              <image class="music-icon" :src="musicMuted ? '/static/icons/volume-mute.svg' : '/static/icons/volume.svg'" mode="aspectFit" />
            </view>
            <view v-if="volExpanded" class="vol-slider-wrap" @tap.stop>
              <text class="vol-pct">{{ Math.round(musicVolume * 100) }}%</text>
              <view
                ref="volTrackRef"
                class="vol-track"
                @touchstart.stop="onVolStart"
                @touchmove.stop="onVolMove"
                @touchend.stop="onVolEnd"
                @mousedown.stop="onVolStart"
              >
                <view class="vol-rail">
                  <view class="vol-fill" :style="{ height: (musicVolume * 100) + '%' }" />
                  <view class="vol-handle" :style="{ bottom: (musicVolume * 100) + '%' }" />
                </view>
              </view>
            </view>
          </view>
        </view>
      </view>
      <text v-if="musicError" class="music-error">{{ t('music.error') }}{{ musicErrorDetail }}</text>
      <!-- 播放进度行：暂停/继续按钮提到进度条之前（同一行），其余空间给进度条/直播标识 -->
      <view class="music-progress">
        <view class="music-ctrl" :aria-label="musicEnded ? t('music.resume') : musicPaused ? t('music.resume') : t('music.pause')" @tap="onTogglePause">
          <image class="music-icon" :src="musicEnded || musicPaused ? '/static/icons/play.svg' : '/static/icons/pause.svg'" mode="aspectFit" />
        </view>
        <text class="music-time">{{ musicElapsed }}</text>
        <slider
          v-if="musicSeekable"
          class="music-slider"
          :value="musicPercent"
          :max="100"
          activeColor="#c9a063"
          backgroundColor="rgba(255, 255, 255, 0.14)"
          block-size="10"
          @changing="onSeekPreview"
          @change="onSeekCommit"
        />
        <view v-else class="music-live">
          <view class="music-live-dot" />
          <text class="music-live-text">{{ t('music.live') }}</text>
        </view>
        <text v-if="musicSeekable" class="music-time">{{ musicTotal }}</text>
      </view>
    </view>

    <!-- 字幕面板与悬浮小圆互斥：悬浮小圆已用单行大字显示当前这句歌词，不再叠一份完整字幕列表。
         同时绑定本地播放状态 musicVisible：本地已停止/收起播放时一律不显示，
         避免「停了歌却从悬浮态反向露出歌词框」——网关仍在推歌词也不能让它亮起来。 -->
    <view v-if="subtitle && subtitleVisible && !floatDiscVisible && musicVisible" class="subtitle">
      <view class="subtitle-head">
        <text class="subtitle-title">{{ t('music.subtitle') }} · {{ subtitle.title }}</text>
        <view class="subtitle-actions">
          <!-- 复制 / 关闭都用图标；复制成功短暂切成对勾（行内反馈，不弹 toast/浮层） -->
          <view v-if="subtitle.lines.length" class="subtitle-icon-btn" :aria-label="copied ? t('music.copied') : t('music.copySubtitle')" @tap="copySubtitle">
            <image class="subtitle-icon" :src="copied ? '/static/icons/check.svg' : '/static/icons/copy.svg'" mode="aspectFit" />
          </view>
          <view class="subtitle-icon-btn" :aria-label="t('music.close')" @tap="closeSubtitle">
            <image class="subtitle-icon" src="/static/icons/close.svg" mode="aspectFit" />
          </view>
        </view>
      </view>
      <text v-if="subtitle.artist" class="subtitle-artist">{{ subtitle.artist }}</text>
      <!-- 滚到当前行「前 2 行」而非当前行：scroll-into-view 会把目标贴在可视区顶部，
           直接滚当前行 Big 字高亮行会被上沿裁住；往前留两行让高亮行落在中部、上下都有上下文。 -->
      <scroll-view v-if="subtitle.lines.length" scroll-y class="subtitle-body" :scroll-into-view="activeSubtitleIndex >= 2 ? 'sub-' + (activeSubtitleIndex - 2) : 'sub-0'" scroll-with-animation>
        <view
          v-for="(line, i) in subtitle.lines"
          :key="i"
          :id="'sub-' + i"
          class="subtitle-line"
          :class="{ 'subtitle-line--active': i === activeSubtitleIndex }"
          :style="i === activeSubtitleIndex ? { fontSize: subtitleActiveFontSize + 'px', color: subtitleActiveColor } : {}"
        ><block v-if="i === activeSubtitleIndex">{{ activeSubtitleSplit.sung }}<text class="subtitle-line--rest">{{ activeSubtitleSplit.rest }}</text></block><block v-else>{{ line.text }}</block></view>
      </scroll-view>
      <text v-else class="subtitle-empty">{{ t('music.noSubtitle') }}</text>
    </view>

    <!-- 结构化详情卡片：独立内嵌面板（与播放条 / 字幕面板同级，不进助手回复框、不悬浮）。
         纯展示状态，不随新一轮对话 / 切语音来源重置，避免被后续回复顶掉。 -->
    <DetailRenderer
      v-if="detailCard"
      :detail="detailCard"
      @select="selectDetail"
      @close="closeDetailCard"
    />

    <!-- 悬浮小圆：通用悬浮层的一个业务（音乐播放器），内容与容器解耦。
         z-index / 角落由 FloatLayer 统一管；圆形封面播放时旋转、暂停停，下方大字是当前正在唱的那句。 -->
    <!-- 位置由 playback.floatPosition 配置作为统一参数传入，通用层只认参数；点击小圆切暂停/继续 -->
    <FloatLayer
      id="music-disc"
      :visible="floatDiscVisible"
      :position="floatDiscPosition"
      :top-inset="isLandscape ? 8 : screen.statusBarHeight"
    >
      <!-- 固定宽度内容层：歌词再长也不撑宽容器，FloatLayer 的 translateX(-50%) 基准恒定，
           位置不会左右移动；小圆与歌词都在此层内居中，整体严格顶部居中 -->
      <view class="float-disc-body">
        <!-- 切换播放模式（悬浮小圆 ↔ 普通播放条）：与语音「切换播放模式」共用 floatPlayer 状态并落盘；
             @tap.stop 避免误触小圆本身的暂停/继续；不是单纯关闭，故与语音切换互相可逆 -->
        <view class="disc-mode-toggle" :aria-label="t('music.playModeToggle')" @tap.stop="onTogglePlayMode">
          <image class="disc-mode-icon" :src="floatPlayerIcon" mode="aspectFit" />
        </view>
        <!-- 停止播放：彻底停止（非暂停），与悬浮小圆本身的暂停/继续区分开 -->
        <view class="disc-stop" :aria-label="t('music.stop')" @tap.stop="onStopMusic">
          <image class="disc-stop-icon" src="/static/icons/stop.svg" mode="aspectFit" />
        </view>
        <view class="disc" :class="{ 'disc--paused': musicPaused || musicEnded, 'disc--playing': !musicPaused && !musicEnded }" @tap="onTogglePause">
          <view class="disc__glow" />
          <view class="disc__progress" :style="discProgressStyle" />
          <!-- 民国留声机唱针：播放时压在唱片上、暂停时抬起，是播放/暂停最直观的区分 -->
          <view class="disc__tonearm-base" />
          <view class="disc__tonearm" />
          <image v-if="musicCover" class="disc__cover" :src="musicCover" mode="aspectFill" />
          <view v-else class="disc__cover disc__cover--placeholder" />
          <view class="disc__hole" />
        </view>
        <!-- 单行显示整句：不换行、不省略、不滚动；超长按句长微缩字号塞进固定宽度 -->
        <text
          v-if="currentSubtitleText && subtitleVisible"
          class="disc-lyric"
          :style="{ fontSize: lyricFontSize + 'px', color: subtitleActiveColor }"
        >{{ activeSubtitleSplit.sung }}<text class="disc-lyric--rest">{{ activeSubtitleSplit.rest }}</text></text>
      </view>
    </FloatLayer>

    <view class="controls">
      <text v-if="halfDuplex" class="talk-hint warn">
        {{ t('talk.echo') }}
      </text>
    </view>
    </view>

  </view>
</template>

<style scoped>
.page {
  min-height: 100vh;
  /* padding 全部由 :style 内联注入（见 pageStyle），此处不再定义，
     以避免 uni-app 视图层往返子页时 scoped .page 规则丢失导致布局错乱。 */
  display: flex;
  flex-direction: column;
  gap: 20px;
  background:
    radial-gradient(120% 60% at 50% 0%, rgba(var(--accent-rgb), 0.22), transparent 60%),
    var(--bg-base);
}

.header {
  display: flex;
  align-items: center;
  /* 设置按钮（齿轮）居左：header 内目前只有齿轮一个元素，
     flex-start 让它靠左上角（用户期望布局，不走右上角）。 */
  justify-content: flex-start;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.gear {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  color: #b8bdd4;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.1);
}


.stage {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 8px 0 4px;
}

.orb {
  width: 148px;
  height: 148px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: radial-gradient(circle at 50% 35%, rgba(var(--accent-rgb), 0.5), rgba(var(--accent-rgb), 0.06) 65%);
  transition: transform 0.2s ease;
}

.orb.active {
  animation: pulse 2.4s ease-in-out infinite;
}

.orb.speaking {
  background: radial-gradient(circle at 50% 35%, rgba(92, 214, 178, 0.55), rgba(92, 214, 178, 0.08) 65%);
}

.orb-core {
  width: 96px;
  height: 96px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 18, 32, 0.85);
  border: 1px solid rgba(255, 255, 255, 0.12);
}

.orb-icon {
  font-size: 42px;
  color: #dfe5ff;
}

.hint {
  font-size: 13px;
  color: #9aa1bd;
  text-align: center;
}

.phase {
  font-size: 11px;
  padding: 3px 10px;
  border-radius: 999px;
  color: #8b91ab;
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.phase.listening {
  color: #9fd8ff;
  border-color: rgba(108, 168, 255, 0.45);
}

.phase.thinking {
  color: #c9b8ff;
  border-color: rgba(150, 120, 255, 0.45);
}

.phase.replying {
  color: #cfd8ff;
  border-color: rgba(var(--accent-rgb), 0.5);
}

.phase.speaking {
  color: #8ee0bd;
  border-color: rgba(92, 214, 178, 0.45);
}

.phase.done {
  color: #8b91ab;
}

.error {
  font-size: 12px;
  color: #ff9a9a;
}

.cards {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.card {
  padding: 14px 16px;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid rgba(255, 255, 255, 0.07);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 76px;
}

.card.reply {
  border-color: rgba(var(--accent-rgb), 0.28);
  background: rgba(var(--accent-rgb), 0.08);
}

.card-label {
  font-size: 11px;
  color: #8b91ab;
  letter-spacing: 1px;
}

.card.thinking {
  background: rgba(255, 255, 255, 0.025);
  border-style: dashed;
}

.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.card-badge {
  font-size: 10px;
  color: #8f9bd6;
}

.card-badge.done {
  color: #6f7691;
}

.queue-badge {
  padding: 1px 8px;
  border-radius: 10px;
  font-size: 10px;
  line-height: 1.6;
  color: #fff;
  background: #e5484d;
}

.live-text {
  font-size: 14px;
  line-height: 1.6;
  color: #c7cde6;
  text-align: center;
  min-height: 20px;
  word-break: break-word;
}
.live-pending {
  color: #6c8cff;
  font-size: 12px;
  animation: recognize-pulse 1.2s ease-in-out infinite;
}
@keyframes recognize-pulse {
  0%, 100% { opacity: 0.45; }
  50% { opacity: 1; }
}

.thinking-text {
  font-size: 12px;
  line-height: 1.7;
  color: #9aa1bd;
}

.card-text {
  font-size: 14px;
  line-height: 1.6;
  color: #e8eaf6;
  word-break: break-word;
}

.controls {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.talk-hint {
  font-size: 11px;
  color: #8b91ab;
  text-align: center;
}

.talk-hint.warn {
  color: #ffcf8a;
}

.music-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 14px;
  /* 民国暖铜调，与悬浮小圆同色系，突出老式播放器质感 */
  background: rgba(201, 160, 99, 0.1);
  border: 1px solid rgba(201, 160, 99, 0.3);
}

.music-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.music-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.music-ctrl {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #e8eaf6;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.14);
  transition: transform 0.12s ease, background 0.12s ease;
}

.music-icon {
  width: 22px;
  height: 22px;
}

.music-ctrl.primary {
  background: rgba(201, 160, 99, 0.2);
  border-color: rgba(201, 160, 99, 0.45);
  color: #e7c987;
}

/* 循环按钮：容纳剩余次数角标 */
.music-ctrl.loop-ctrl {
  position: relative;
}

.loop-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 3px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  text-align: center;
  color: #0f1220;
  background: #c9a063;
  box-shadow: 0 0 0 1px rgba(15, 18, 32, 0.6);
}

/* 全屏透明遮罩：音量面板展开时点它收起。层级低于 vol-group(21)、高于页面其它内容。 */
.vol-backdrop {
  position: fixed;
  inset: 0;
  z-index: 19;
  background: transparent;
}

/* 喇叭 + 音量面板的分组：作为竖向面板的定位锚点，面板是其兄弟节点以免点击面板冒泡到开关 */
.vol-group {
  position: relative;
  z-index: 21;
  display: flex;
  align-items: center;
}

/* 喇叭：已提升到顶行控制区末尾 */
.music-ctrl.vol-ctrl {
  color: #e7c987;
}

/* 竖向滑块：uni-app 的 slider 仅支持横向，这里用旋转把它立起来。
   深色圆角面板绝对定位在喇叭正上方、底部贴着喇叭，向上弹出盖住上方内容（不压住进度行）；
   顶部显示百分比，绿条自下而上填充到白色手柄。 */
.vol-slider-wrap {
  position: absolute;
  right: 50%;
  bottom: calc(100% + 10px);
  transform: translateX(50%);
  z-index: 20;
  width: 54px;
  padding: 10px 6px 8px;
  border-radius: 16px;
  background: rgba(15, 18, 32, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
}

.vol-pct {
  font-size: 11px;
  line-height: 1;
  color: #fff;
  font-variant-numeric: tabular-nums;
}

/* 竖向音量轨道：自定义 touch 轨道（原生 slider 旋转后拖不动）。
   整条 40×120 是触摸命中区，内部一条细轨；绿条从底部向上填充到白色手柄。 */
.vol-track {
  position: relative;
  width: 40px;
  height: 120px;
  display: flex;
  justify-content: center;
  touch-action: none;
}

.vol-rail {
  position: relative;
  width: 6px;
  height: 100%;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.16);
  overflow: hidden;
}

.vol-fill {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  background: #c9a063;
  border-radius: 3px;
}

.vol-handle {
  position: absolute;
  left: 50%;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  transform: translate(-50%, 50%);
  box-shadow: 0 0 6px rgba(201, 160, 99, 0.75);
}

.music-ctrl.vol-ctrl.muted {
  color: #8b91ab;
}

.music-ctrl.vol-ctrl.active {
  background: rgba(201, 160, 99, 0.2);
  border-color: rgba(201, 160, 99, 0.45);
  color: #e7c987;
}

.music-ctrl:active {
  transform: scale(0.9);
}

.music-error {
  font-size: 11px;
  color: #ffb38a;
}

.music-progress {
  display: flex;
  align-items: center;
  gap: 10px;
}

.music-time {
  font-size: 11px;
  color: #e7c987;
  min-width: 30px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.music-slider {
  flex: 1;
  margin: 0;
}

.music-live {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
}

.music-live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #c9a063;
}

.music-live-text {
  font-size: 11px;
  letter-spacing: 1px;
  color: #e7c987;
}

/* 民国留声机：大铜喇叭 + 唱片 + 唱针，作为大播放器左侧视觉主体。
   播放时喇叭暖光呼吸、唱片旋转、唱针‘放下’压片；暂停时喇叭收暗、停转、唱针‘拿起’（留在圈内）。 */
.music-phono {
  position: relative;
  width: 78px;
  height: 64px;
  flex-shrink: 0;
}

/* 大铜喇叭：朝左上张开的喇叭口，播放暖光呼吸、暂停收暗 */
.phono__horn {
  position: absolute;
  top: 0;
  left: 0;
  width: 34px;
  height: 30px;
  clip-path: polygon(0% 22%, 58% 0%, 100% 38%, 100% 62%, 58% 100%, 0% 78%);
  background: linear-gradient(135deg, #f7e6b0 0%, #d8b06a 45%, #a8834d 100%);
  border: 1px solid #6b4f25;
  box-shadow: inset 0 0 8px rgba(255, 240, 200, 0.65);
  transform: rotate(-8deg);
  transform-origin: right center;
  transition: opacity 0.4s ease, filter 0.4s ease;
}
/* 喇叭口内膛（暗膛），强化铜喇叭的张口感 */
.phono__horn::after {
  content: '';
  position: absolute;
  left: 2px;
  top: 22%;
  width: 10px;
  height: 56%;
  border-radius: 50%;
  background: radial-gradient(circle at 30% 50%, rgba(60, 40, 20, 0.85), rgba(20, 14, 8, 0.95));
}

/* 连接喇叭与唱片的细铜管 */
.phono__tube {
  position: absolute;
  top: 26px;
  left: 28px;
  width: 18px;
  height: 6px;
  background: linear-gradient(180deg, #e7c987, #8a6d3b);
  border: 1px solid #6b4f25;
  border-radius: 3px;
  transform: rotate(8deg);
}

/* 唱片：承接封面，播放旋转；铜边 + 做旧 */
.phono__record {
  position: absolute;
  top: 14px;
  right: 2px;
  box-sizing: border-box;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  border: 2px solid rgba(201, 160, 99, 0.6);
  box-shadow: 0 0 0 1px rgba(124, 94, 46, 0.35), inset 0 0 10px rgba(0, 0, 0, 0.35);
  filter: sepia(0.3) saturate(0.92) contrast(0.96);
  animation: disc-spin 14s linear infinite;
}
.phono__record--placeholder {
  background: repeating-radial-gradient(circle at 50% 50%, #3a2f1e 0, #3a2f1e 3px, #2a2114 4px, #2a2114 6px);
}

/* 唱针底座在唱片右上，唱针‘拿起/放下’区分播放/暂停（落在圈内） */
.phono__tonearm-base {
  position: absolute;
  top: 16px;
  right: 4px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #e7c987, #8a6d3b);
  border: 1px solid #6b4f25;
  /* 转轴高光，做出金属轴芯的立体感 */
  box-shadow: inset 0 1px 2px rgba(255, 240, 200, 0.55), inset 0 -1px 2px rgba(0, 0, 0, 0.4);
  z-index: 3;
}
.phono__tonearm {
  position: absolute;
  top: 19px;
  right: 8px;
  width: 30px;
  height: 4px;
  border-radius: 4px;
  /* 黄铜圆管：上沿高光、下沿暗边，做出金属圆柱质感 */
  background: linear-gradient(180deg, #f7e6b0 0%, #e7c987 38%, #b88a4d 72%, #8a6d3b 100%);
  transform-origin: right center;
  transform: rotate(36deg);
  /* 带回弹的缓动，让‘放下/拿起’更有机械质感 */
  transition: transform 0.55s cubic-bezier(0.34, 1.56, 0.64, 1);
  z-index: 2;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
}
/* 针头端（唱头 + 针尖）：落在唱片上的那一端 */
.phono__tonearm::before {
  content: '';
  position: absolute;
  left: -3px;
  top: -2px;
  width: 7px;
  height: 8px;
  border-radius: 2px 2px 3px 3px;
  background: linear-gradient(180deg, #f7e6b0, #a8834d);
  border: 1px solid #6b4f25;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.5);
}
/* 配重：靠近转轴的一端，平衡锤 */
.phono__tonearm::after {
  content: '';
  position: absolute;
  right: -3px;
  top: -2px;
  width: 6px;
  height: 8px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #e7c987, #7a5e30);
  border: 1px solid #6b4f25;
}
/* 暂停：唱针‘拿起’离开唱片，唱片停转、做旧加深；喇叭收暗 */
.music-phono--paused .phono__tonearm {
  transform: rotate(4deg);
  opacity: 0.8;
}
.music-phono--paused .phono__record {
  animation-play-state: paused;
  filter: sepia(0.6) saturate(0.5) contrast(0.9) brightness(0.92);
}
.music-phono--paused .phono__horn {
  opacity: 0.5;
  filter: saturate(0.6) brightness(0.85);
}
/* 播放：喇叭暖光呼吸 */
.music-phono--playing .phono__horn {
  animation: phono-horn 2.8s ease-in-out infinite;
}
@keyframes phono-horn {
  0%,
  100% {
    filter: brightness(1);
  }
  50% {
    filter: brightness(1.18) drop-shadow(0 0 6px rgba(231, 201, 135, 0.7));
  }
}

.music-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  /* flex-basis 220px：竖屏窄宽度时标题区保住 220px（放不下就让按钮区 wrap 到下一行），
     不再被 5 个 40px 按钮 + 78px 留声机挤成逐字竖排；横屏宽度足够时仍单行铺满。
     文字左对齐紧跟留声机，与其同行居中对齐（用户要求留声机与文字对齐、不一上一下）。 */
  flex: 1 1 220px;
}

.music-label {
  font-size: 10px;
  letter-spacing: 1px;
  color: #e7c987;
}

.music-label.paused {
  color: #e0a466;
}

.music-title {
  font-size: 14px;
  color: #e8eaf6;
  line-height: 1.35;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.subtitle {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  border-radius: 14px;
  background: rgba(var(--accent-rgb), 0.07);
  border: 1px solid rgba(var(--accent-rgb), 0.22);
}

.subtitle-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.subtitle-title {
  font-size: 12px;
  color: #cfd8ff;
  word-break: break-word;
}

.subtitle-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.subtitle-icon-btn {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  flex-shrink: 0;
}

.subtitle-icon-btn:active {
  background: rgba(var(--accent-rgb), 0.18);
}

.subtitle-icon {
  width: 18px;
  height: 18px;
}

.subtitle-artist {
  font-size: 11px;
  color: #8b91ab;
}

.subtitle-body {
  max-height: 240px;
  /* 只留少量对称内边距；高亮行靠「滚到前 2 行」居中，不需要底部大留白（会空一大片） */
  padding: 6px 0;
}

.subtitle-empty {
  font-size: 13px;
  color: #8b91ab;
}

/* 悬浮小圆（民国老式留声机风格）：内容是音乐业务，层级/位置由通用 FloatLayer 容器负责 */
.disc {
  position: relative;
  width: 64px;
  height: 64px;
}

.disc__glow {
  position: absolute;
  top: -9px;
  right: -9px;
  bottom: -9px;
  left: -9px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(201, 160, 99, 0.42), rgba(201, 160, 99, 0) 70%);
  transition: opacity 0.45s ease;
}
/* 民国铜色光晕：播放时暖光呼吸，暂停时收暗 */
.disc--playing .disc__glow {
  animation: disc-glow 2.8s ease-in-out infinite;
}
.disc--paused .disc__glow {
  opacity: 0.32;
}

@keyframes disc-glow {
  0%,
  100% {
    opacity: 0.5;
  }
  50% {
    opacity: 1;
  }
}

/* 外层环形进度：封面盖住中心，只露出这一圈；background 由 :style 按播放进度注入 conic-gradient（铜色） */
.disc__progress {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  border-radius: 50%;
}

.disc__cover {
  position: absolute;
  top: 6px;
  left: 6px;
  box-sizing: border-box;
  width: 54px;
  height: 54px;
  border-radius: 50%;
  border: 2px solid rgba(201, 160, 99, 0.55);
  box-shadow: 0 0 0 1px rgba(124, 94, 46, 0.35), inset 0 0 10px rgba(0, 0, 0, 0.35);
  /* 民国做旧：常驻轻微 sepia，播放时更暖 */
  filter: sepia(0.32) saturate(0.92) contrast(0.96);
  animation: disc-spin 14s linear infinite;
}

/* 无封面时的占位唱片：暖色黑胶纹路，保证评书/电台/百度兜底等内容也能同等悬浮 */
.disc__cover--placeholder {
  background: repeating-radial-gradient(
    circle at 50% 50%,
    #3a2f1e 0,
    #3a2f1e 3px,
    #2a2114 4px,
    #2a2114 6px
  );
}

.disc--paused .disc__cover {
  animation-play-state: paused;
  /* 暂停：唱片褪成做旧灰黄，与播放的暖亮形成明显反差 */
  filter: sepia(0.6) saturate(0.55) contrast(0.9) brightness(0.92);
}

.disc__hole {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 15px;
  height: 15px;
  margin: -7.5px 0 0 -7.5px;
  border-radius: 50%;
  background: radial-gradient(circle, #c9a063, #8a6d3b);
  border: 2px solid rgba(255, 240, 210, 0.5);
}

/* 民国留声机唱针：底座在唱片圈内右上角（不再伸出圈外）。
   播放：唱针‘放下’压在唱片上；暂停：唱针‘拿起’离开 —— 即播放/暂停最直观的区分。 */
.disc__tonearm-base {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #e7c987, #8a6d3b);
  border: 1px solid #6b4f25;
  /* 转轴高光，做出金属轴芯的立体感 */
  box-shadow: inset 0 1px 2px rgba(255, 240, 200, 0.55), inset 0 -1px 2px rgba(0, 0, 0, 0.4);
  z-index: 6;
}
.disc__tonearm {
  position: absolute;
  top: 9px;
  right: 9px;
  width: 46px;
  height: 5px;
  border-radius: 4px;
  /* 黄铜圆管：上沿高光、下沿暗边，做出金属圆柱质感 */
  background: linear-gradient(180deg, #f7e6b0 0%, #e7c987 38%, #b88a4d 72%, #8a6d3b 100%);
  transform-origin: right center;
  transform: rotate(38deg);
  /* 带回弹的缓动，让‘放下/拿起’更有机械质感 */
  transition: transform 0.55s cubic-bezier(0.34, 1.56, 0.64, 1);
  z-index: 5;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.45);
}
/* 针头端（唱头 + 针尖）：落在唱片上的那一端 */
.disc__tonearm::before {
  content: '';
  position: absolute;
  left: -3px;
  top: -2px;
  width: 8px;
  height: 9px;
  border-radius: 2px 2px 3px 3px;
  background: linear-gradient(180deg, #f7e6b0, #a8834d);
  border: 1px solid #6b4f25;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.5);
}
/* 配重：靠近转轴的一端，平衡锤 */
.disc__tonearm::after {
  content: '';
  position: absolute;
  right: -3px;
  top: -2px;
  width: 7px;
  height: 9px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #e7c987, #7a5e30);
  border: 1px solid #6b4f25;
}
.disc--paused .disc__tonearm {
  transform: rotate(6deg);
  opacity: 0.78;
}

@keyframes disc-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 固定宽度内容层：FloatLayer 宽度恒定 → 居中稳定，不随歌词长度左右移动 */
.float-disc-body {
  position: relative;
  width: 200px;
  display: flex;
  flex-direction: column;
  align-items: center;
}

/* 悬浮小圆上的播放模式切换按钮：位于内容层右上角，点一下在「悬浮小圆 ↔ 普通播放条」间切换 */
.disc-mode-toggle {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.06);
  backdrop-filter: blur(4px);
  border: none;
  transition: background 0.15s ease;
}

.disc-mode-toggle:active {
  background: rgba(255, 255, 255, 0.16);
}

.disc-mode-icon {
  width: 14px;
  height: 14px;
}

/* 悬浮小圆上的停止按钮：位于内容层左上角，彻底停止（非暂停），与模式切换分置两角避免误触 */
.disc-stop {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.06);
  backdrop-filter: blur(4px);
  border: none;
  transition: background 0.15s ease;
}

.disc-stop:active {
  background: rgba(255, 255, 255, 0.16);
}

.disc-stop-icon {
  width: 13px;
  height: 13px;
}

/* 当前正在唱的那句：固定宽度内自动换行，长句不再溢出屏幕（用户要求「自动换行」）。
   字号按句长微缩（由 :style 注入），放不下就折行；word-break 让中文/长串任意处可断。 */
.disc-lyric {
  width: 200px;
  margin-top: 12px;
  font-weight: 600;
  line-height: 1.45;
  color: #f3e6c8;
  text-align: center;
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.65);
  white-space: normal;
  overflow: hidden;
  word-break: break-all;
  overflow-wrap: anywhere;
}

/* 卡拉OK未唱到的部分：暗一档，与已唱高亮形成逐字递进 */
.disc-lyric--rest {
  white-space: normal;
  color: rgba(243, 230, 200, 0.4);
}

.subtitle-line {
  font-size: 13px;
  line-height: 1.9;
  color: #aeb6d8;
  /* 每行歌词保持单行，超长截断而非换行 */
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 2px 8px;
  border-radius: 8px;
  transition: color 0.18s ease, background 0.18s ease;
}

/* 当前高亮行：字号/颜色由设置页（:style 注入）控制，这里只给加粗/底色/左侧亮条做区分 */
.subtitle-line--active {
  background: rgba(var(--accent-rgb), 0.22);
  font-weight: 700;
  line-height: 1.6;
  padding: 6px 10px;
  box-shadow: inset 3px 0 0 var(--accent);
}

/* 卡拉OK未唱到的部分：暗一档，与已唱高亮形成逐字递进 */
.subtitle-line--rest {
  /* uni-app 的 <text> 编译成 .uni-text，其全局样式可能重置 white-space，
     这里显式 nowrap，确保整行（含未唱段 span）都不换行 */
  white-space: nowrap;
  color: rgba(231, 230, 245, 0.4);
}

/* info-col 仅作分组，透明不参与布局，子元素直接进 .page 流；
   横竖屏统一单列（iPad 等由 .page.bp-medium/.bp-expanded 的 max-width 限宽居中），
   不做左右分栏——用户要求统一布局。 */
.info-col {
  display: contents;
}

@keyframes pulse {
  0%,
  100% {
    transform: scale(1);
    opacity: 0.9;
  }
  50% {
    transform: scale(1.06);
    opacity: 1;
  }
}
</style>
