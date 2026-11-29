/**
 * 诗词/古文朗读文案（纯数据，不 import 网关 i18n.ts，避免循环依赖）。
 */
export const poemI18n = {
  'zh-CN': {
    prompt: () => '想背哪首？说个诗词名，比如「背诵滕王阁序」。',
    notFound: (title: string) => `暂时没找到《${title}》的诗词内容。`,
    playing: (_author: string | undefined, title: string) =>
      `正在准备为你播放：${title}，请稍等。`,
  },
  en: {
    prompt: () => 'Which poem would you like?',
    notFound: (title: string) => `Sorry, I couldn't find "${title}".`,
    playing: (_author: string | undefined, title: string) =>
      `Preparing to play: ${title}. Please hold on.`,
  },
}

export function pickPoemI18n(lang: string) {
  return lang.toLowerCase().startsWith('en') ? poemI18n.en : poemI18n['zh-CN']
}
