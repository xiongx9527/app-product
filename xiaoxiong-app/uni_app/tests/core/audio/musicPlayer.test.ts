import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DUCK_LEVEL, DUCK_LEVEL_PERCENT } from '@/core/config/constants'

// duck 音量取决于默认档位（medium=35%），用常量算期望值避免硬编码
const DUCK_FACTOR = DUCK_LEVEL_PERCENT[DEFAULT_DUCK_LEVEL] / 100

/**
 * 用假 InnerAudioContext 验证播放器与 uni 的接线：
 * 进度回调、时长识别、seek 与停止后的状态复位。
 *
 * 关键点：H5 的 onTimeUpdate / onCanplay 回调**不带参数**（uni-h5 直接 callback()），
 * 播放器必须从 context 的 currentTime / duration getter 读，假实现照此模拟。
 */

class FakeAudioContext {
  src = ''
  loop = false
  volume = 1
  duration = 0
  currentTime = 0
  seeked: number | null = null
  private handlers = new Map<string, Array<() => void>>()

  onPlay(cb: () => void): void {
    this.on('play', cb)
  }
  onStop(cb: () => void): void {
    this.on('stop', cb)
  }
  onEnded(cb: () => void): void {
    this.on('ended', cb)
  }
  onError(cb: () => void): void {
    this.on('error', cb)
  }
  onPause(cb: () => void): void {
    this.on('pause', cb)
  }
  onTimeUpdate(cb: () => void): void {
    this.on('timeupdate', cb)
  }
  onSeeked(cb: () => void): void {
    this.on('seeked', cb)
  }
  onCanplay(cb: () => void): void {
    this.on('canplay', cb)
  }
  play(): void {
    this.emit('play')
  }
  pause(): void {
    this.emit('pause')
  }
  stop(): void {
    this.emit('stop')
  }
  seek(seconds: number): void {
    this.seeked = seconds
    this.currentTime = seconds
    this.emit('seeked')
  }

  /** 模拟播放推进：先更新元素属性，再触发不带参数的回调 */
  tick(currentTime: number, duration: number): void {
    this.currentTime = currentTime
    this.duration = duration
    this.emit('timeupdate')
  }

  emit(name: string): void {
    for (const cb of this.handlers.get(name) ?? []) cb()
  }

  /** 模拟带错误码的 onError（如 iOS -5 MediaError 加载时序误报） */
  emitError(err: { errCode?: number; errMsg?: string }): void {
    for (const cb of this.handlers.get('error') ?? []) (cb as (e: typeof err) => void)(err)
  }

  private on(name: string, cb: () => void): void {
    const list = this.handlers.get(name) ?? []
    list.push(cb)
    this.handlers.set(name, list)
  }
}

let fake: FakeAudioContext
let player: typeof import('../../../src/core/audio/musicPlayer')

beforeEach(async () => {
  vi.resetModules()
  fake = new FakeAudioContext()
  ;(globalThis as { uni?: unknown }).uni = { createInnerAudioContext: () => fake }
  player = await import('../../../src/core/audio/musicPlayer')
})

describe('musicPlayer 进度与时长', () => {
  it('开始播放：写入地址并清零进度', () => {
    player.playMusic('https://ice6.somafm.com/groovesalad-128-mp3', 'Groove Salad')
    expect(fake.src).toContain('groovesalad')
    expect(player.musicState.playing.value).toBe(true)
    expect(player.musicState.title.value).toBe('Groove Salad')
    expect(player.musicState.currentTime.value).toBe(0)
    expect(player.musicState.duration.value).toBe(0)
    expect(player.musicState.live.value).toBe(false)
  })

  it('timeupdate 不带参数也能从 context 读到已播时间与总时长', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.tick(30, 180)
    expect(player.musicState.currentTime.value).toBe(30)
    expect(player.musicState.duration.value).toBe(180)
    expect(player.musicState.live.value).toBe(false)
  })

  it('播放推进时进度持续更新', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.tick(1.5, 60)
    expect(player.musicState.currentTime.value).toBeCloseTo(1.5)
    fake.tick(3.9, 60)
    expect(player.musicState.currentTime.value).toBeCloseTo(3.9)
  })

  it('canplay 拿不到总时长时判定为直播', () => {
    player.playMusic('https://ice6.somafm.com/lush-128-mp3', 'Lush')
    fake.duration = Number.POSITIVE_INFINITY
    fake.emit('canplay')
    expect(player.musicState.live.value).toBe(true)
    expect(player.musicState.duration.value).toBe(0)
  })

  it('canplay 有总时长时按歌曲处理', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.duration = 240
    fake.emit('canplay')
    expect(player.musicState.live.value).toBe(false)
    expect(player.musicState.duration.value).toBe(240)
  })

  it('seek 会下发到播放器，并由 seeked 回读真实位置', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.tick(0, 200)
    player.seekMusic(60)
    expect(fake.seeked).toBe(60)
    expect(player.musicState.currentTime.value).toBe(60)
  })

  it('seek 被平台拒绝时，下一次 timeupdate 会纠正显示', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.tick(0, 200)
    player.seekMusic(60)
    // 平台不支持拖动：真实位置仍在 0 附近
    fake.tick(0.8, 200)
    expect(player.musicState.currentTime.value).toBeCloseTo(0.8)
  })

  it('非法 seek 位置不下发', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.seekMusic(Number.NaN)
    player.seekMusic(-5)
    expect(fake.seeked).toBeNull()
  })

  it('停止后进度与时长复位', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.tick(90, 200)
    player.stopMusic()
    expect(player.musicState.playing.value).toBe(false)
    expect(player.musicState.currentTime.value).toBe(0)
    expect(player.musicState.duration.value).toBe(0)
    expect(player.musicState.live.value).toBe(false)
  })

  it('TTS 播报时压低音量，播完恢复', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.duckMusic(true)
    expect(fake.volume).toBeCloseTo(0.5 * DUCK_FACTOR)
    player.duckMusic(false)
    expect(fake.volume).toBe(0.5)
  })

  // 【2026-11-28 BUG1】提示音 duck restore 不应解除 TTS 播报本该保持的 duck
  it('TTS duck 期间提示音 duck 恢复后，媒体仍保持压低', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.duckMusic(true)              // TTS 播报：压低
    player.duckCue(true)                // 播报中提示音：也压低（同源不叠加）
    player.duckCue(false)               // 提示音结束：只解除 cue 来源
    expect(fake.volume).toBeCloseTo(0.5 * DUCK_FACTOR) // TTS 来源仍在 → 仍压低
    player.duckMusic(false)             // TTS 结束：才真正恢复
    expect(fake.volume).toBe(0.5)
  })

  it('提示音 duck 期间 TTS 恢复不解除提示音的 duck', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.duckCue(true)
    player.duckMusic(false)             // 无 TTS duck，解除不应影响 cue
    expect(fake.volume).toBeCloseTo(0.5 * DUCK_FACTOR)
    player.duckCue(false)
    expect(fake.volume).toBe(0.5)
  })

  // 【2026-11-28 BUG2】stopMusic 复位 duck，下一首不被残留状态压低
  it('duck 状态下 stopMusic 后重播，音量不被残留 duck 压低', () => {
    player.playMusic('https://x/a.mp3', 'A')
    player.duckMusic(true)
    expect(fake.volume).toBeCloseTo(0.5 * DUCK_FACTOR)
    player.stopMusic()
    player.playMusic('https://x/b.mp3', 'B')
    expect(fake.volume).toBe(0.5) // 残留 duck 已复位
  })

  // 【2026-11-28 iOS volume 时机】resume 前重写音量
  it('resume 前按当前 duck 状态重写音量', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.duckMusic(true)
    player.pauseMusic()
    player.duckMusic(false)
    player.resumeMusic()
    expect(fake.volume).toBe(0.5) // resume 时按最新（未 duck）状态重写
  })

  it('setMusicVolume：写入 0–1 的音量', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.setMusicVolume(0.5)
    expect(fake.volume).toBe(0.5)
    expect(player.musicState.musicVolume.value).toBe(0.5)
  })

  it('setMusicVolume：超出范围收敛到 [0,1]', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.setMusicVolume(2)
    expect(fake.volume).toBe(1)
    player.setMusicVolume(-1)
    expect(fake.volume).toBe(0)
  })

  it('setMusicVolume 与压低叠加：用户音量 × 压低系数', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.setMusicVolume(0.5)
    player.duckMusic(true)
    expect(fake.volume).toBeCloseTo(0.5 * DUCK_FACTOR)
    player.duckMusic(false)
    expect(fake.volume).toBe(0.5)
  })

  it('暂停：标记 paused，不再推进进度，但保持 playing', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.tick(10, 200)
    player.pauseMusic()
    expect(player.musicState.paused.value).toBe(true)
    expect(player.musicState.playing.value).toBe(true)
    expect(fake.currentTime).toBe(10)
    // 暂停后时间推进不再更新（播放器已 pause）
    expect(player.musicState.currentTime.value).toBe(10)
  })

  it('恢复：清除 paused 状态', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.pauseMusic()
    expect(player.musicState.paused.value).toBe(true)
    player.resumeMusic()
    expect(player.musicState.paused.value).toBe(false)
  })

  it('错误：播放失败时置 musicError 并停止', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    expect(player.musicState.musicError.value).toBe(false)
    fake.emit('error')
    expect(player.musicState.musicError.value).toBe(true)
    expect(player.musicState.playing.value).toBe(false)
  })

  it('iOS -5 加载时序误报：已 onPlay 后忽略，不提前报失败', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.emit('play') // 模拟 onPlay 已触发（资源其实能播）
    fake.emitError({ errCode: -5, errMsg: 'MediaError' })
    expect(player.musicState.musicError.value).toBe(false)
    expect(player.musicState.playing.value).toBe(true)
  })

  it('iOS -5 先于 onPlay 到达（真机时序）：挂起后 onPlay 到达则吞掉误报', () => {
    vi.useFakeTimers()
    try {
      player.playMusic('https://x/song.mp3', '歌曲')
      fake.emitError({ errCode: '-5', errMsg: 'MediaError' }) // iOS errCode 可能是字符串
      // 挂起窗口内不立即报失败
      expect(player.musicState.musicError.value).toBe(false)
      fake.emit('play') // 随后 onPlay 到达，证明能播
      vi.advanceTimersByTime(1200)
      expect(player.musicState.musicError.value).toBe(false)
      expect(player.musicState.playing.value).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('iOS -5 挂起后一直无 onPlay：超时才判真失败', () => {
    vi.useFakeTimers()
    try {
      player.playMusic('https://x/song.mp3', '歌曲')
      fake.emitError({ errCode: -5, errMsg: 'MediaError' })
      expect(player.musicState.musicError.value).toBe(false) // 先挂起
      vi.advanceTimersByTime(1200)
      expect(player.musicState.musicError.value).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('重新播放会清除上一次的错误标记', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.emit('error')
    player.playMusic('https://x/other.mp3', '另一首')
    expect(player.musicState.musicError.value).toBe(false)
    expect(player.musicState.playing.value).toBe(true)
  })

  it('播放失败时音乐条仍可见（visible 保持 true），便于展示歌名与失败提示', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    expect(player.musicState.visible.value).toBe(true)
    fake.emit('error')
    expect(player.musicState.visible.value).toBe(true)
    expect(player.musicState.musicError.value).toBe(true)
    expect(player.musicState.playing.value).toBe(false)
  })

  it('停止后音乐条隐藏', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    expect(player.musicState.visible.value).toBe(true)
    player.stopMusic()
    expect(player.musicState.visible.value).toBe(false)
  })
})

describe('musicPlayer 单曲循环与播完态', () => {
  it('不循环（缺省 loop）：播完进入「已播完」态，playing/paused 复位', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    expect(player.musicState.ended.value).toBe(false)
    fake.emit('ended')
    expect(player.musicState.playing.value).toBe(false)
    expect(player.musicState.paused.value).toBe(false)
    expect(player.musicState.ended.value).toBe(true)
    // 播完态下「暂停」按钮应表现为可「继续播放」（UI 据此切图标）
    expect(player.musicState.ended.value).toBe(true)
  })

  it('loop=N：会重播 N-1 次，第 N 次播完才进入「已播完」', () => {
    player.playMusic('https://x/song.mp3', '歌曲', { loop: 3 })
    expect(player.musicState.loopRemaining.value).toBe(2)
    // 第 1 遍播完 → 重播，loopRemaining 递减
    fake.emit('ended')
    expect(player.musicState.playing.value).toBe(true)
    expect(player.musicState.ended.value).toBe(false)
    expect(player.musicState.loopRemaining.value).toBe(1)
    // 第 2 遍播完 → 再重播
    fake.emit('ended')
    expect(player.musicState.playing.value).toBe(true)
    expect(player.musicState.loopRemaining.value).toBe(0)
    // 第 3 遍播完 → 进入「已播完」
    fake.emit('ended')
    expect(player.musicState.playing.value).toBe(false)
    expect(player.musicState.ended.value).toBe(true)
  })

  it('loop=1 与不合法值按「不循环」处理：播完即「已播完」', () => {
    player.playMusic('https://x/song.mp3', '歌曲', { loop: 1 })
    expect(player.musicState.loopRemaining.value).toBe(0)
    fake.emit('ended')
    expect(player.musicState.ended.value).toBe(true)
    expect(player.musicState.playing.value).toBe(false)
  })

  it('replayMusic：已播完后从头重播一遍（loop 归零，ended 复位）', () => {
    player.playMusic('https://x/first.mp3', '第一首')
    fake.emit('ended')
    expect(player.musicState.ended.value).toBe(true)
    player.replayMusic()
    expect(player.musicState.ended.value).toBe(false)
    expect(player.musicState.playing.value).toBe(true)
    expect(player.musicState.loopRemaining.value).toBe(0)
    expect(fake.src).toContain('first.mp3')
  })

  it('循环按钮 cycleLoop：依次切换 3→5→10→∞→关，默认首次 3 次', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.cycleLoop() // 关 → 默认 3 次（剩余 2）
    expect(player.musicState.loopRemaining.value).toBe(2)
    player.cycleLoop() // → 5 次（剩余 4）
    expect(player.musicState.loopRemaining.value).toBe(4)
    player.cycleLoop() // → 10 次（剩余 9）
    expect(player.musicState.loopRemaining.value).toBe(9)
    player.cycleLoop() // → 无限（Infinity）
    expect(player.musicState.loopRemaining.value).toBe(Number.POSITIVE_INFINITY)
    player.cycleLoop() // → 关（剩余 0）
    expect(player.musicState.loopRemaining.value).toBe(0)
  })

  it('循环 3 次：共播 3 遍，第 3 遍播完才进入「已播完」', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    player.cycleLoop() // 默认 3 次，剩余 2
    expect(player.musicState.loopRemaining.value).toBe(2)
    fake.emit('ended') // 第 1 遍结束 → 重播，剩余 1
    expect(player.musicState.playing.value).toBe(true)
    expect(player.musicState.ended.value).toBe(false)
    expect(player.musicState.loopRemaining.value).toBe(1)
    fake.emit('ended') // 第 2 遍结束 → 重播，剩余 0
    expect(player.musicState.loopRemaining.value).toBe(0)
    fake.emit('ended') // 第 3 遍结束 → 已播完
    expect(player.musicState.playing.value).toBe(false)
    expect(player.musicState.ended.value).toBe(true)
  })

  it('无限循环：永不进入「已播完」', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    // 关 → 3 → 5 → 10 → ∞：连点 4 次
    player.cycleLoop()
    player.cycleLoop()
    player.cycleLoop()
    player.cycleLoop()
    expect(player.musicState.loopRemaining.value).toBe(Number.POSITIVE_INFINITY)
    fake.emit('ended')
    expect(player.musicState.playing.value).toBe(true)
    expect(player.musicState.ended.value).toBe(false)
    fake.emit('ended')
    expect(player.musicState.ended.value).toBe(false)
  })

  it('循环按钮：已播完态开启会立即从头重播', () => {
    player.playMusic('https://x/song.mp3', '歌曲')
    fake.emit('ended')
    expect(player.musicState.ended.value).toBe(true)
    player.cycleLoop() // 默认 3 次，剩余 2
    expect(player.musicState.ended.value).toBe(false)
    expect(player.musicState.playing.value).toBe(true)
    expect(player.musicState.loopRemaining.value).toBe(2)
    expect(fake.seeked).toBe(0)
  })

  it('新下发 media.play（playMusic）会重置循环开关', () => {
    player.playMusic('https://x/a.mp3', 'A')
    player.cycleLoop() // 默认 3 次，剩余 2
    expect(player.musicState.loopRemaining.value).toBe(2)
    player.playMusic('https://x/b.mp3', 'B')
    expect(player.musicState.loopRemaining.value).toBe(0)
  })
})

describe('musicPlayer 播放幂等（歌曲重复回归）', () => {
  it('同一首歌正在播时，重复 playMusic 不会重头再放一遍', () => {
    // 统计真正「开始播放」的次数：play() 被调用即代表一次起播
    let playCount = 0
    const origPlay = fake.play.bind(fake)
    fake.play = () => {
      playCount += 1
      origPlay()
    }
    player.playMusic('https://x/same.mp3', '同一首')
    fake.emit('canplay') // iOS 资源加载完成后才真正 play()
    player.playMusic('https://x/same.mp3', '同一首') // 网关重武装/重连可能再次下发同一首
    player.playMusic('https://x/same.mp3', '同一首')

    // 只应真正播放一次，而非每收到一次就 stop+play 重头放（否则听感「放两遍」）
    expect(playCount).toBe(1)
    expect(player.musicState.playing.value).toBe(true)
  })

  it('换一首不同地址的歌仍会正常播放', () => {
    let playCount = 0
    const origPlay = fake.play.bind(fake)
    fake.play = () => {
      playCount += 1
      origPlay()
    }
    player.playMusic('https://x/a.mp3', 'A')
    fake.emit('canplay')
    player.playMusic('https://x/b.mp3', 'B')
    fake.emit('canplay')

    expect(playCount).toBe(2)
    expect(player.musicState.url.value).toBe('https://x/b.mp3')
  })

  it('同一首歌自然播完后（ended）再播算重播，允许重新播放', () => {
    let playCount = 0
    const origPlay = fake.play.bind(fake)
    fake.play = () => {
      playCount += 1
      origPlay()
    }
    player.playMusic('https://x/same.mp3', '同一首')
    fake.emit('canplay')
    const first = playCount
    fake.emit('ended') // 模拟自然播完
    player.playMusic('https://x/same.mp3', '同一首')
    fake.emit('canplay')

    expect(playCount).toBe(first + 1)
  })
})
