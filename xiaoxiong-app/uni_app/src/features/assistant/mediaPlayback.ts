/**
 * 媒体播放的业务编排：把「先下载短链到本地、再播放」这件事收敛在业务层，
 * core/audio/musicPlayer 只保留纯播放器能力（起播/暂停/音量），不掺业务下载逻辑。
 *
 * DCloud AudioPlayer 对 HTTP 流不稳（-99 且不发请求），本地文件 100% 可靠；
 * B 站 dash 音轨、新闻播报都由网关下发短链，下载完成后统一交给 playMusic。
 */
import { playMusic, preloadMusic, musicState } from '@/core/audio/musicPlayer'
import { playPromptCue } from '@/core/audio/promptPlayer'

export interface DownloadedMediaOptions {
  /** 播放遍数 */
  loop?: number
  /** 下载慢的整轨（评书 9MB+）先亮播放条显示「正在准备」，避免界面空白 */
  preload?: boolean
  /** 下载失败时降级回的直播流地址；不传则显示失败态 */
  fallbackUrl?: string
}

/** 下载一段音频短链到本地后播放；下载细节在业务层内部消化，调用方只给地址和选项。 */
export function playDownloadedMedia(
  downloadUrl: string,
  title: string,
  opts?: DownloadedMediaOptions
): void {
  const playOpts = opts?.loop != null ? { loop: opts.loop } : undefined
  if (opts?.preload) preloadMusic(title)
  const t0 = Date.now()
  // 【2026-11-28】加载慢安抚：短链转封装(B站 fMP4→ADTS)实测要 12 秒，超过 8 秒还没
  // 下载完就播本地 mp3"还在加载，请稍候"——安抚用户不是卡死，纯声音、不堆界面文字。
  // 成功/失败都清计时器，避免多首歌叠加提示。失败提示由 useAssistant 的 musicError watch 统一播。
  const SLOW_MS = 8000
  const slowTimer = setTimeout(() => {
    console.info(`[mediaDownload] 加载慢 title=${title} elapsed=${Date.now() - t0}ms`)
    playPromptCue('mediaLoading')
  }, SLOW_MS)
  const clearSlow = (): void => { clearTimeout(slowTimer) }

  uni.downloadFile({
    url: downloadUrl,
    success: (r) => {
      clearSlow()
      const ms = Date.now() - t0
      if (r.statusCode === 200 && r.tempFilePath) {
        console.info(`[mediaDownload] 成功 title=${title} status=${r.statusCode} ms=${ms} size=${r.tempFilePath.length}`)
        playMusic(r.tempFilePath, title, playOpts)
        return
      }
      const why = `下载失败(status=${r.statusCode}, 无文件=${!r.tempFilePath}, ${ms}ms)`
      console.warn(`[mediaDownload] ${why}`)
      musicState.musicErrorDetail.value = why
      if (opts?.fallbackUrl) playMusic(opts.fallbackUrl, title, playOpts)
      else musicState.musicError.value = true
    },
    fail: (err) => {
      clearSlow()
      const ms = Date.now() - t0
      const why = `下载失败(${err?.errMsg ?? '网络错误'}, ${ms}ms)`
      console.warn(`[mediaDownload] ${why}`)
      musicState.musicErrorDetail.value = why
      if (opts?.fallbackUrl) playMusic(opts.fallbackUrl, title, playOpts)
      else musicState.musicError.value = true
    },
  })
}
