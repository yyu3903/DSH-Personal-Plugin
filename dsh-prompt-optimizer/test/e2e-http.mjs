/**
 * End-to-end checks against a running `dsh web` with the mock LLM overlay.
 * Run: node test/e2e-http.mjs [baseUrl]
 */
const baseUrl = process.argv[2] ?? 'http://127.0.0.1:3081'
const endpoint = `${baseUrl}/prompt-optimizer/api/optimize`

let failed = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name}: ${detail}`)
  }
}

async function post(body, rawBody) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawBody ?? JSON.stringify(body),
  })
  let json = null
  try { json = await response.json() } catch { /* non-JSON */ }
  return { status: response.status, json }
}

const model = { provider: 'mockpo', model: 'mock-model' }

// 1. Normal rewrite, draft kept intact and instructions appended.
{
  const { status, json } = await post({ ...model, prompt: '帮我写一份项目周报' })
  check('normal status 200', status === 200, JSON.stringify({ status, json }))
  check('normal ok/text', json?.ok === true && typeof json.text === 'string', JSON.stringify(json))
  check('normal keeps draft', json?.text?.includes('帮我写一份项目周报') === true, json?.text)
  check('normal appends structure', json?.text?.includes('1. 明确目标与范围') === true, json?.text)
}

// 2. Whole-answer markdown fences are stripped, inner markdown preserved.
{
  const { status, json } = await post({ ...model, prompt: '__FENCE__ 请整理需求' })
  check('fence status 200', status === 200, JSON.stringify({ status, json }))
  check('fence stripped', json?.text === '# 优化结果\n请输出 JSON。', JSON.stringify(json?.text))
}

// 3. Leading label line is stripped.
{
  const { status, json } = await post({ ...model, prompt: '__LABEL__ 写点建议' })
  check('label status 200', status === 200, JSON.stringify({ status, json }))
  check('label stripped', json?.text === '请列出三条建议。', JSON.stringify(json?.text))
}

// 4. Whitespace-only input is rejected without calling the model.
{
  const { status, json } = await post({ ...model, prompt: '   \n\t ' })
  check('empty input 400', status === 400 && json?.error?.code === 'empty-input', JSON.stringify({ status, json }))
}

// 5. Oversized input is rejected.
{
  const { status, json } = await post({ ...model, prompt: 'x'.repeat(20001) })
  check('too-long 413', status === 413 && json?.error?.code === 'too-long', JSON.stringify({ status, json }))
}

// 6. Missing model selection is rejected.
{
  const { status, json } = await post({ prompt: '你好', provider: '', model: '' })
  check('no-model 400', status === 400 && json?.error?.code === 'no-model', JSON.stringify({ status, json }))
}

// 7. Invalid JSON body.
{
  const { status, json } = await post(null, '{not json')
  check('bad json 400', status === 400 && json?.error?.code === 'bad-request', JSON.stringify({ status, json }))
}

// 8. Upstream HTTP 500 maps to a friendly model-service error.
{
  const { status, json } = await post({ ...model, prompt: '__FAIL_500__ 测试失败' })
  check('upstream 500 -> 502', status === 502, JSON.stringify({ status, json }))
  check('upstream 500 error code', json?.ok === false && typeof json?.error?.message === 'string', JSON.stringify(json))
}

// 9. Empty model output maps to empty-output.
{
  const { status, json } = await post({ ...model, prompt: '__EMPTY__ 测试空输出' })
  check('empty output 502', status === 502 && json?.error?.code === 'empty-output', JSON.stringify({ status, json }))
}

// 10. Unknown provider maps to model-unavailable.
{
  const { status, json } = await post({ prompt: '测试未知模型', provider: 'missing-provider', model: 'missing-model' })
  check('unknown model friendly', status === 502 && json?.ok === false, JSON.stringify({ status, json }))
}

// 11. GET is not allowed.
{
  const response = await fetch(endpoint)
  check('GET 405', response.status === 405, `status=${response.status}`)
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1
