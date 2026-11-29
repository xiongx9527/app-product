import { Agent } from '@agentscope-ai/agentscope/agent'
import type { ChatModelBase } from '@agentscope-ai/agentscope/model'
import { ReasoningChatModel } from './reasoningChatModel'
import { UserMsg } from '@agentscope-ai/agentscope/message'
import { EventType } from '@agentscope-ai/agentscope/event'
import { messages } from '../i18n'
import { bargeDiag } from '../diagLog'
import { getCredentialByType, getGlobalApiKey } from './credentialStore'
import { toolPrefix, injectCredential, injectGlobalApiKey } from './toolCredential'
import {
  parseToken, setMcpToken, getMcpTokenStyled, markTokenSuccess,
  isTokenExpired, isTokenFormatError, bumpFailStreak,
} from './mcpTokenCache'
import { enhanceToolDescriptions } from './toolDescEnhancer'
import { parseReportFromToolResult } from './reportParser'
import type { DetailContext, Lang, McpServerConfig, ReportPayload } from '../protocol'
import type { LlmConfig } from '../config'
import { createToolkit, registerMcpServers, type LocationProvider, type MemoryStore, type McpClientHandle, type RequestLocation } from './tools'
import type { AutoLearnEngine } from './autoLearn'
import { ChannelSplitter } from './channelSplitter'
import { createMemoryExtractor, type ExtractedMemory, type MemoryExtractor } from './memory'
import type { MemoryEntry } from './dataService'

/**
 * MCP session 失效判据（2026-11-28）。真机铁证：服务端重启/会话过期后，工具调用报
 * `McpError: MCP error -32000: Connection closed` / `Session not found`，本轮问数直接失败。
 * 定时探活最多 30s 延迟，撞上失效窗口就白说——故工具调用失败时即时判据+重连重试。
 */
function isMcpSessionError(text: string): boolean {
  const low = (text ?? '').toLowerCase()
  return ['session not found', 'connection closed', 'mcp error -32000', 'session expired',
    'session id', 'mcp error -32600'].some((k) => low.includes(k))
}

/**
 * 问数工具 ID 参数规范化（2026-11-26）。真机铁证：LLM 有时把 mcp_start 返回的整个对象
 * 塞进 mcp_question 的 chat_id（"[object Object]"），后端 longArgOrNull 用 Long.parseLong
 * 解析失败 → "无效的 ID 参数" → 反复刷新 token 重试十几次才出报表。这里在调用前把对象里的
 * 真实 id 提取出来（兼容 chat_id/id/datasource_id 字段），科学计数法转整数字符串。
 * 只处理问数类工具的 ID 字段，其它工具不动。
 */
function normalizeQuestionIds(toolName: string, input: Record<string, unknown>): boolean {
  if (!/mcp_question$|question_answer$|mcp_start$/.test(toolName)) return false
  const idKeys = ['chat_id', 'datasource_id', 'custom_model', 'oid']
  let changed = false
  for (const key of idKeys) {
    const v = input[key]
    if (v == null) continue
    if (typeof v === 'object' && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>
      // 对象 → 提取真实 id（常见形态：{chat_id:123} / {id:123} / 整个 mcp_start 响应）
      const extracted = obj[key] ?? obj.id ?? obj.chat_id ?? obj.datasource_id
      if (typeof extracted === 'number' || (typeof extracted === 'string' && extracted.trim())) {
        input[key] = extracted
        changed = true
      } else {
        delete input[key] // 提取不出有效 id：删掉让后端按缺省逻辑建会话，比传对象强
        changed = true
      }
    } else if (typeof v === 'string' && /^-?\d+(\.\d+)?e[+-]?\d+$/i.test(v.trim())) {
      input[key] = String(Math.round(Number(v)))
      changed = true
    }
  }
  return changed
}

/** 对话智能体服务：按语言本地化系统提示，流式回传文本增量。 */
export interface AgentService {
  reply(
    userText: string,
    onDelta: (delta: string) => void,
    onThinking?: (delta: string) => void
  ): Promise<string>
  /** 自动记忆抽取：从最近几句用户原话里抽取可长期记住的事实（开关关闭 / 离线模型时返回空）。 */
  extractMemories(history: string[], existing: MemoryEntry[]): Promise<ExtractedMemory[]>
  /** 自动记忆合并（摘要）：把当前全部记忆合并去重成更精炼的集合。 */
  consolidateMemories(existing: MemoryEntry[]): Promise<ExtractedMemory[]>
  /** 已连上的 MCP 客户端句柄：供会话结束时关闭 stdio 子进程等资源。 */
  mcpClients: McpClientHandle[]
  /** 关闭所有已连上的 MCP 客户端（stdio 子进程 / 网络连接），忽略单个关闭错误。 */
  closeMcp(): Promise<void>
}

/** 按配置构造真实的 LLM 模型实例（AgentScope 提供的各厂商实现）。 */
function createModel(cfg: LlmConfig, stream = true): ChatModelBase {
  const { provider, baseUrl, model, apiKey, params } = cfg
  switch (provider) {
    case 'builtin':
      // 内置：本地 AI 服务的 OpenAI 兼容层（/llm/v1 纯转发到任意上游），统一走 OpenAI 兼容接口。
      // 用 ReasoningChatModel（OpenAIChatModel 子类）：9529 把各厂商思考统一成 delta.reasoning_content，
      // 父类 OpenAIChatModel 不读该字段会丢掉思考块（思考框永远不显示），子类补上。
      // 本地服务不校验 key，apiKey 为空时用占位符，避免 OpenAI SDK 在构造时因缺凭证抛错拖垮进程。
      return new ReasoningChatModel({
        modelName: model,
        apiKey: apiKey || 'builtin-local',
        baseURL: baseUrl || undefined,
        stream,
        presetGenParams: params,
      })
    case 'dashscope':
      // 走 OpenAI 兼容层并显式带上 baseURL：这样用户填的「服务地址」（如自建 MAAS 实例
      // https://llm-xxx.maas.aliyuncs.com）才会真正被用上。DashScopeChatModel 不带 baseURL
      // 参数，只会打阿里云云端、无视用户配置，导致自定义端点（MAAS）「模型异常」。
      // 阿里云兼容模式与通用 OpenAI 兼容，OpenAIChatModel + baseURL 对云端 / 自定义端点一致生效。
      // 同样用 ReasoningChatModel 以兼容自定义端点返回的 reasoning_content。
      return new ReasoningChatModel({ modelName: model, apiKey, baseURL: baseUrl || undefined, stream, presetGenParams: params })
    default:
      throw new Error(`不支持的 LLM 提供方：${provider as string}`)
  }
}

export async function createAgentService(
  config: { llm: LlmConfig; timeZone?: string },
  lang: Lang,
  locationProvider: LocationProvider = () => null,
  memoryStore?: MemoryStore,
  memoryContext?: string,
  requestLocation?: RequestLocation,
  getNowPlaying?: () => { title: string; artist?: string; contentType?: string } | null,
  /** 自动记忆（自动抽取）开关：透传给 createToolkit，控制助手是否主动沉淀长期记忆。 */
  autoMemory?: boolean,
  /** MCP 服务器列表：客户端设置页下发，网关据此连上并把其工具注册进助手工具箱。 */
  mcpServers: McpServerConfig[] = [],
  /** MCP 连接失败重试次数（0=不重试，缺省 2）：公网偶发 fetch failed 时自动重连。 */
  mcpRetryCount = 2,
  /** MCP session 定时探活间隔（毫秒，缺省 30s）：服务端重启后 session 失效自动重连。 */
  mcpSessionCheckMs = 30000,
  /** 通用自动学习引擎：有则注册 learn_correction 工具并包装所有工具（agent 只依赖此抽象）。 */
  autoLearnEngine?: AutoLearnEngine,
  /** skill 注入的提示词片段：拼进 baseSysPrompt（必须在 refreshNowPlaying 之前），缺省空。 */
  promptAddon: string = '',
  /** 当前打开的详情上下文：每轮 reply 前读最新值拼进 systemPrompt，供 LLM 介绍/围绕商品聊天。 */
  getDetailContext?: () => DetailContext | null,
  /** 报表下发回调：问数工具结果解析成 media.report 后由会话层下发客户端（与商品详情体系独立）。 */
  onReport?: (payload: ReportPayload) => void
): Promise<AgentService> {
  if (config.llm.provider === 'stub') return new StubAgentService()
  const model = createModel(config.llm)
  // 自动记忆抽取/合并引擎：复用同一套 createModel 构造独立模型实例，按开关在会话层触发。
  // 离线（stub）模型已在 createMemoryExtractor 内部短路返回空，这里直接构造即可。
  const memoryAuto: MemoryExtractor = createMemoryExtractor(lang, config.llm, createModel)
  const m = messages(lang)
  // 把该设备已记住的内容拼进系统提示（memoryContext 由会话层按 deviceId 加载并格式化），
  // 让助手在唤醒后自然参考用户习惯，而不是每次都从零开始问。无记忆时为空串，不影响原提示。
  // skill 提示词片段拼进 baseSysPrompt：refreshNowPlaying 每轮都从它重建 _sysPrompt，
  // 若只在构造时另加会被抹掉。片段之间用换行分隔，空片段不产生多余空白。
  const addon = promptAddon.trim()
  const baseSysPrompt = m.systemPrompt + (addon ? `\n${addon}` : '') + (memoryContext ?? '')
  // 工具箱先同步建好（保持 createToolkit 同步签名，4 个工具单测直接调用它）。
  // MCP 连接放后台、不 await：公网（花生壳）+ 移动网络下 initialize 往返可能 1-2s，
  // 同步等会把唤醒卡住；Agent 每轮 reply 都从 toolkit.getJSONSchemas() 重新取工具，
  // 后台注册完成后下一轮即生效（首轮可能还没有 MCP 工具，可接受）。
  const toolkit = createToolkit(lang, locationProvider, memoryStore, requestLocation, autoMemory ?? false, autoLearnEngine)
  const mcpClients: McpClientHandle[] = []
  /** 【2026-11-27】MCP session 定时探活定时器：服务端（19529）重启后 session 全丢，
   *  stateful 客户端持旧 id 调用会报 -32600 Session not found、问数全挂。定期列一次工具
   *  探活，失效就 close+connect 重建 session（同一 client 实例，工具引用不变），
   *  用户无需重启 App。间隔来自设置页，缺省 30s。 */
  let mcpSessionTimer: ReturnType<typeof setTimeout> | null = null
  let mcpProbing = false
  let mcpSessionStopped = false
  /** 工具描述增强：对存在 access_token 工具的服务，补一句「先调 access_token 拿 token」。
   *  初始注册与自愈重注册后都要跑（新增工具也要拿到凭据引导）。 */
  const applyToolEnhancement = (): void => {
    const enhanced = enhanceToolDescriptions((toolkit as unknown as { tools: Array<{ name?: string; description?: string; inputSchema?: unknown }> }).tools ?? [])
    if (enhanced.length) bargeDiag(`TOOL-DESC enhanced n=${enhanced.length}`)
  }

  const mcpReady = registerMcpServers(toolkit, mcpServers, mcpRetryCount)
    .then((clients) => {
      mcpClients.push(...clients)
      applyToolEnhancement()
      // 启动 session 定时探活（间隔来自设置页，非法值已被上游收敛；0/极小值不启动）
      const baseInterval = Number.isFinite(mcpSessionCheckMs) && mcpSessionCheckMs >= 5000
        ? mcpSessionCheckMs : 30000
      if (clients.length) {
        // 递归 setTimeout（而非固定 setInterval）：连续失败时下次间隔翻倍，成功恢复基础间隔。
        // 「失败越多等得越久」避免服务端长期不可用时高频空转；成功一次立刻恢复正常节奏。
        let consecutiveFail = 0
        const schedule = (delay: number) => {
          if (mcpSessionStopped) return
          mcpSessionTimer = setTimeout(async () => {
            if (mcpProbing) { schedule(delay); return }
            mcpProbing = true
            let roundFailed = false
            try {
              for (const c of mcpClients) {
                const ok = await c.probe()
                if (!ok) {
                  bargeDiag(`MCP-SESSION-EXPIRED name=${c.name} -> reconnect`)
                  try {
                    await c.reconnect()
                    bargeDiag(`MCP-SESSION-RECONNECTED name=${c.name}`)
                  } catch (e) {
                    roundFailed = true
                    bargeDiag(`MCP-SESSION-RECONNECT-FAIL name=${c.name} err=${(e as Error).message}`)
                  }
                }
              }
            } finally {
              mcpProbing = false
            }
            // 连续失败递增间隔（base×2^n，封顶 5min）；成功清零。
            if (roundFailed) consecutiveFail = Math.min(consecutiveFail + 1, 6)
            else consecutiveFail = 0
            const next = Math.min(baseInterval * 2 ** consecutiveFail, 300000)
            bargeDiag(`MCP-SESSION-NEXT interval=${next}ms consecutiveFail=${consecutiveFail}`)
            schedule(next)
          }, delay)
        }
        schedule(baseInterval)
        bargeDiag(`MCP-SESSION-CHECK-ARMED interval=${baseInterval}ms clients=${mcpClients.length}`)
      }
    })
    .catch((e) => bargeDiag(`MCP-REGISTER error err=${(e as Error).message}`))

  // 【工具自愈·根治 MCP 工具偶发缺失】真机铁证：某轮 toolkit 里 MCP 工具为空，
  // LLM 看不到问数工具就不调、自己编「查询服务连不上」。原因未完全定位（可能长会话
  // reconnect 后工具引用失效），但可确定性兜底：每轮 reply 前若 MCP 工具数为 0 且配了
  // MCP server，就重新注册一遍。并发加锁避免重复注册导致工具堆积。
  let mcpHealing: Promise<void> | null = null
  const mcpToolCount = (): number =>
    toolkit.getJSONSchemas().reduce((n, s) => n + ((s.function?.name ?? '').includes('__') ? 1 : 0), 0)
  const healMcpTools = async (): Promise<void> => {
    if (mcpToolCount() > 0 || mcpServers.length === 0) return
    if (mcpHealing) { await mcpHealing; return }
    mcpHealing = (async () => {
      try {
        bargeDiag(`MCP-HEAL start reason=mcp-tools-missing`)
        await mcpReady.catch(() => undefined)
        // 清掉可能残留的半死 MCP 工具（name 带 __ 且 type=mcp），避免重复
        const tk = toolkit as unknown as { tools: Array<{ name?: string; type?: string }> }
        tk.tools = tk.tools.filter((t) => !(t.type === 'mcp' && (t.name ?? '').includes('__')))
        const clients = await registerMcpServers(toolkit, mcpServers, mcpRetryCount)
        mcpClients.push(...clients)
        applyToolEnhancement()
        bargeDiag(`MCP-HEAL done tools=${mcpToolCount()} clients=${clients.length}`)
      } catch (e) {
        bargeDiag(`MCP-HEAL error err=${(e as Error).message}`)
      } finally {
        mcpHealing = null
      }
    })()
    await mcpHealing
  }

  // 【常驻诊断】记录每次工具调用（含 MCP 工具）：真机只能经 /api/diag/log 观测
  // 「LLM 到底有没有触发 MCP」。
  // 【凭据自动注入】工具名 `xxx__` 前缀 = 账号本 type（用户自定义，如 askdata）。
  // 调用时按前缀查账号本，把 username/password 或 apiKey 合并进 input（不覆盖 LLM 已填的值），
  // 让 Agent 不必知道密码也能取 token。对 LLM 透明：它只写其它参数。
  // 工具 schema 的字段表：按它过滤注入字段，避免 additionalProperties:false 的工具报错。
  // MCP 工具是后台注册的，schema 必须每次调用时现取（构造时快照会漏掉后注册的工具）。
  const schemaKeysOf = (toolName: string): string[] | undefined => {
    const schema = toolkit.getJSONSchemas().find((s) => (s.function?.name ?? '') === toolName)
    const props = schema?.function?.parameters?.properties
    return props ? Object.keys(props) : undefined
  }
  const origCallTool = toolkit.callToolFunction.bind(toolkit)
  toolkit.callToolFunction = async function* (toolCall: any) {
    const name = String(toolCall?.name ?? '')
    bargeDiag(`TOOL-CALL name=${name}`)
    const allowedKeys = schemaKeysOf(name)
    try {
      // 1) 系统级通用 API Key：所有工具都带（只塞 schema 里存在的字段）
      const globalKey = getGlobalApiKey()
      if (globalKey) {
        const r = injectGlobalApiKey(toolCall.input, globalKey, allowedKeys)
        toolCall.input = r.input
        if (r.injected) bargeDiag(`TOOL-APIKEY injected global fields=${r.fields.join(',')}`)
      }
      // 2) MCP 工具（xxx__ 前缀）：额外按 type 取账号本凭据注入
      const prefix = toolPrefix(name)
      if (prefix) {
        const cred = await getCredentialByType(prefix)
        // access_token 是凭据换取工具：schema 要求 username/password 必填，LLM 会自己编错密码，
        // 必须用账号本真相源强制覆盖（其它工具保持「不覆盖 LLM 已填值」的语义）。
        const isTokenTool = name.includes('__access_token')
        const result = injectCredential(toolCall.input, cred, allowedKeys, isTokenTool)
        toolCall.input = result.input
        if (result.injected) bargeDiag(`TOOL-CRED injected prefix=${prefix} force=${isTokenTool} fields=${result.fields.join(',')}`)
        else if (!cred) bargeDiag(`TOOL-CRED none prefix=${prefix}`)
        // 3) mcp_* 兼容工具带 token 参数：注入 access_token 工具换到并缓存的 token。
        //    token 由账号本账号动态换取（每个账号自己的权限），绕开中转层静态 token 问题。
        //    注：askdata 鉴权统一走 Java 侧 header（X-SQLBOT-TOKEN），工具入参不暴露 token。
        const cachedToken = getMcpTokenStyled(prefix)
        if (cachedToken && allowedKeys?.includes('token')) {
          let input: Record<string, unknown> = {}
          try { input = JSON.parse(toolCall.input || '{}') } catch { input = {} }
          if (!input.token) {
            input.token = cachedToken
            toolCall.input = JSON.stringify(input)
            bargeDiag(`TOOL-TOKEN injected prefix=${prefix}`)
          }
        }
        // 4) 问数 ID 参数规范化：LLM 偶发把整个 mcp_start 响应对象塞进 chat_id，
        //    导致后端 Long.parseLong 失败反复重试。提取真实 id 后立即落回 input。
        let idInput: Record<string, unknown> = {}
        try { idInput = JSON.parse(toolCall.input || '{}') } catch { idInput = {} }
        if (normalizeQuestionIds(name, idInput)) {
          toolCall.input = JSON.stringify(idInput)
          bargeDiag(`TOOL-ID-NORMALIZED name=${name} chat_id=${idInput.chat_id ?? ''} datasource_id=${idInput.datasource_id ?? ''}`)
        }
      }
    } catch (e) {
      bargeDiag(`TOOL-CRED error name=${name} err=${(e as Error).message}`)
    }
    // 【常驻诊断】记录工具返回结果（state + 文本前 200 字）：真机只能经 /api/diag/log 观测，
    // 「工具触发了但回答出了问题」时靠它区分是工具失败还是 LLM 没接住结果。
    // 关键：AgentScope 的 Agent._acting 用「生成器返回值」当工具最终结果（done 时读 value.content），
    // 只在循环里 yield 而不 return 会让它读到 undefined.content 抛 TypeError，
    // 表现为「工具明明执行成功、模型却再没有任何输出」（真机「查询周边」无回答的真凶）。
    // 因此手动迭代、透传底层返回值；并把中间 yield 全部收齐后再判断是否需要 token 重试——
    // 避免把鉴权失败的错误结果先 yield 给 LLM，再重试造成两次输出。
    const runTool = async (tc: any): Promise<{ last: any; chunks: any[] }> => {
      const chunks: any[] = []
      const g = origCallTool(tc)
      let final: any
      while (true) {
        const { value, done } = await g.next()
        if (done) { final = value ?? final; break }
        chunks.push(value)
      }
      return { last: final, chunks }
    }
    const resultText = (last: any): string => {
      try {
        const content = last?.content
        if (Array.isArray(content)) return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join(' ').slice(0, 200)
      } catch { /* ignore */ }
      return ''
    }
    let { last, chunks } = await runTool(toolCall)
    let text = resultText(last)

    // 【MCP session 失效即时重连·2026-11-28】工具调用撞上 Session not found / Connection closed
    // 时，不白说这一轮：立即重连所有 MCP client（幂等）并重试一次。定时探活最多 30s 延迟，
    // 撞上服务端重启窗口就会让本轮问数失败——这里即时兜底。
    if (last && isMcpSessionError(text) && mcpClients.length) {
      bargeDiag(`MCP-TOOL-SESSION-LOST name=${name} -> reconnect+retry probing=${mcpProbing}`)
      try {
        // 定时探活正在重连时不再并发 close+connect（避免连接状态竞争），等它完成即可。
        if (!mcpProbing) await Promise.all(mcpClients.map((c) => c.reconnect()))
        else {
          for (let i = 0; i < 20 && mcpProbing; i += 1) await new Promise((r) => setTimeout(r, 100))
        }
        const retried = await runTool(toolCall)
        if (!isMcpSessionError(resultText(retried.last))) {
          last = retried.last
          chunks = retried.chunks
          text = resultText(retried.last)
          bargeDiag(`MCP-TOOL-RETRY-OK name=${name}`)
        } else {
          bargeDiag(`MCP-TOOL-RETRY-FAIL name=${name} text="${resultText(retried.last).slice(0, 120)}"`)
        }
      } catch (e) {
        bargeDiag(`MCP-TOOL-RECONNECT-ERR name=${name} err=${(e as Error).message}`)
      }
    }

    // 【token 重试策略】仅 mcp_* 工具（prefix 存在、有 token 参数）且带账号本凭据：
    // - 401/token 失效 → 重新调 access_token 工具换 token（账号本账号密码），更新缓存后重试
    // - prefix/格式错误 → Bearer/裸 格式轮换；成功即标记写回缓存
    // - 兜底：bumpFailStreak 超过上限就跳过重试（避免死循环）
    const prefixForRetry = toolPrefix(name)
    const hasTokenArg = allowedKeys?.includes('token')
    const cred = prefixForRetry ? await getCredentialByType(prefixForRetry) : null
    if (last && prefixForRetry && hasTokenArg && cred
        && (isTokenExpired(text) || isTokenFormatError(text))
        && bumpFailStreak(prefixForRetry)) {
      const accessToolName = `${prefixForRetry}__access_token`
      let refreshed = false
      // 1) 先尝试重新调 access_token 工具换 token（用账号本凭据）
      try {
        const freshInput = injectCredential('{}', cred, undefined).input
        const fresh = await runTool({ name: accessToolName, input: freshInput })
        const freshToken = parseToken(resultText(fresh.last))
        if (freshToken) {
          setMcpToken(prefixForRetry, freshToken)
          refreshed = true
          bargeDiag(`TOOL-TOKEN refreshed prefix=${prefixForRetry}`)
        }
      } catch (e) {
        bargeDiag(`TOOL-TOKEN refresh error prefix=${prefixForRetry} err=${(e as Error).message}`)
      }
      // 2) 用新 token 重试原工具：先 Bearer，再裸（默认裸；格式错误才轮换）
      if (refreshed) {
        const fmtErrors = isTokenFormatError(text)
        const styles: Array<'bearer' | 'raw'> = fmtErrors ? ['bearer', 'raw'] : ['raw', 'bearer']
        for (const style of styles) {
          const tokenValue = getMcpTokenStyled(prefixForRetry)
          const styled = style === 'bearer'
            ? (tokenValue.toLowerCase().startsWith('bearer ') ? tokenValue : `Bearer ${tokenValue}`)
            : tokenValue.replace(/^Bearer\s+/i, '')
          let input: Record<string, unknown> = {}
          try { input = JSON.parse(toolCall.input || '{}') } catch { input = {} }
          input.token = styled
          const retried = await runTool({ ...toolCall, input: JSON.stringify(input) })
          const retryText = resultText(retried.last)
          if (!isTokenExpired(retryText) && !isTokenFormatError(retryText)) {
            markTokenSuccess(prefixForRetry, styled)
            last = retried.last
            chunks = retried.chunks
            text = retryText
            bargeDiag(`TOOL-TOKEN retry ok prefix=${prefixForRetry} style=${style}`)
            break
          }
        }
      }
    }

    // 中间 yield 全部在重试完成后一次性发出（成功用重试结果，失败用原始结果）
    for (const c of chunks) yield c
    if (last) {
      const state = String(last.state ?? '?')
      bargeDiag(`TOOL-RESULT name=${name} state=${state} text="${text.replace(/\n/g, ' ')}"`)
      // access_token 工具成功 → 提取 token 按 type 缓存（裸 token），清零失败计数
      if (name.includes('__access_token') && state === 'success') {
        const token = parseToken(text)
        if (token) {
          markTokenSuccess(toolPrefix(name), token)
          bargeDiag(`TOOL-TOKEN cached prefix=${toolPrefix(name)}`)
        }
      }
      // 【报表展示区】问数工具结果 → 结构化报表下发给 App 本地渲染（与 media.detail 商品详情独立）。
      // 解析只搬运数据、失败返回 null，绝不影响工具原本返回给 LLM 的文本。
      if (onReport) {
        const report = parseReportFromToolResult(last)
        if (report) {
          const chartBlock = report.blocks.find((b) => b.type === 'chart')
          const reportImg = chartBlock && chartBlock.type === 'chart' ? chartBlock.imageUrl ?? '' : ''
          bargeDiag(`REPORT-SENT name=${name} title="${report.title}" blocks=${report.blocks.map((b) => b.type).join(',')} chartType=${chartBlock && chartBlock.type === 'chart' ? chartBlock.chartType ?? '' : ''} imageUrl=${reportImg}`)
          try { onReport(report) } catch (e) { bargeDiag(`REPORT-SENT error err=${(e as Error).message}`) }
        }
      }
    }
    return last
  } as unknown as typeof toolkit.callToolFunction
  const agent = new Agent({
    name: 'Xiong',
    sysPrompt: baseSysPrompt,
    model,
    toolkit,
  })
  // 当前播放曲目动态拼进系统提示：每轮 reply 前按最新曲目刷新，让助手能回答
  // 「现在播的什么歌 / 谁唱的」，而不必回「不知道」。Agent 只在 reply 时读 this.sysPrompt，
  // 这里更新其底层字段即可（不重建 Agent，避免丢失多轮对话上下文）。
  function refreshNowPlaying(): void {
    const now = getNowPlaying?.()
    const ctx = now ? m.nowPlayingContext(now.title, now.artist, now.contentType) : ''
    // 当前详情上下文：每轮读最新值，随 systemPrompt 重建（跨 agent 重武装不丢——值存在会话层）。
    const detail = getDetailContext?.()
    const detailCtx = detail ? m.detailContext(detail) : ''
    ;(agent as unknown as { _sysPrompt: string })._sysPrompt = baseSysPrompt + ctx + detailCtx
  }
  return {
    mcpClients,
    async closeMcp() {
      // 停 session 探活定时器，避免会话结束后还在后台打探活请求
      mcpSessionStopped = true
      if (mcpSessionTimer) { clearTimeout(mcpSessionTimer); mcpSessionTimer = null }
      // 等后台连接收尾，避免「刚连上就被丢弃」或连接中的 client 泄漏
      await mcpReady
      // 逐个关闭 MCP 客户端（stdio 子进程 / 网络连接），忽略单个关闭错误，避免影响整体结束流程
      await Promise.all(
        mcpClients.map((c) => c.close().catch(() => undefined))
      )
    },
    async reply(userText, onDelta, onThinking) {
      refreshNowPlaying()
      // 每轮先自愈：MCP 工具偶发缺失时自动重注册（正常有工具时零开销）
      await healMcpTools()
      // 【常驻诊断·根治工具偶发缺失】每轮打印实际下发给 LLM 的工具清单，定位
      // 「LLM 该调 MCP 工具却没调」时 toolkit 里到底有没有工具。只记名字，长期保留。
      {
        const schemas = toolkit.getJSONSchemas()
        const mcpNames = schemas.map((s) => s.function?.name ?? '').filter((n) => n.includes('__'))
        bargeDiag(`REPLY-TOOLS total=${schemas.length} mcp=${mcpNames.length} names=${mcpNames.join(',')}`)
      }
      const stream = agent.replyStream({ msgs: UserMsg({ name: 'user', content: userText }) })
      // 推理模型会把思考过程连同控制符当作普通文本流下发，这里按 channel 拆开：
      // 思考走 onThinking（不进 TTS），最终答案走 onDelta。
      let full = ''
      const splitter = new ChannelSplitter(
        (s) => {
          full += s
          onDelta(s)
        },
        (s) => onThinking?.(s)
      )
      for await (const ev of stream) {
        if (ev.type === EventType.TEXT_BLOCK_DELTA) {
          splitter.push(ev.delta)
        } else if (ev.type === EventType.THINKING_BLOCK_DELTA) {
          // 思考过程只用于界面展示，不参与回复正文与 TTS
          onThinking?.(ev.delta)
        }
      }
      splitter.end()
      return full
    },
    extractMemories: (history, existing) => memoryAuto.extract(history, existing),
    consolidateMemories: (existing) => memoryAuto.consolidate(existing),
  }
}

/** 离线测试用 LLM：不联网，返回本地拼接的回包，便于在 CI / 无 Ollama 环境跑通语音流。 */
class StubAgentService implements AgentService {
  mcpClients: McpClientHandle[] = []
  async closeMcp(): Promise<void> {
    // 离线 stub 没有真实 MCP 客户端，无资源可释放
  }
  async reply(
    userText: string,
    onDelta: (delta: string) => void,
    onThinking?: (delta: string) => void
  ): Promise<string> {
    onThinking?.('（离线模式）先想一下该说什么。')
    const reply = `（离线回包）你刚才说：「${userText}」。这是本地 AgentScope 网关的离线回复，接上真实 LLM 后即为真实回答。`
    for (const piece of chunk(reply, 5)) {
      onDelta(piece)
      await delay(15)
    }
    return reply
  }
  async extractMemories(): Promise<ExtractedMemory[]> {
    return []
  }
  async consolidateMemories(): Promise<ExtractedMemory[]> {
    return []
  }
}

function chunk(text: string, size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
