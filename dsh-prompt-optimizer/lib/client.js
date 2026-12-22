/**
 * dsh-prompt-optimizer — browser half.
 *
 * Registers one compact composer control in `conversation.input.right`, which
 * renders directly before the model selector in the composer's trailing row.
 * It reads the current draft through the session `useInput` hook, calls the
 * plugin's host route with the composer's selected provider/model, and writes
 * the optimized text back with `inputActions.setDraft` without submitting.
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-optimizer',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    let ToastPrimitive = null
    try {
      ToastPrimitive = require('@deepseek-ai/dsh-client-ui-primitives/client')?.Toast ?? null
    } catch {
      ToastPrimitive = null
    }

    const ENDPOINT = '/prompt-optimizer/api/optimize'
    const MAX_INPUT_CHARS = 20000
    const CLIENT_TIMEOUT_MS = 60000
    const EMPTY_MODEL_STATE = Object.freeze({ current: null })
    const EMPTY_MODEL_STORE = {
      getSnapshot: () => EMPTY_MODEL_STATE,
      subscribe: () => () => {},
    }

    const STYLES = `
.dsh-po-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #81858c);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, opacity 120ms ease;
  -webkit-tap-highlight-color: transparent;
}
@media (hover: hover) {
  .dsh-po-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
    color: var(--dsw-alias-label-primary, #1f2329);
  }
}
.dsh-po-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-solid, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16)));
}
.dsh-po-btn:focus-visible {
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
}
.dsh-po-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.dsh-po-btn[aria-busy='true'] {
  opacity: 0.8;
  cursor: progress;
}
.dsh-po-icon {
  display: block;
  flex: none;
}
.dsh-po-spin {
  animation: dsh-po-spin 800ms linear infinite;
}
@keyframes dsh-po-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-po-spin { animation-duration: 1800ms; }
}
.dsh-po-toast {
  position: fixed;
  top: max(16px, var(--dsh-frame-overlay-top, 16px));
  left: 50%;
  z-index: 1200;
  max-width: min(520px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: 9px 14px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-module-platform, #2b2f36);
  color: var(--dsw-alias-label-primary, #f5f6f7);
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.24));
  font-size: 13px;
  line-height: 20px;
  transform: translateX(-50%);
  pointer-events: none;
}
`

    function installStyles() {
      if (typeof document === 'undefined' || document.head === null) return () => {}
      const style = document.createElement('style')
      style.dataset.dshPlugin = 'prompt-optimizer'
      style.textContent = STYLES
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    function useEmptyModelDirectory(selector) {
      return selector(EMPTY_MODEL_STATE)
    }

    function normalizeError(raw, status) {
      if (raw !== null && typeof raw === 'object') {
        return {
          code: typeof raw.code === 'string' ? raw.code : 'optimize-failed',
          message: typeof raw.message === 'string' && raw.message.trim() !== ''
            ? raw.message
            : '优化服务返回异常，请稍后重试',
        }
      }
      return {
        code: `http-${status}`,
        message: status === 404
          ? '优化服务未就绪，请重启 DeepSeek Harness 后重试'
          : '优化服务返回异常，请稍后重试',
      }
    }

    /** POST one draft to the host route; never throws except on abort/network. */
    async function requestOptimize(payload, signal) {
      let response
      try {
        response = await fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal,
          cache: 'no-store',
          credentials: 'same-origin',
        })
      } catch (error) {
        if (signal?.aborted) throw error
        return { ok: false, error: { code: 'network', message: '无法连接到本地优化服务，请确认插件已启用' } }
      }
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (data !== null && typeof data === 'object' && typeof data.ok === 'boolean') {
        if (data.ok) {
          if (typeof data.text === 'string' && data.text.trim() !== '') return { ok: true, text: data.text }
          return { ok: false, error: { code: 'empty-output', message: '模型未返回有效的优化结果' } }
        }
        return { ok: false, error: normalizeError(data.error, response.status) }
      }
      return { ok: false, error: normalizeError(null, response.status) }
    }

    function FallbackToast({ text, kind, holdMs, onDone }) {
      const [visible, setVisible] = useState(true)
      useEffect(() => {
        const timer = setTimeout(() => {
          setVisible(false)
          onDone()
        }, holdMs)
        return () => clearTimeout(timer)
      }, [holdMs, onDone])
      if (!visible || typeof document === 'undefined') return null
      return h('div', { className: 'dsh-po-toast', role: 'alert' }, text)
    }

    function PromptOptimizeButton(props) {
      const {
        sessionId,
        useInput,
        inputActions,
        locked,
        useModelDirectory,
        requestOptimize: request,
      } = props

      const draft = useInput((state) => state.draft)
      const readModel = typeof useModelDirectory === 'function' ? useModelDirectory : useEmptyModelDirectory
      const currentModel = readModel((state) => state.current)

      const [busy, setBusy] = useState(false)
      const busyRef = useRef(false)
      const inFlightRef = useRef(null)
      const mountedRef = useRef(true)
      const draftRef = useRef(draft)
      const modelRef = useRef(currentModel)
      const sessionIdRef = useRef(sessionId)
      draftRef.current = draft
      modelRef.current = currentModel
      sessionIdRef.current = sessionId

      const toastSeq = useRef(0)
      const [toast, setToast] = useState(null)
      const showToast = useCallback((text, kind, holdMs) => {
        if (!mountedRef.current) return
        toastSeq.current += 1
        setToast({
          id: toastSeq.current,
          text,
          kind: kind || 'info',
          holdMs: typeof holdMs === 'number' ? holdMs : (kind === 'error' ? 4600 : 2600),
        })
      }, [])
      const dismissToast = useCallback((id) => {
        setToast((current) => (current !== null && current.id === id ? null : current))
      }, [])

      const cancelInFlight = useCallback((silent) => {
        const controller = inFlightRef.current
        if (controller === null) return false
        inFlightRef.current = null
        busyRef.current = false
        controller.abort()
        if (mountedRef.current) setBusy(false)
        if (!silent) showToast('已取消优化，已保留原文', 'info')
        return true
      }, [showToast])

      useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          const controller = inFlightRef.current
          if (controller !== null) {
            inFlightRef.current = null
            busyRef.current = false
            controller.abort()
          }
        }
      }, [])

      const lastSessionRef = useRef(sessionId)
      useEffect(() => {
        if (lastSessionRef.current === sessionId) return
        lastSessionRef.current = sessionId
        cancelInFlight(true)
      }, [sessionId, cancelInFlight])

      const handleClick = useCallback(async () => {
        if (busyRef.current) {
          cancelInFlight(false)
          return
        }
        if (locked) return
        const original = typeof draftRef.current === 'string' ? draftRef.current : ''
        const trimmed = original.trim()
        if (trimmed === '') {
          showToast('请先输入要优化的提示词', 'info')
          return
        }
        if (original.length > MAX_INPUT_CHARS) {
          showToast(`提示词过长（最多 ${MAX_INPUT_CHARS} 字），请精简或分段后再试`, 'error')
          return
        }
        const model = modelRef.current
        if (model === null || typeof model !== 'object'
          || typeof model.provider !== 'string' || model.provider === ''
          || typeof model.model !== 'string' || model.model === '') {
          showToast('未找到当前模型，请稍后重试或先选择一个模型', 'info')
          return
        }

        const startSession = sessionIdRef.current
        busyRef.current = true
        setBusy(true)
        const controller = new AbortController()
        inFlightRef.current = controller
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, CLIENT_TIMEOUT_MS)

        try {
          const result = await request(
            { prompt: original, provider: model.provider, model: model.model },
            controller.signal,
          )
          if (!mountedRef.current || controller.signal.aborted) return
          if (!result || result.ok !== true) {
            const message = result?.error?.message || '请稍后重试'
            showToast(`优化失败：${message}，已保留原文`, 'error')
            return
          }
          const optimized = typeof result.text === 'string' ? result.text.trim() : ''
          if (optimized === '') {
            showToast('优化结果为空，已保留原文', 'error')
            return
          }
          if (sessionIdRef.current !== startSession || draftRef.current !== original) {
            showToast('输入内容已变化，未覆盖当前草稿；可重新点击优化', 'info')
            return
          }
          if (optimized === trimmed) {
            showToast('当前提示词已较清晰，未做修改', 'success')
            return
          }
          inputActions.setDraft(optimized)
          showToast('已优化并回填到输入框，不会自动发送', 'success')
        } catch {
          if (!mountedRef.current) return
          if (inFlightRef.current !== controller) return
          if (timedOut) showToast('优化超时，已保留原文，请稍后重试', 'error')
          else if (!controller.signal.aborted) showToast('优化失败：无法连接到本地优化服务，已保留原文', 'error')
        } finally {
          clearTimeout(timer)
          if (inFlightRef.current === controller) {
            inFlightRef.current = null
            busyRef.current = false
            if (mountedRef.current) setBusy(false)
          }
        }
      }, [cancelInFlight, inputActions, locked, request, showToast])

      const toastElement = toast === null
        ? null
        : (ToastPrimitive !== null
          ? h(ToastPrimitive, {
            key: toast.id,
            text: toast.text,
            tone: toast.kind === 'success' ? 'success' : undefined,
            holdMs: toast.holdMs,
            onDone: () => dismissToast(toast.id),
          })
          : h(FallbackToast, {
            key: toast.id,
            text: toast.text,
            kind: toast.kind,
            holdMs: toast.holdMs,
            onDone: () => dismissToast(toast.id),
          }))

      const spinnerIcon = busy
        ? h('svg', { className: 'dsh-po-icon dsh-po-spin', viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true },
          h('circle', { cx: 8, cy: 8, r: 5.5, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.3, strokeWidth: 1.6 }),
          h('path', { d: 'M8 2.5a5.5 5.5 0 0 1 5.5 5.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
        : null
      const sparkleIcon = h('svg', { className: 'dsh-po-icon', viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true },
        h('path', { d: 'M8 1.3c.43 1.98 1.15 3.38 2.34 4.21 1.05.73 2.46 1.11 4.36 1.49-1.9.38-3.31.76-4.36 1.49C9.15 9.32 8.43 10.72 8 12.7c-.43-1.98-1.15-3.38-2.34-4.21C4.61 7.76 3.2 7.38 1.3 7 3.2 6.62 4.61 6.24 5.66 5.51 6.85 4.68 7.57 3.28 8 1.3z', fill: 'currentColor' }))

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'dsh-po-btn',
          disabled: !busy && Boolean(locked),
          'aria-label': busy ? '取消优化提示词' : '优化提示词',
          'aria-busy': busy ? 'true' : undefined,
          title: busy ? '正在优化提示词，点击可取消' : '用当前模型优化输入框里的提示词（不会自动发送）',
          onMouseDown: (event) => { event.preventDefault() },
          onClick: handleClick,
        }, busy ? spinnerIcon : sparkleIcon, h('span', null, busy ? '优化中' : '优化提示词')),
        toastElement,
      )
    }

    function createInjected(models, sessionId) {
      let store = EMPTY_MODEL_STORE
      try {
        const directory = models.directoryFor(sessionId)
        if (directory?.store && typeof directory.store.getSnapshot === 'function'
          && typeof directory.store.subscribe === 'function') {
          store = directory.store
        }
      } catch {
        store = EMPTY_MODEL_STORE
      }
      return {
        hooks: { modelDirectory: store },
        requestOptimize,
      }
    }

    function apply(ctx) {
      ctx.effect(() => installStyles(), 'prompt-optimizer: styles')
      ctx.inject(['slots', 'modelDirectories'], (scope) => {
        const models = scope.modelDirectories
        scope.slots.inject('conversation.input.right', () => scope.slots.register({
          name: 'conversation.input.right',
          id: 'prompt-optimizer',
          order: 60,
          inject: (sessionId) => createInjected(models, sessionId),
        }, PromptOptimizeButton))
      })
    }

    return {
      name: 'prompt-optimizer',
      inject: ['slots'],
      apply,
    }
  },
})
