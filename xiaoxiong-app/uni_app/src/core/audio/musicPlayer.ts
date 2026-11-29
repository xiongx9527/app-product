import { ref } from 'vue'
import { appConfig } from '@/core/config'
import { DUCK_LEVEL_PERCENT, DEFAULT_DUCK_LEVEL, type DuckLevel } from '@/core/config/constants'

/**
 * 音乐播放器：用独立的 InnerAudioContext 播放网关下发的媒体流（电台/歌曲），
 * 与 TTS 的 WebAudio 播放互不干扰。TTS 播报期间压低音量（duck），播完恢复。
 */

const playing = ref(false)
const title = ref('')
const url = ref('')
/** 已播放秒数；电台是无限流，这里当「已听时长」用 */
const currentTime = ref(0)
/** 总时长（秒）；电台为 Infinity/0，用 live 标记区分 */
const duration = ref(0)
/** 直播流没有总时长，界面显示「直播」而不是进度条 */
const live = ref(false)
/** 是否处于暂停状态（暂停后进度不再推进） */
const paused = ref(false)
/** 当前曲目是否已自然播放完毕（非暂停、非出错）；用于让「暂停」按钮显出「重播」态 */
const ended = ref(false)
/**
 * 曲目已确定但音频还在准备（下载/网关转封装）：播放条先亮出来显示「正在准备」，
 * 避免整轨几 MB 的准备时间让用户以为「播放器没打开」。
 */
const preparing = ref(false)
/**
 * 还需自动重播的次数（单曲循环）：playMusic 带 loop=N 时记为 N-1（首遍已开始），
 * 每次 onEnded 重播一次并递减，归零后进入 ended 态。0 表示不循环。
 */
const loopRemaining = ref(0)
/** 播放是否出错（如地址失效/网络不通/被浏览器自动播放策略拦截）；用于界面提示，不弹浮层 */
const musicError = ref(false)
/** 临时诊断：播放错误详情（errCode/errMsg），定位「B站 mp4 播不了」后删除 */
const musicErrorDetail = ref('')
/** 音乐播放音量（0–1）；界面滑块控制，TTS 播报时按「避让音量大小」档位压低。 */
const musicVolume = ref(0.5)
/**
 * TTS 播报时压低背景音乐的系数 = 当前档位保留音量百分比 / 100。
 * 档位 light=50%/medium=35%/heavy=20%，即越强压得越低；缺省 medium=0.35。
 * 每次 applyVolume 现读配置，设置页改档位后调 refreshDuckVolume() 即时生效。
 * 普通对象属性读取（不用 Map/解构），避开 App 独立 JS 引擎兼容坑。
 */
function duckFactor(): number {
  const raw = appConfig.general.duckLevel
  const level = (DUCK_LEVEL_PERCENT as Record<string, number>)[raw ?? DEFAULT_DUCK_LEVEL] !== undefined
    ? (raw as DuckLevel)
    : DEFAULT_DUCK_LEVEL
  return DUCK_LEVEL_PERCENT[level] / 100
}
/**
 * 音乐条是否应当显示：只要下发过一首歌（playMusic）就为 true，停止才清掉。
 * 与 playing 解耦——播放被浏览器自动播放策略拦截或地址失效时，playing 会变回
 * false，但我们仍要保留音乐条，把歌名与「播放失败」提示展示出来，而不是整条消失
 * （否则用户只看到助手说「正在播放」却什么都没有，误以为没播）。
 */
const visible = ref(false)

let ctx: UniApp.InnerAudioContext | null = null
/** 【2026-11-28】iOS 上 src 设完立即 play() 会报 MediaError(-5)：音频资源还没加载完。
 *  DCloud 官方案例 41087 —— 应在 onCanplay 里才真正 play()。此标志记录"加载完成后播放"的意图。 */
let pendingPlay = false
let canplayFallbackTimer: ReturnType<typeof setTimeout> | null = null
/** 【2026-11-28】onPlay 是否触发过：iOS 的 -5 MediaError 常是"加载时序误报"
 *  （DCloud 41087：onError(-5) 可先于 onPlay 到达、其后 onPlay 仍会触发、其实能播）。 */
let playStarted = false
/** -5 误报延迟确认窗口：onError(-5) 先挂起，若窗口内 onPlay 到达则吞掉误报；超时才真报错。 */
let mediaErrorGuard: ReturnType<typeof setTimeout> | null = null
function clearMediaErrorGuard(): void {
  if (mediaErrorGuard) { clearTimeout(mediaErrorGuard); mediaErrorGuard = null }
}
/**
 * 【2026-11-28】媒体 duck 按来源隔离：TTS 播报 与 提示音 各自一个开关，互不踩踏。
 * 旧版用单一 ducked，提示音 restore 会把 TTS 播报本该保持的 duck 提前解除（媒体回满盖住播报），
 * 且 stopMusic 时残留 true 会把下一首音量压到几乎无声。改为两个来源独立标志。
 */
let ttsDucked = false
let cueDucked = false
/** 【2026-11-28】开口避让压低：检测到用户开口时压低媒体给 KWS 让路。独立于 tts/cue 来源。 */
let voiceDucked = false
/** 【2026-11-28】是否用户主动暂停（区别于系统音频焦点抢走导致的 onPause）。
 *  pauseMusic（用户/语音暂停）置 true；resumeMusic/playMusic 置 false。
 *  系统抢焦点触发的 onPause 回调不改它——供播报结束后判断是否要恢复媒体。 */
let pausedByUser = false
/** 供会话层判断：媒体当前是不是被用户主动暂停（不是系统暂停）。 */
export function isPausedByUser(): boolean {
  return pausedByUser
}
/** 任一来源要求压低媒体即压低（App 独立 JS 引擎用普通函数，不用解构/Map） */
function isMediaDucked(): boolean {
  return ttsDucked || cueDucked || voiceDucked
}

function ensureContext(): UniApp.InnerAudioContext | null {
  if (ctx) return ctx
  const scope = globalThis as unknown as {
    uni?: { createInnerAudioContext?: () => UniApp.InnerAudioContext }
  }
  const create = scope.uni?.createInnerAudioContext
  if (typeof create !== 'function') return null
  const instance = create.call(scope.uni)
  instance.onPlay(() => {
    playStarted = true
    // 后续 onPlay 证明 -5 是误报：撤销挂起的错误判定，不留失败提示
    clearMediaErrorGuard()
    playing.value = true
    paused.value = false
  })
  instance.onStop(() => {
    playing.value = false
    paused.value = false
  })
  instance.onPause(() => {
    paused.value = true
  })
  instance.onEnded(() => {
    // 单曲循环：onPlay 会把 playing 重新置 true、paused 置 false，所以这里先重播再返回，
    // 不进「播完」态。loopRemaining 是「还要重播几次」，首遍已算在内故从 N-1 开始递减。
    if (loopRemaining.value > 0) {
      loopRemaining.value -= 1
      // 重播从 0 开始：同步把进度读数归零，否则 currentTime 还停在上一遍末尾，
      // 字幕高亮会卡在最后一行、看起来「循环后字幕没跟着来」。
      currentTime.value = 0
      try {
        instance.seek(0)
      } catch {
        // 直播流或不支持 seek 的平台忽略，直接 play 也会从头
      }
      instance.play()
      return
    }
    playing.value = false
    paused.value = false
    ended.value = true
  })
  instance.onError((err?: { errMsg?: string; errCode?: number | string }) => {
    // 【2026-11-28】iOS -5 MediaError 常是加载时序误报：onError(-5) 可先于 onPlay 到达、
    // 随后 onPlay 仍触发、其实能播（DCloud 41087，本次真机 MEDIA-STATE 实证）。
    // 处理：errCode 宽松比较（iOS 可能给字符串 "-5"）；已 onPlay 直接吞；未 onPlay 则挂起
    // 一个确认窗口，窗口内 onPlay 到达即撤销、超时才真报错。避免错误 mp3 抢在确认句前响、
    // 播放器被误关。
    const isMinus5 = err?.errCode != null && Number(err.errCode) === -5
    if (isMinus5) {
      if (playStarted) {
        console.info('[musicPlayer] 忽略 -5 误报（已 onPlay）')
        return
      }
      clearMediaErrorGuard()
      console.info('[musicPlayer] onError(-5) 挂起确认，等待 onPlay')
      const detail = ` [diag ${err?.errCode ?? ''} ${err?.errMsg ?? ''}]`
      mediaErrorGuard = setTimeout(() => {
        mediaErrorGuard = null
        if (playStarted) {
          console.info('[musicPlayer] 忽略 -5 误报（延迟确认已 onPlay）')
          return
        }
        console.warn('[musicPlayer] -5 确认窗口内未 onPlay，判定真失败')
        playing.value = false
        paused.value = false
        preparing.value = false
        musicError.value = true
        musicErrorDetail.value = detail
      }, 1200)
      return
    }
    playing.value = false
    paused.value = false
    preparing.value = false
    musicError.value = true
    // 临时诊断打点（定位「B站 mp4 播不了」）：把错误码/描述并进提示文案，CDP 可读，定位后删除
    const detail = err?.errMsg || err?.errCode ? ` [diag ${err?.errCode ?? ''} ${err?.errMsg ?? ''}]` : ' [diag no-detail]'
    musicErrorDetail.value = detail
  })
  // H5 的 onTimeUpdate 回调不带参数（uni-h5 直接 callback()），
  // 只能从 context 上读 currentTime / duration；原生端同样支持这两个 getter。
  const syncProgress = () => {
    const time = Number(instance.currentTime)
    const total = Number(instance.duration)
    if (Number.isFinite(time) && time >= 0) currentTime.value = time
    if (Number.isFinite(total) && total > 0) {
      duration.value = total
      live.value = false
    }
  }
  instance.onTimeUpdate(syncProgress)
  instance.onSeeked(syncProgress)
  instance.onCanplay(() => {
    const total = Number(instance.duration)
    if (Number.isFinite(total) && total > 0) {
      duration.value = total
      live.value = false
    } else {
      live.value = true
    }
    syncProgress()
    // 【2026-11-28】iOS 资源加载完成才真正 play()，避免 src 设完立即 play 报 -5 MediaError。
    if (pendingPlay) {
      pendingPlay = false
      if (canplayFallbackTimer) { clearTimeout(canplayFallbackTimer); canplayFallbackTimer = null }
      try {
        const p = instance.play() as unknown as Promise<void> | undefined
        if (p && typeof p.catch === 'function') p.catch(() => { musicError.value = true })
      } catch {
        musicError.value = true
      }
    }
  })
  ctx = instance
  // 【2026-11-28】新建 ctx 立即写正确初始音量：iOS 上播放中改 volume 不生效，
  // 且 duck 状态可能与旧 ctx 不同步，必须在创建后、play 前写好。
  applyVolume()
  return ctx
}

/**
 * 先把播放条亮出来（标题已知、音频还在准备）：网关下发 media.play 后客户端还要下载整轨
 * （评书单集 9MB+），这段空白期不该让界面「什么都没有」。真正开播由 playMusic 接手。
 */
export function preloadMusic(nextTitle: string): void {
  if (!nextTitle) return
  // 同一首已在播/已在准备时不打扰（重复下发 media.play 的幂等路径）
  if (visible.value && title.value === nextTitle && (playing.value || preparing.value)) return
  url.value = ''
  title.value = nextTitle
  currentTime.value = 0
  duration.value = 0
  live.value = false
  paused.value = false
  ended.value = false
  musicError.value = false
  musicErrorDetail.value = ''
  playing.value = false
  preparing.value = true
  visible.value = true
}

/** 开始播放一段媒体流；会先停掉上一段，避免叠音。 */
export function playMusic(
  nextUrl: string,
  nextTitle: string,
  opts?: { loop?: number }
): void {
  if (!nextUrl) return
  // 幂等防护：同一首歌正在播放时，重复下发的 media.play（重武装 / 重连 / 两条路径同时触发）
  // 不再 stop+play 重头放一遍——否则听感就是「放两遍」。已自然播完（ended）后的重播是用户
  // 明确意图（点重播按钮 / 换源），不在防护范围内，照常播放。
  if (nextUrl === url.value && playing.value && !ended.value) return
  // 复用同一 InnerAudioContext 实例：原生端直接给实例换 src 即可重新拉流（这是 uni
  // 原生音频的标准用法，比销毁重建更稳——重建在部分机型上会与旧实例抢音频焦点而播不出）。
  // 切换前先 stop 旧曲，避免叠音。
  const instance = ensureContext()
  if (!instance) return
  url.value = nextUrl
  title.value = nextTitle
  currentTime.value = 0
  duration.value = 0
  live.value = false
  paused.value = false
  pausedByUser = false
  ended.value = false
  musicError.value = false
  playStarted = false
  clearMediaErrorGuard()
  preparing.value = false
  visible.value = true
  // loop 是「总共播放几遍」：首遍已经要播，所以「还要重播几次」= N-1；
  // 不合法（缺省/1/非正整数）一律当作不循环。
  const total = Number(opts?.loop)
  const validLoop = Number.isFinite(total) && total > 1
  loopRemaining.value = validLoop ? Math.floor(total) - 1 : 0
  // 同步循环档位索引：命中预设则记录，否则（普通播放 / 非预设遍数）记为关闭，
  // 保证音乐条「循环」按钮的当前档位与实际一致。
  loopPresetIndex.value = validLoop ? LOOP_PRESETS_TOTAL.indexOf(Math.floor(total)) : -1
  // 先停旧曲（未在播放时 stop 个别平台会抛错，忽略），再赋新 src 并播放。
  try {
    instance.stop()
  } catch {
    // 未播放时 stop 可能抛错，忽略
  }
  instance.src = nextUrl
  // 单曲循环由我们自己在 onEnded 里重播实现（可精确控制遍数），故原生 loop 始终关闭。
  instance.loop = false
  applyVolume()
  // 【2026-11-28】iOS 上 src 设完立即 play() 会报 -5 MediaError（资源未加载完）。
  // 改为等 onCanplay 再播（DCloud 官方案例 41087）；2 秒兜底防止个别平台不触发 onCanplay。
  pendingPlay = true
  if (canplayFallbackTimer) clearTimeout(canplayFallbackTimer)
  canplayFallbackTimer = setTimeout(() => {
    canplayFallbackTimer = null
    if (pendingPlay) {
      pendingPlay = false
      try { instance.play() } catch { /* 兜底也失败则由 onError 兜底 */ }
    }
  }, 2000)
  playing.value = true
}

/** 暂停当前播放（再调用 resumeMusic 恢复）。 */
export function pauseMusic(): void {
  if (!ctx) return
  // paused 是「意图」状态，必须无条件置位：即使 ctx.pause() 在个别平台抛错，
  // 界面也要立即反映暂停，否则按钮图标会与真实状态脱节。
  try {
    ctx.pause()
  } catch {
    // 某些平台 pause 不支持，忽略
  }
  pausedByUser = true
  paused.value = true
}

/** 恢复（继续）被暂停的播放。 */
export function resumeMusic(): void {
  if (!ctx) return
  // 【2026-11-28】play() 前重写音量：iOS 播放中改 volume 不生效，暂停/继续
  // 是重新进入播放的时机，按当前 duck 状态写一次，避免"暂停后继续才有声音"。
  applyVolume()
  // 与 pauseMusic / playMusic 一致：paused 无条件置 false，先反映「意图继续」，
  // 若 ctx.play() 被浏览器自动播放策略拦截（非用户手势触发，如语音指令），
  // 用 playPromise 的 reject 标记 musicError，但不回退 paused，让按钮正确切回暂停态。
  try {
    const p = ctx.play() as unknown as Promise<void> | undefined
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        musicError.value = true
      })
    }
  } catch {
    musicError.value = true
  }
  pausedByUser = false
  paused.value = false
}

/** 停止当前播放。 */
export function stopMusic(): void {
  pendingPlay = false
  playStarted = false
  clearMediaErrorGuard()
  if (canplayFallbackTimer) { clearTimeout(canplayFallbackTimer); canplayFallbackTimer = null }
  if (ctx) {
    try {
      ctx.stop()
    } catch {
      // 忽略
    }
    // 原生端必须 destroy：仅 stop() 不会释放底层音频对象，webview 刷新后它仍会
    // 在原生音频层继续播放、且无法再被本页面控制（表现为「关不掉 / 刷新后还在放」）。
    // 销毁后下一次 playMusic 会经 ensureContext 重建，不影响再次播放。
    try {
      ctx.destroy()
    } catch {
      // 个别平台 destroy 不支持，忽略
    }
    ctx = null
  }
  // 【2026-11-28】媒体停止时复位 duck 状态：否则残留 true 会把下一首音量压到几乎无声。
  ttsDucked = false
  cueDucked = false
  voiceDucked = false
  playing.value = false
  paused.value = false
  ended.value = false
  loopRemaining.value = 0
  currentTime.value = 0
  duration.value = 0
  live.value = false
  musicError.value = false
  preparing.value = false
  visible.value = false
}

/** 当前曲目自然播完后再点「播放」：从开头重新播放一遍（不循环）。 */
export function replayMusic(): void {
  if (!url.value) return
  playMusic(url.value, title.value)
}

/**
 * 循环播放的遍数预设（总播放遍数，含当前这一遍）：3 / 5 / 10 / 无限。
 * 点按循环按钮依次循环；默认 3 次。
 */
export const LOOP_PRESETS_TOTAL = [3, 5, 10, Number.POSITIVE_INFINITY]

/** 当前循环档位索引：-1 表示关闭，其余对应 LOOP_PRESETS_TOTAL。 */
const loopPresetIndex = ref(-1)

/**
 * 应用某一循环档位：把 loopRemaining 设为「除当前这一遍外还要重播几次」，
 * 即界面要显示的剩余次数（无限时为 Infinity）。仅在「已播完」态开启循环时立即从头重播。
 */
function applyLoopPreset(index: number): void {
  loopPresetIndex.value = index
  if (index < 0) {
    loopRemaining.value = 0
    return
  }
  const total = LOOP_PRESETS_TOTAL[index]
  loopRemaining.value = Number.isFinite(total) ? total - 1 : Number.POSITIVE_INFINITY
  if (ended.value) {
    const instance = ensureContext()
    if (!instance) return
    try {
      instance.seek(0)
    } catch {
      // 直播流或不支持 seek 的平台忽略
    }
    instance.play()
    ended.value = false
  }
}

/**
 * 音乐条「循环」按钮：按预设循环切换（关 → 3 → 5 → 10 → ∞ → 关）。
 * 默认首次开启为 3 次；循环过程中再点切到下一档，到 ∞ 后再点关闭。
 */
export function cycleLoop(): void {
  const next = loopPresetIndex.value + 1
  applyLoopPreset(next >= LOOP_PRESETS_TOTAL.length ? -1 : next)
}

/** 拖动进度条：只在有总时长的歌曲上有效，电台忽略。 */
export function seekMusic(seconds: number): void {
  if (!ctx) return
  if (!Number.isFinite(seconds) || seconds < 0) return
  try {
    ctx.seek(seconds)
    currentTime.value = seconds
  } catch {
    // 直播流或不支持 seek 的平台忽略
  }
}

/** 把当前音量（用户音量 × 压低系数）写到播放器；平台 volume 只读时忽略。 */
function applyVolume(): void {
  if (!ctx) return
  try {
    ctx.volume = musicVolume.value * (isMediaDucked() ? duckFactor() : 1)
  } catch {
    // 某些平台 volume 只读，忽略
  }
}

/** 设置音乐播放音量（0–1）；TTS 播报时仍会按「避让音量大小」档位压低。 */
export function setMusicVolume(value: number): void {
  const v = Number(value)
  musicVolume.value = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1
  applyVolume()
}

/** TTS 播报时压低音乐音量，避免盖住助手说话；播完恢复。 */
export function duckMusic(shouldDuck: boolean): void {
  ttsDucked = shouldDuck
  applyVolume()
}

/** 提示音播放时压低音乐音量（与 TTS 来源隔离，互不踩踏）。 */
export function duckCue(shouldDuck: boolean): void {
  cueDucked = shouldDuck
  applyVolume()
}

/** 开口避让：检测到用户开口时压低媒体给 KWS 让路（与 TTS/提示音来源隔离）。 */
export function duckForVoice(shouldDuck: boolean): void {
  voiceDucked = shouldDuck
  applyVolume()
}

/** 设置页改「避让音量大小」档位后调用：若正在 duck，立即按新档位重算音量。 */
export function refreshDuckVolume(): void {
  if (isMediaDucked()) applyVolume()
}

/** 暴露给界面的只读状态 */
export const musicState = {
  playing,
  paused,
  ended,
  loopRemaining,
  musicError,
  musicErrorDetail,
  musicVolume,
  visible,
  preparing,
  title,
  url,
  currentTime,
  duration,
  live,
}

