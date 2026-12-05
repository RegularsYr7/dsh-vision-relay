/**
 * @rainybox/dsh-vision-relay — 让纯文本主模型"看见"图片。
 *
 * 问题：主路由的 inputModalities 不含 image 时，dsh-llm 把每个 image block 换成
 *   [image omitted because this model accepts text only; attachment sha256:xxxxxxxx]
 * 只有 8 位 sha256，无路径、无尺寸、无内容 —— 模型等于瞎了。
 *
 * 0 号层 入站桥：Web/ACP 在提示词入站时就按 resolveModelInfo 的模态声明拒图，插件根本拿不到图。
 *   桥把 resolveModelInfo 的返回改写成含 image（只在确有可用视觉模型时），让图先落进会话。
 *   它只改「能力声明」，不改 adapter 真正发请求时用的模态 —— 所以模型仍走纯文本投影，
 *   图照旧被替换成 8 位 sha256 占位符，随后由下面三层接手。
 *
 * 三层补位：
 *   1. 能力探针    agent/pre-step 里异步查 llm.resolveModelInfo，缓存 inputModalities
 *   2. 自动转述    pre-step 扫到未转述的图，用视觉模型转写成文字，追加 [vision relay] user 消息
 *   3. 按需重读    vision_describe 工具，按 8 位 sha256 或本地路径重新看图/追问
 * 外加一段条件 system prompt（order 3254），只在主模型确实看不到图时才有 token。
 *
 * 视觉模型不写死：显式配置 > llm.listModels() 扫 inputModalities.includes('image')。
 * 一个都没有 → 全部静默降级，回到原状，不报错不写提示词。
 *
 * @module @rainybox/dsh-vision-relay
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'

export const name = '@rainybox/dsh-vision-relay'
export const inject = ['tools']

const SECTION_NAME = 'vision-relay'
const SECTION_ORDER = 3254
const SHORT_ID_RE = /sha256:([0-9a-f]{8})/g
const CHEAP_HINT = /flash|mini|lite|cheap|small|turbo|fast/i
const CATALOG_TTL_MS = 60000
const SESSION_SCAN_LIMIT = 400
const EXT_MEDIA = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const DEFAULT_QUESTION =
  '请精确转写这张图片：先把所有可见文字逐字照抄（保留原语言、大小写与标点），再客观描述画面结构、图表数据、界面元素与状态。不要臆测不可见的内容。'

const DETAIL_SUFFIX = {
  brief: '只给一句话要点，控制在 40 字以内。',
  normal: '',
  detailed: '尽量详尽：逐区块展开，包含布局、颜色、图标含义、数值与可疑之处。',
}

const state = {
  autoRelay: true,
  bridgeAdmission: true,
  maxImagesPerStep: 4,
  timeoutMs: 90000,
  visionModel: '',
  question: '',
}

/** routeKey -> 是否接受 image 输入。未知不入表。 */
const capabilities = new Map()
const capabilityInflight = new Map()
/** 视觉模型目录缓存。 */
const catalog = { at: 0, candidates: null }

/** 丢掉所有派生缓存：目录、路由能力。挂载与 llm 重载时都要走这里。 */
function resetCaches() {
  catalog.at = 0
  catalog.candidates = null
  capabilities.clear()
}
/** 8 位 sha256 与完整 attachmentId 双向可查。 */
const registry = new Map()
/** agentId -> 已转述的 8 位 sha256 集合。 */
const relayed = new Map()
let lastSelection
let lastVisionTarget = null
/** cordis 把服务实现藏在 Symbol.for('cordis.original') 后面。 */
const ORIGINAL = Symbol.for('cordis.original')
/** 桥的原始方法。未装桥时全是 null。 */
let rawResolve = null
let rawPatched = null
let rawOriginal = null
let rawOwner = null

function service(ctx, key) {
  try {
    return ctx.get(key)
  } catch {
    return undefined
  }
}

function routeKey(provider, model) {
  return String(provider) + '/' + String(model)
}

function shortId(attachmentId) {
  const value = String(attachmentId === undefined ? '' : attachmentId)
  if (value.startsWith('sha256:')) return value.slice(7, 15)
  return value.slice(0, 8)
}

function messageOf(error) {
  if (error === undefined || error === null) return 'unknown error'
  if (typeof error === 'string') return error
  return error.message === undefined ? String(error) : error.message
}

function isSignal(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function'
  )
}

function boundedSignal(signal, timeoutMs) {
  let timeout
  try {
    timeout = AbortSignal.timeout(timeoutMs)
  } catch {
    return signal
  }
  if (signal === undefined) return timeout
  try {
    return AbortSignal.any([signal, timeout])
  } catch {
    return signal
  }
}

/** 主路由是否接受图像：true / false / undefined（探测失败，不缓存）。 */
async function seesImages(llm, provider, model, signal) {
  if (!provider || !model) return undefined
  const key = routeKey(provider, model)
  if (capabilities.has(key)) return capabilities.get(key)
  if (capabilityInflight.has(key)) return capabilityInflight.get(key)
  const task = (async () => {
    try {
      const info = await probeRoute(llm, provider, model, signal)
      const modalities = info === undefined || info === null ? undefined : info.inputModalities
      const ok = Array.isArray(modalities) && modalities.includes('image')
      capabilities.set(key, ok)
      return ok
    } catch {
      return undefined
    }
  })().finally(() => {
    capabilityInflight.delete(key)
  })
  capabilityInflight.set(key, task)
  return task
}

function rankCandidates(list, mainProvider) {
  const scored = list.map((candidate, index) => {
    let score = 0
    if (mainProvider !== undefined && candidate.provider === mainProvider) score += 4
    if (CHEAP_HINT.test(candidate.model)) score += 2
    return { candidate: candidate, score: score, index: index }
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.map((entry) => entry.candidate)
}

/** 扫目录：所有声明 image 输入的 provider/model。 */
async function candidates(llm, mainProvider, signal) {
  const now = Date.now()
  if (catalog.candidates !== null && now - catalog.at < CATALOG_TTL_MS) {
    return rankCandidates(catalog.candidates, mainProvider)
  }
  const found = []
  let providers = []
  try {
    providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  } catch {
    providers = []
  }
  for (const entry of providers) {
    const provider = typeof entry === 'string' ? entry : entry && entry.id
    if (!provider) continue
    let models = []
    try {
      models = (await llm.listModels(provider, signal)) || []
    } catch {
      continue
    }
    for (const item of models) {
      const model = typeof item === 'string' ? item : item && item.id
      if (!model) continue
      const modalities = item && item.inputModalities
      if (!Array.isArray(modalities) || !modalities.includes('image')) continue
      found.push({ provider: provider, model: model })
    }
  }
  catalog.candidates = found
  catalog.at = now
  return rankCandidates(found, mainProvider)
}

function parseRoute(value) {
  const text = String(value === undefined ? '' : value).trim()
  const cut = text.indexOf('/')
  if (cut <= 0 || cut === text.length - 1) return undefined
  return { provider: text.slice(0, cut), model: text.slice(cut + 1) }
}

/** 选一个视觉模型：显式配置优先，否则扫目录。 */
async function pickTarget(llm, selection, signal) {
  if (state.visionModel.length > 0) {
    const explicit = parseRoute(state.visionModel)
    if (explicit !== undefined) return explicit
  }
  const list = await candidates(llm, selection === undefined || selection === null ? undefined : selection.provider, signal)
  return list[0]
}

function registerRef(ref) {
  if (!ref || typeof ref.attachmentId !== 'string') return
  registry.set(ref.attachmentId, ref)
  registry.set(shortId(ref.attachmentId), ref)
}

function lookupRef(value) {
  const text = String(value === undefined ? '' : value).trim()
  if (text.length === 0) return undefined
  if (registry.has(text)) return registry.get(text)
  const bare = /^([0-9a-f]{8})$/i.exec(text)
  if (bare !== null) {
    const hit = registry.get(bare[1].toLowerCase())
    if (hit !== undefined) return hit
  }
  const inside = /sha256:([0-9a-f]{8,64})/i.exec(text)
  if (inside !== null) {
    const hex = inside[1].toLowerCase()
    const full = registry.get('sha256:' + hex)
    if (full !== undefined) return full
    const prefix = registry.get(hex.slice(0, 8))
    if (prefix !== undefined) return prefix
  }
  return undefined
}

/** 从一个消息数组里抽出 image block 的 attachment。 */
function collectImages(messages) {
  const out = []
  const list = messages === undefined || messages === null ? [] : messages
  for (const message of list) {
    const content = message && message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'image' && block.attachment) out.push(block.attachment)
    }
  }
  return out
}

/** 扫会话表面，登记所有出现过的图片（供 vision_describe 事后按 id 找回）。 */
function scanSessionImages(agent) {
  try {
    const session = agent && agent.session
    const nodes = session && session.surface ? session.surface.nodes : undefined
    if (!Array.isArray(nodes)) return
    const start = Math.max(0, nodes.length - SESSION_SCAN_LIMIT)
    for (let index = start; index < nodes.length; index += 1) {
      const event = session.eventAt(nodes[index])
      if (!event) continue
      if (event.type !== 'user/message' && event.type !== 'tool/result') continue
      const message = session.deriveEventMessage(event)
      for (const ref of collectImages([message])) registerRef(ref)
    }
  } catch {
    // 会话形状变化时静默跳过，不阻断主流程
  }
}

/** 该 agent 已转述过的 8 位 sha256 集合，首次使用时从会话历史恢复（重启不重复转述）。 */
function relaySet(agent) {
  const id = agent && agent.id ? agent.id : 'global'
  const cached = relayed.get(id)
  if (cached !== undefined) return cached
  const set = new Set()
  try {
    const session = agent && agent.session
    const nodes = session && session.surface ? session.surface.nodes : undefined
    if (Array.isArray(nodes)) {
      for (const seq of nodes) {
        const event = session.eventAt(seq)
        if (!event || event.type !== 'user/message') continue
        const message = session.deriveEventMessage(event)
        if (!message || !message.source || message.source.kind !== 'vision-relay') continue
        for (const block of message.content || []) {
          if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
          for (const match of block.text.matchAll(SHORT_ID_RE)) set.add(match[1])
        }
      }
    }
  } catch {
    // 同上
  }
  relayed.set(id, set)
  return set
}

/** 真正发一次视觉请求，拿到纯文本。 */
async function describeWithModel(options) {
  const prepared = await options.llm.prepareCall({ provider: options.provider, model: options.model }, options.signal)
  // prepared.stream() 会拿 callConfigEquals 比对 options 与已解析的 config；
  // 适配器默认值（maxTokens / reasoningEffort）只有在 options 里带全时才相等，否则抛
  // INVALID_PREPARED_CALL "prepared LLM call config changed before adapter dispatch"。
  const routed = prepared.config === undefined ? { provider: options.provider, model: options.model } : prepared.config
  const content = [
    { type: 'image', attachment: options.ref },
    { type: 'text', text: options.question },
  ]
  const stream = prepared.stream({
    ...routed,
    messages: [{ role: 'user', content: content }],
    signal: boundedSignal(options.signal, options.timeoutMs),
  })
  let text = ''
  for await (const chunk of stream) {
    if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
  }
  const trimmed = text.trim()
  if (trimmed.length === 0) throw new Error('视觉模型没有返回任何文字')
  return trimmed
}

function composeQuestion(question, detail) {
  let base
  if (typeof question === 'string' && question.trim().length > 0) base = question.trim()
  else if (state.question.length > 0) base = state.question
  else base = DEFAULT_QUESTION
  const suffix = detail === undefined ? undefined : DETAIL_SUFFIX[detail]
  if (suffix === undefined || suffix.length === 0) return base
  return base + '\n\n' + suffix
}

/** pre-step：把这一步新出现的图片转成文字消息。 */
async function relayStep(options) {
  const llm = service(options.ctx, 'llm')
  if (llm === undefined) return []
  const signal = options.signal

  const refs = collectImages(options.decision.messages)
  if (refs.length === 0) return []
  for (const ref of refs) registerRef(ref)
  scanSessionImages(options.agent)

  let selection = options.modelSelection
  if (selection === undefined || selection === null) {
    const agent = options.agent
    if (agent && agent.model && typeof agent.model.current === 'function') selection = agent.model.current()
  }
  if (selection === undefined || selection === null) return []
  lastSelection = selection

  const mainSees = await seesImages(llm, selection.provider, selection.model, signal)
  if (mainSees !== false) return []
  if (state.autoRelay !== true) return []

  const target = await pickTarget(llm, selection, signal)
  lastVisionTarget = target === undefined ? null : target
  if (target === undefined || target === null) return []

  const seen = relaySet(options.agent)
  const limit =
    Number.isSafeInteger(state.maxImagesPerStep) && state.maxImagesPerStep > 0 ? state.maxImagesPerStep : 4
  const todo = []
  for (const ref of refs) {
    const key = shortId(ref.attachmentId)
    if (seen.has(key)) continue
    seen.add(key)
    todo.push(ref)
    if (todo.length >= limit) break
  }
  if (todo.length === 0) return []

  const blocks = []
  for (const ref of todo) {
    const head = 'sha256:' + shortId(ref.attachmentId) + ' (' + ref.width + 'x' + ref.height + ', ' + ref.mediaType + ')'
    try {
      const text = await describeWithModel({
        llm: llm,
        provider: target.provider,
        model: target.model,
        ref: ref,
        question: composeQuestion(undefined, undefined),
        timeoutMs: state.timeoutMs,
        signal: signal,
      })
      blocks.push(head + '\n' + text)
    } catch (error) {
      if (signal && signal.aborted === true) return []
      blocks.push(head + '\n（转写失败：' + messageOf(error) + '）')
    }
  }
  if (blocks.length === 0) return []

  const lead =
    '[vision relay] 主对话路由 ' +
    routeKey(selection.provider, selection.model) +
    ' 不接受图像输入。下面 ' +
    todo.length +
    ' 张图由 ' +
    routeKey(target.provider, target.model) +
    ' 转写：'
  const tail =
    '需要重新看图、换角度追问，或读取磁盘上的图片文件时，调用 vision_describe（attachment_id 传上面那 8 位 sha256，或 path 传本地路径）。'

  return [
    createUserMessage({
      content: [{ type: 'text', text: lead + '\n\n' + blocks.join('\n\n') + '\n\n' + tail }],
      source: { kind: 'vision-relay', form: 'relay' },
    }),
  ]
}

/** 拿真实模态：桥装了就绕开被改写的 resolveModelInfo 直取原始值。 */
async function probeRoute(llm, provider, model, signal) {
  if (rawResolve !== null) return await rawResolve(provider, model, signal)
  return await llm.resolveModelInfo(provider, model, signal)
}

/**
 * 入站桥：让「主路由不接受图像」的闸门放行。
 *
 * 宿主所有入站/读图闸门（dsh-api-session-controller 的 prompt 校验、dsh-acp 的
 * supportsAcpImagePrompts、dsh-tool-fs 的 assertImageCapableRoute）都只问
 * llm.resolveModelInfo(...).inputModalities；而真正发请求的 adapterStream 用的是
 * prepared.modelInfo（来自 adapter.prepareCall），两条链路不共用。
 * 所以在这里补一个 image 声明：图能进来，模型收到的内容不变。
 */
function installBridge(ctx) {
  const llm = service(ctx, 'llm')
  if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') return
  // ctx.get() 返回的是 cordis 的 traceable 代理，写它会写到一次性的 shadow 上；
  // 真正的实例藏在 symbols.original（Symbol.for('cordis.original')）后面。
  const raw = llm[ORIGINAL] === undefined || llm[ORIGINAL] === null ? llm : llm[ORIGINAL]
  if (rawOwner === raw && rawResolve !== null) return
  // llm 服务被重载：先还原旧实例，再装到新实例上，别让探针指着已经废弃的对象。
  if (rawOwner !== null && rawPatched !== null) {
    try {
      if (rawOwner.resolveModelInfo === rawPatched) rawOwner.resolveModelInfo = rawOriginal
    } catch {
      /* 旧实例可能已被回收 */
    }
    rawResolve = null
    rawPatched = null
    rawOriginal = null
    rawOwner = null
    // llm 服务换了实例，目录与能力判定全部作废。
    resetCaches()
  }
  const original = raw.resolveModelInfo
  if (typeof original !== 'function') return
  const bound = original.bind(raw)
  const patched = async (provider, model, signal) => {
    const info = await bound(provider, model, signal)
    if (state.bridgeAdmission !== true) return info
    if (info === undefined || info === null) return info
    const modalities = info.inputModalities
    if (!Array.isArray(modalities) || modalities.includes('image')) return info
    let target
    try {
      target = await pickTarget(llm, { provider: provider, model: model }, signal)
    } catch {
      target = undefined
    }
    if (target === undefined || target === null) return info
    return { ...info, inputModalities: Object.freeze([...modalities, 'image']) }
  }
  raw.resolveModelInfo = patched
  rawResolve = bound
  rawPatched = patched
  rawOriginal = original
  rawOwner = raw
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        if (rawOwner === raw && rawOwner.resolveModelInfo === patched) rawOwner.resolveModelInfo = original
        if (rawOwner === raw) {
          rawResolve = null
          rawPatched = null
          rawOriginal = null
          rawOwner = null
        }
      },
      'dsh-vision-relay: admission bridge',
    )
  }
}
function renderSection(context) {
  let selection
  try {
    const agent = context === undefined || context === null ? undefined : context.agent
    selection = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : undefined
  } catch {
    selection = undefined
  }
  if (selection === undefined || selection === null) selection = lastSelection
  if (selection === undefined || selection === null) return ''
  const key = routeKey(selection.provider, selection.model)
  if (capabilities.get(key) !== false) return ''
  if (lastVisionTarget === undefined || lastVisionTarget === null) return ''
  const target = routeKey(lastVisionTarget.provider, lastVisionTarget.model)
  return [
    '<vision-relay>',
    '当前主路由 ' + key + ' 不接受图像输入（inputModalities 不含 image）。本会话里的图片由 ' + target + ' 转写，并以 "[vision relay]" 开头的 user 消息追加在对话里。',
    '- 看到 "[image omitted because this model accepts text only; attachment sha256:XXXXXXXX]" 不是失败：那张图的转写就在紧随其后的 [vision relay] 消息里，去那里读。',
    '- 需要重新看图、换角度追问、或读取磁盘上的图片文件时，调用 vision_describe：attachment_id 传上面那 8 位 sha256（或完整 attachmentId），或 path 传本地图片路径。',
    '- 不要因为看不到图片就停手或让用户重发；先查 [vision relay] 消息，再调 vision_describe。',
    '</vision-relay>',
  ].join('\n')
}

function registerTool(ctx) {
  ctx.tools.register(
    defineTool({
      name: 'vision_describe',
      description:
        'Re-read an image with a vision-capable model and return its transcription. Use it when the current model cannot accept image input, when a previous [vision relay] transcription missed detail, or to read an image file from disk. Identify the image by attachment_id (the 8-hex sha256 prefix shown in "[image omitted ... attachment sha256:xxxxxxxx]" placeholders, or a full sha256:... id) or by path (a local png/jpeg/webp/gif file).',
      parameters: {
        attachment_id: {
          type: 'string',
          description: 'Image handle: the 8-hex sha256 prefix from an omitted-image placeholder, or a full attachmentId starting with "sha256:".',
        },
        path: {
          type: 'string',
          description: 'Absolute path to an image file on disk (.png/.jpg/.jpeg/.webp/.gif). Mutually exclusive with attachment_id.',
        },
        question: {
          type: 'string',
          description: 'What to ask about the image. Defaults to a verbatim transcription plus a structural description.',
        },
        detail: {
          type: 'string',
          enum: ['brief', 'normal', 'detailed'],
          description: 'Answer depth: brief (one line), normal (default), detailed (block by block).',
        },
        model: {
          type: 'string',
          description: 'Override the vision model as "provider/model". Defaults to the configured or auto-discovered vision model.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            provider: { type: 'string' },
            model: { type: 'string' },
            attachment_id: { type: 'string' },
            description: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, value) => {
          if (value.ok !== true) {
            return [{ type: 'text', text: 'vision_describe 失败：' + (value.error === undefined ? 'unknown error' : value.error) }]
          }
          const head = 'vision_describe · ' + value.provider + '/' + value.model + ' · sha256:' + value.attachment_id
          return [{ type: 'text', text: head + '\n' + (value.description === undefined ? '' : value.description) }]
        },
      },
      async execute(args, runContext) {
        const llm = service(ctx, 'llm')
        if (llm === undefined) throw new ToolArgsError(['llm service is not available in this harness'])
        const signal = runContext && isSignal(runContext.signal) ? runContext.signal : undefined
        const attachments = service(ctx, 'attachments')

        let ref
        if (typeof args.path === 'string' && args.path.length > 0) {
          const mediaType = EXT_MEDIA[path.extname(args.path).toLowerCase()]
          if (mediaType === undefined) {
            throw new ToolArgsError(['unsupported image extension (expected .png/.jpg/.jpeg/.webp/.gif): ' + args.path])
          }
          if (attachments === undefined || typeof attachments.saveImages !== 'function') {
            throw new ToolArgsError(['attachments service is not available; cannot load a file path'])
          }
          let bytes
          try {
            bytes = new Uint8Array(await fsp.readFile(args.path))
          } catch (error) {
            throw new ToolArgsError(['cannot read image file: ' + messageOf(error)])
          }
          const saved = await attachments.saveImages([
            { data: bytes, mediaType: mediaType, name: path.basename(args.path) },
          ])
          ref = saved === undefined || saved === null ? undefined : saved[0]
          if (ref === undefined) throw new ToolArgsError(['attachment store rejected the image file: ' + args.path])
        } else if (typeof args.attachment_id === 'string' && args.attachment_id.length > 0) {
          ref = lookupRef(args.attachment_id)
          if (ref === undefined) {
            throw new ToolArgsError([
              'unknown attachment_id "' +
                args.attachment_id +
                '"; pass the 8-hex sha256 from an omitted-image placeholder, a full sha256:... id, or use path',
            ])
          }
        } else {
          throw new ToolArgsError(['provide attachment_id or path'])
        }
        registerRef(ref)

        let target
        if (typeof args.model === 'string' && args.model.trim().length > 0) {
          target = parseRoute(args.model)
          if (target === undefined) throw new ToolArgsError(['model must be "provider/model": ' + args.model])
        } else {
          target = await pickTarget(llm, lastSelection, signal)
        }
        if (target === undefined || target === null) {
          throw new ToolArgsError(['no vision-capable model is available; configure one with visionModel "provider/model"'])
        }

        try {
          const text = await describeWithModel({
            llm: llm,
            provider: target.provider,
            model: target.model,
            ref: ref,
            question: composeQuestion(args.question, args.detail),
            timeoutMs: state.timeoutMs,
            signal: signal,
          })
          return {
            ok: true,
            provider: target.provider,
            model: target.model,
            attachment_id: shortId(ref.attachmentId),
            description: text,
          }
        } catch (error) {
          return {
            ok: false,
            provider: target.provider,
            model: target.model,
            attachment_id: shortId(ref.attachmentId),
            error: messageOf(error),
          }
        }
      },
    }),
  )
}

/**
 * 挂载视觉中继。
 * @param ctx - 插件上下文。
 * @param rawConfig - cordis 配置项（全部可选）。
 */
export function apply(ctx, rawConfig) {
  // 模块状态跨挂载存活；新一次挂载必须从空缓存起步，否则会读到上一次实例的目录。
  resetCaches()
  if (rawConfig !== undefined && rawConfig !== null) {
    if (typeof rawConfig.autoRelay === 'boolean') state.autoRelay = rawConfig.autoRelay
    if (Number.isSafeInteger(rawConfig.maxImagesPerStep) && rawConfig.maxImagesPerStep > 0) {
      state.maxImagesPerStep = rawConfig.maxImagesPerStep
    }
    if (Number.isSafeInteger(rawConfig.timeoutMs) && rawConfig.timeoutMs > 0) state.timeoutMs = rawConfig.timeoutMs
    if (typeof rawConfig.visionModel === 'string') state.visionModel = rawConfig.visionModel.trim()
    if (typeof rawConfig.question === 'string') state.question = rawConfig.question
    if (typeof rawConfig.bridgeAdmission === 'boolean') state.bridgeAdmission = rawConfig.bridgeAdmission
  }

  // systemPrompt 可能晚于本插件就位：有 ctx.inject 就等它出现，否则直接试一次。
  const mountSection = (scoped) => {
    const prompt = service(scoped, 'systemPrompt')
    if (prompt === undefined || typeof prompt.section !== 'function') return
    scoped.effect(
      () =>
        prompt.section({
          name: SECTION_NAME,
          order: SECTION_ORDER,
          interpolate: false,
          text: (context) => renderSection(context),
        }),
      'dsh-vision-relay: vision guidance',
    )
  }
  if (typeof ctx.inject === 'function') ctx.inject(['systemPrompt'], mountSection)
  else mountSection(ctx)

  // 入站桥同样等 llm 就位；装不上就什么都不做，退回原来的行为。
  const mountBridge = (scoped) => {
    try {
      installBridge(scoped)
    } catch {
      // 宿主形状变化时静默跳过
    }
  }
  if (typeof ctx.inject === 'function') ctx.inject(['llm'], mountBridge)
  else mountBridge(ctx)

  const invalidate = () => {
    // 目录变了，路由的图像能力也可能跟着变（换 adapter、换模型、换凭据）。
    // 不一起清掉的话，一次探测到的「不支持 image」会被永久钉住，之后的图片不再转述。
    resetCaches()
  }
  const llm = service(ctx, 'llm')
  if (llm !== undefined && typeof llm.on === 'function') {
    llm.on('models-updated', invalidate)
    llm.on('adapters-updated', invalidate)
  }
  ctx.on('llm/models-updated', invalidate)
  ctx.on('llm/adapters-updated', invalidate)

  ctx.on(
    'agent/pre-step',
    async ({ agent, signal, modelSelection }, next) => {
      const decision = await next()
      if (!decision || decision.kind === 'reject' || (signal && signal.aborted === true)) return decision
      let extra = []
      try {
        extra = await relayStep({ ctx: ctx, agent: agent, decision: decision, modelSelection: modelSelection, signal: signal })
      } catch {
        extra = []
      }
      if (extra.length === 0) return decision
      return { ...decision, messages: [...decision.messages, ...extra] }
    },
    { prepend: true },
  )

  registerTool(ctx)
}
