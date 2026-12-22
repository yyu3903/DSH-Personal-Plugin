/**
 * dsh-prompt-optimizer — host half.
 *
 * Exposes one loopback-only POST route used by the composer button. The route
 * takes the current draft plus the composer's selected provider/model, runs a
 * single auxiliary chat completion through the Harness LLM service, and returns
 * the rewritten prompt without writing anything into the Session.
 */
import {
  MAX_INPUT_CHARS,
  SYSTEM_PROMPT,
  buildUserInput,
  computeMaxTokens,
  describeOptimizeError,
  sanitizeOptimizedPrompt,
} from './prompt.js'

export const name = 'prompt-optimizer'

/** Required Cordis services: the provider-neutral LLM runtime and the web route table. */
export const inject = ['llm', 'webServer']

const ROUTE_PATH = '/prompt-optimizer/api/optimize'
const MAX_BODY_BYTES = 512 * 1024
const DEFAULT_TIMEOUT_MS = 45000

/** Small coded error carried from the rewrite pipeline to the route classifier. */
function codedError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

/** Write one JSON response without throwing when the client already went away. */
function writeJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    })
    res.end(payload)
  } catch {
    // The socket closed between the checks and writeHead; nothing else to do.
  }
}

/** Read and parse a bounded JSON request body. */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw codedError('request body is too large', 'BODY_TOO_LARGE')
    chunks.push(buffer)
  }
  if (size === 0) throw codedError('request body is empty', 'INVALID_JSON')
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw codedError('request body is not valid JSON', 'INVALID_JSON')
  }
}

/** Pick the lowest supported reasoning effort so a rewrite stays fast and cheap. */
const selectLeastReasoning = (controls, model) => {
  const effort = model?.reasoning?.efforts?.[0]?.id
  return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
}

/**
 * Minimal stream accumulator for the LLM chunk protocol (block-start,
 * text-delta, block-end, finish). Done locally so the plugin has no bare
 * `@deepseek-ai/*` runtime import and loads from any directory.
 */
function createStreamAccumulator() {
  const partials = new Map()
  const order = []
  let finishReason
  let hasToolCall = false

  return {
    push(chunk) {
      if (!chunk || typeof chunk !== 'object') return
      switch (chunk.type) {
        case 'block-start': {
          if (chunk.blockType === 'tool-call') hasToolCall = true
          if (!partials.has(chunk.index)) {
            partials.set(chunk.index, {
              type: typeof chunk.blockType === 'string' ? chunk.blockType : 'unknown',
              text: '',
              closed: undefined,
            })
            order.push(chunk.index)
          }
          break
        }
        case 'tool-call-delta': {
          hasToolCall = true
          break
        }
        case 'text-delta':
        case 'reasoning-delta': {
          let partial = partials.get(chunk.index)
          if (!partial) {
            partial = { type: chunk.type === 'text-delta' ? 'text' : 'reasoning', text: '', closed: undefined }
            partials.set(chunk.index, partial)
            order.push(chunk.index)
          }
          if (partial.closed === undefined && typeof chunk.text === 'string') partial.text += chunk.text
          break
        }
        case 'block-end': {
          let partial = partials.get(chunk.index)
          if (!partial) {
            partial = { type: chunk.block?.type ?? 'unknown', text: '', closed: undefined }
            partials.set(chunk.index, partial)
            order.push(chunk.index)
          }
          if (chunk.block?.type === 'tool-call') hasToolCall = true
          if (partial.closed === undefined) partial.closed = chunk.block
          break
        }
        case 'finish':
          finishReason = chunk.reason
          break
        default:
          // usage and unknown chunk kinds do not affect text.
          break
      }
    },

    /** Concatenate text blocks in stream order; a non-empty block-end wins over deltas. */
    text() {
      let result = ''
      for (const index of order) {
        const partial = partials.get(index)
        if (!partial) continue
        const closedText = partial.closed?.type === 'text' && typeof partial.closed.text === 'string'
          ? partial.closed.text
          : ''
        if (closedText !== '') result += closedText
        else if (partial.type === 'text') result += partial.text
      }
      return result
    },

    /** True when the stream contained any tool-call attempt. */
    hasToolCalls() {
      return hasToolCall
    },

    finish() {
      return finishReason ?? { kind: 'stop' }
    },
  }
}

/**
 * Run one prompt rewrite through the configured provider/model.
 * @param ctx - Cordis context exposing `llm`.
 * @param request - validated provider/model and draft text.
 * @param signal - client disconnect + timeout cancellation.
 * @returns cleaned optimized prompt text.
 */
async function optimizePrompt(ctx, request, signal) {
  const { provider, model, prompt } = request
  const maxTokens = computeMaxTokens(prompt)
  signal.throwIfAborted()

  const call = await ctx.llm.prepareCall({ provider, model, maxTokens }, signal, selectLeastReasoning)
  signal.throwIfAborted()

  const options = {
    ...call.config,
    messages: [{ role: 'user', content: [{ type: 'text', text: buildUserInput(prompt) }] }],
    system: SYSTEM_PROMPT,
    signal,
  }

  const accumulator = createStreamAccumulator()
  for await (const chunk of call.stream(options)) {
    accumulator.push(chunk)
  }
  signal.throwIfAborted()

  const finish = accumulator.finish()
  if (finish.kind === 'error') {
    throw codedError(finish.failure?.message ?? 'model request failed', finish.failure?.code ?? 'LLM_ERROR')
  }
  if (finish.kind === 'aborted') throw codedError('model request aborted', 'ABORTED')
  if (finish.kind === 'max-tokens') throw codedError('optimized prompt was truncated', 'TRUNCATED')
  if (finish.kind === 'tool-calls' || accumulator.hasToolCalls()) {
    throw codedError('model returned tool calls instead of text', 'UNEXPECTED_TOOL_CALLS')
  }

  const optimized = sanitizeOptimizedPrompt(accumulator.text())
  if (optimized === '') throw codedError('model returned no usable text', 'EMPTY_OUTPUT')
  return optimized
}

/**
 * Mount the optimize route.
 * @param ctx - plugin context with `llm` and `webServer`.
 * @param config - optional `{ timeoutMs }` override.
 */
export function apply(ctx, config) {
  const configuredTimeout = Number(config?.timeoutMs)
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? Math.min(120000, Math.max(5000, configuredTimeout))
    : DEFAULT_TIMEOUT_MS

  const handler = async (req, res) => {
    if (req.method !== 'POST') {
      res.setHeader?.('allow', 'POST')
      writeJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '仅支持 POST 请求' } })
      return
    }

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    timer.unref?.()

    let clientGone = false
    const onClose = () => {
      if (!res.writableEnded) {
        clientGone = true
        controller.abort()
      }
    }
    res.on('close', onClose)

    try {
      const body = await readJsonBody(req)
      const prompt = typeof body?.prompt === 'string' ? body.prompt : ''
      const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
      const model = typeof body?.model === 'string' ? body.model.trim() : ''

      if (prompt.trim() === '') {
        writeJson(res, 400, { ok: false, error: { code: 'empty-input', message: '请先输入要优化的提示词' } })
        return
      }
      if (prompt.length > MAX_INPUT_CHARS) {
        writeJson(res, 413, {
          ok: false,
          error: { code: 'too-long', message: `提示词过长（最多 ${MAX_INPUT_CHARS} 字），请精简或分段后再试` },
        })
        return
      }
      if (provider === '' || model === '') {
        writeJson(res, 400, {
          ok: false,
          error: { code: 'no-model', message: '未找到当前模型，请稍后重试或先选择一个模型' },
        })
        return
      }

      const text = await optimizePrompt(ctx, { provider, model, prompt }, controller.signal)
      if (clientGone) return
      writeJson(res, 200, { ok: true, text })
    } catch (error) {
      if (clientGone) return
      if (timedOut) {
        writeJson(res, 504, { ok: false, error: describeOptimizeError(codedError('timeout', 'TIMEOUT')) })
        return
      }
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'BODY_TOO_LARGE') {
        writeJson(res, 413, { ok: false, error: { code: 'too-long', message: '请求内容过大，请缩短输入后重试' } })
        return
      }
      if (code === 'INVALID_JSON') {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: '请求格式无效' } })
        return
      }
      if (code === 'ABORTED') {
        writeJson(res, 499, { ok: false, error: { code: 'aborted', message: '优化已取消' } })
        return
      }
      // Unexpected failures are logged for diagnosis; the browser gets a short,
      // stable message and keeps its original draft.
      try {
        ctx.logger?.warn?.(`[prompt-optimizer] ${error?.stack ?? error?.message ?? String(error)}`)
      } catch {
        // Logging must never break error reporting.
      }
      writeJson(res, 502, { ok: false, error: describeOptimizeError(error) })
    } finally {
      clearTimeout(timer)
      res.off?.('close', onClose)
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, auth: 'anonymous', handler }),
    'prompt-optimizer: optimize route',
  )
}
