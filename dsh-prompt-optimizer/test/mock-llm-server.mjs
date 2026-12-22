/**
 * Minimal OpenAI-compatible streaming mock used by the end-to-end test.
 * Run: node test/mock-llm-server.mjs [port]
 */
import http from 'node:http'

const port = Number(process.argv[2] ?? 18999)

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
}

function chunk(delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
    sendJson(res, 404, { error: { message: 'not found' } })
    return
  }
  const chunks = []
  for await (const part of req) chunks.push(part)
  let body = {}
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* handled below */ }
  const messages = Array.isArray(body.messages) ? body.messages : []
  const textOf = (content) => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map(part => (typeof part === 'string' ? part : part?.text ?? part?.content ?? ''))
        .join('')
    }
    return ''
  }
  const system = textOf(messages.find(m => m.role === 'system' || m.role === 'developer')?.content)
  const userText = textOf(messages.find(m => m.role === 'user')?.content ?? messages.at(-1)?.content)
  let draft = ''
  try {
    const start = userText.indexOf('{')
    const end = userText.lastIndexOf('}')
    draft = JSON.parse(userText.slice(start, end + 1)).draft
  } catch { /* ignore */ }
  console.log('[mock-llm] request', JSON.stringify({
    model: body.model,
    max_tokens: body.max_tokens ?? body.max_completion_tokens,
    stream: body.stream,
    hasSystem: system.length > 0,
    draft,
    userPreview: userText.slice(0, 60),
  }))

  if (draft.includes('__FAIL_500__')) {
    sendJson(res, 500, { error: { message: 'mock upstream exploded' } })
    return
  }
  if (draft.includes('__EMPTY__')) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write(chunk({ role: 'assistant', content: '' }))
    res.write(chunk({}, 'stop'))
    res.end('data: [DONE]\n\n')
    return
  }

  let answer
  if (draft.includes('__FENCE__')) answer = '```markdown\n# 优化结果\n请输出 JSON。\n```'
  else if (draft.includes('__LABEL__')) answer = '优化后的提示词：\n请列出三条建议。'
  else answer = `优化后：${draft.trim()}\n\n请按以下要求输出：\n1. 明确目标与范围\n2. 使用简洁的分点结构`

  if (draft.includes('__SLOW__')) {
    await new Promise(resolve => setTimeout(resolve, 1800))
    if (res.destroyed || req.destroyed) return
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  res.write(chunk({ role: 'assistant', content: answer.slice(0, Math.ceil(answer.length / 2)) }))
  res.write(chunk({ content: answer.slice(Math.ceil(answer.length / 2)) }))
  res.write(chunk({}, 'stop'))
  res.write(`data: ${JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-model',
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  })}\n\n`)
  res.end('data: [DONE]\n\n')
})

server.listen(port, '127.0.0.1', () => {
  console.log(`[mock-llm] listening on http://127.0.0.1:${port}`)
})
