/**
 * 新闻播报 skill：识别「新闻/头条/发生了什么」→ 抓真实新闻视频、抽音轨走 media.play，
 * 多条列编号候选让用户语音选一条。业务全在本目录（detect/i18n/run/源）。
 *
 * 网关编排层只按 priority 把话递给 onDirectCommand，不含新闻业务。
 * 源可替换：newsVideoSource 由构造注入（换源/测试桩不改本 skill 代码）。
 * 跨域能力（dash 预热/短链/口播/下发）经 SkillContext 注入，不在这里实现。
 *
 * 跨轮状态（当前播哪批、第几条）放本 skill 闭包：选中的候选带 newsBvid，经 ctx.content.setCandidates
 * 挂给通用执行器；用户报号后执行器回调 playExternalVideo 回到这里抽音轨播放。
 */
import { detectNewsCommand, detectNewsNextCommand } from './detect'
import { parseSelection } from '../../content/selection'
import { bargeDiag } from '../../../diagLog'
import { pickNewsI18n } from './i18n'
import { createNewsVideoSource, cleanNewsTitle } from './news'
import type { NewsVideoSourceLike, NewsVideoCandidate } from './news'
import type { Skill, SkillContext, SkillModule } from '../types'

function makeNewsSkill(ctx: SkillContext, source: NewsVideoSourceLike): Skill {
  // 当前批次候选 + 正在播的下标（-1 未开始）；「下一条」据此接着切。
  // resolved: 预热时解析出的音频直链按 bvid 缓存——B站直链签名带时间戳，两次 resolveBvid
  // 拿到的 url 不同 → adtsKey 不同 → 预热的是 keyA、播放下发的是 keyB（未预热）→ 下载卡12秒。
  let playback: {
    items: NewsVideoCandidate[]
    index: number
    keyword: string | null
    resolved: Record<string, string>
  } | null = null

  const clearPlayback = () => { playback = null }

  /** 播放一条候选：抽音轨 → dash 短链 → media.play；标题只作展示不 TTS 合成。 */
  async function playVideo(c: { bvid?: string; title: string; cover?: string }): Promise<void> {
    const i = pickNewsI18n(ctx.lang)
    if (!c.bvid) return
    // 【2026-11-28】优先复用预热时缓存的直链：B站签名 url 两次解析不同 → adtsKey 不同 →
    // 预热 keyA、下发 keyB 导致下载卡 12 秒。缓存保证预热与下发用的是同一条 url/同一个 key。
    const cachedUrl = playback?.resolved[c.bvid]
    const video = cachedUrl
      ? { url: cachedUrl, title: c.title, cover: c.cover }
      : await source.resolveBvid({ bvid: c.bvid, title: c.title, cover: c.cover })
    if (!video?.url) {
      await ctx.speak(i.unavailable())
      return
    }
    if (playback && !cachedUrl) playback.resolved[c.bvid] = video.url
    const title = cleanNewsTitle(video.title) || c.title
    // 同步「正在播第几条」，后续「下一条」从这条往后切。
    if (playback) {
      const idx = playback.items.findIndex((it) => it.bvid === c.bvid)
      if (idx >= 0) playback.index = idx
    }
    // 后台预热转封装，不阻塞播放；短链 key 与预热一致。
    if (ctx.mediaTools) void ctx.mediaTools.ensureAdts(video.url).catch(() => undefined)
    // 确认句不 await，避免阻塞 media.play；全文不进助手框。
    void ctx.speak(i.playing(title))
    ctx.send({
      type: 'media.play',
      url: '',
      title,
      ...(video.cover ? { cover: video.cover } : {}),
      ...(ctx.mediaTools ? { audioPath: `music/s/${ctx.mediaTools.adtsKey(video.url)}.aac` } : {}),
      // 【2026-11-28】确认句 TTS 与媒体同启抢焦点：让媒体起播即压低给播报让路，
      // 播报结束前端 duckMusic(false) 恢复。与音乐 MediaPlaybackCapability 路径一致。
      duck: true,
    })
  }

  /** 新一轮新闻：抓候选；单条直接播，多条挂候选让用户选。 */
  async function runNews(keyword: string | null): Promise<void> {
    const i = pickNewsI18n(ctx.lang)
    clearPlayback() // 新一轮先清旧上下文，抓取失败不留过期列表
    try {
      const hits = await source.search(keyword)
      const candidates = hits.slice(0, 3)
      if (!candidates.length) {
        await ctx.speak(i.none(keyword ?? undefined))
        return
      }
      playback = { items: candidates, index: -1, keyword, resolved: {} }
      if (candidates.length === 1) {
        await playVideo(candidates[0])
        return
      }
      // 多条：挂候选（带 newsBvid，选中后走 playExternalVideo 而非点歌），与商品候选互斥。
      ctx.content?.setCandidates(
        candidates.map((c) => ({ title: c.title, newsBvid: c.bvid, newsCover: c.cover })),
        keyword ?? '',
      )
      ctx.content?.clearDeals()
      // 【2026-11-28】列候选后后台预热音轨：转封装(B站 fMP4→ADTS)实测要 12 秒，
      // 若等用户说"第一条"才开始，uni.downloadFile 会超时、播放器卡在"准备中"没声音。
      // 趁口播候选列表的十几秒后台提前转封装，用户选时文件已就绪、秒播。
      if (ctx.mediaTools) {
        for (const c of candidates) {
          void (async () => {
            try {
              const v = await source.resolveBvid({ bvid: c.bvid ?? '', title: c.title, cover: c.cover })
              if (v?.url) {
                // 缓存预热用的直链：选中时 playVideo 复用同一条 url → 同一个 adtsKey → 命中预热文件
                if (c.bvid && playback) playback.resolved[c.bvid] = v.url
                await ctx.mediaTools!.ensureAdts(v.url)
              }
            } catch { /* 预热失败不影响选中后的重试 */ }
          })()
        }
      }
      await ctx.speak(i.candidates(candidates.map((c) => c.title)) + i.chooseHint())
    } catch {
      await ctx.speak(i.unavailable())
    }
  }

  /** 播到下一条；播完如实告知并清上下文，引导重新抓一批（不静默循环）。 */
  async function playNext(): Promise<void> {
    if (!playback?.items.length) return
    const next = playback.index + 1
    if (next >= playback.items.length) {
      clearPlayback()
      await ctx.speak(pickNewsI18n(ctx.lang).noMore())
      return
    }
    await playVideo(playback.items[next])
  }

  return {
    matchesIntent(text) {
      return detectNewsCommand(text) !== null
    },
    async onDirectCommand(text) {
      // 新闻播放中的「下一条」必须先于音乐指令：这句本身无新闻词，detectNewsCommand 命中不了。
      if (playback && detectNewsNextCommand(text)) {
        await playNext()
        return { consumed: true }
      }
      // 【2026-11-28】"第一条/第二条"选条：这句不含新闻词，detectNewsCommand 命中不了，
      // 旧版只能靠通用 content 候选链路（播报期 pb=true 时可能走不到）→ 用户选了却没播放新闻。
      // 这里在 skill 内直接解析刚列出的候选，命中就抽音轨播放，确定性消费。
      if (playback && playback.items.length > 1) {
        const cands = playback.items.map((c) => ({ title: c.title }))
        const idx = parseSelection(text, cands)
        // 【常驻诊断】新闻选条：看 playback 是否在、解析出第几条，定位"选了不播放"
        bargeDiag(`NEWS-SELECT text="${text}" playback=${!!playback} items=${playback.items.length} idx=${idx}`)
        if (idx !== null && idx >= 0 && idx < playback.items.length) {
          await playVideo(playback.items[idx])
          return { consumed: true }
        }
      } else if (playback) {
        bargeDiag(`NEWS-SELECT SKIP items=${playback.items.length} (需>1)`)
      }
      const cmd = detectNewsCommand(text)
      if (!cmd) return undefined
      // 没说具体话题（如「播放新闻」）：结合长期记忆偏好搜，列候选让用户选；
      // 偏好搜不到就用 null keyword 走原有兜底（全量新闻/如实告知），不硬编内容。
      let keyword = cmd.keyword
      if (!keyword && ctx.getPreferenceKeywords) {
        const prefs = await ctx.getPreferenceKeywords()
        keyword = prefs.find((p) => p.length >= 2) ?? null
      }
      await runNews(keyword)
      return { consumed: true }
    },
    async playExternalVideo(c) {
      if (!c.bvid) return false
      await playVideo(c)
      return true
    },
    onMediaStop() {
      clearPlayback()
    },
    onSessionReset(reason) {
      if (reason === 'end' || reason === 'start') clearPlayback()
    },
  }
}

/** 工厂：默认用内置 B 站新闻源；换源/测试桩传 source 即可，detect/run/i18n 不变。 */
export function createNewsSkill(source?: NewsVideoSourceLike): SkillModule {
  return {
    id: 'news',
    name: '新闻播报',
    priority: 32, // 原顺序：天气(30)之后、百科(33)/诗词(35)/音乐(40)之前；play 正则含裸「播放」须在音乐前
    description: () => '',
    create: (ctx) => makeNewsSkill(ctx, source ?? createNewsVideoSource()),
  }
}

export const newsSkill: SkillModule = createNewsSkill()

export type { NewsVideoSourceLike, NewsVideoCandidate }
