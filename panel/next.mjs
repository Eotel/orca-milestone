export const SETTLE_MS = 1500

const REFUSALS = {
  stale: '次の作業が変わったため送信しませんでした。',
  typing: '入力欄に未送信のテキストがあるため送信しませんでした。',
  changed: 'ask が変わったため送信しませんでした。',
  timeout: '送信の結果を確認できませんでした。',
  failed: '送信に失敗しました。'
}

const UNREPEATABLE = new Set(['changed', 'timeout'])
const repeatable = (outcome) => !outcome?.sent && !UNREPEATABLE.has(outcome?.reason)

function refusalOf({ reason, message }) {
  return reason === 'failed' && message ? REFUSALS.failed + message : REFUSALS[reason] ?? REFUSALS.failed
}

function statusOf(waiting, outcome) {
  if (waiting) return { state: 'sending', text: '送信中…' }
  if (outcome?.sent === true) return { state: 'sent', text: outcome.message ?? '送信しました。' }
  if (outcome?.sent === false) return { state: 'refused', text: refusalOf(outcome) }
  return null
}

function offerOf(element) {
  return element.getAttribute('data-next') ?? element.getAttribute('data-form') ?? element.getAttribute('data-submit')
}

export function sendOnPress(root, send, { answerAsk, now = Date.now, settleMs = SETTLE_MS, later = setTimeout } = {}) {
  const picks = new Map()
  const drafts = new Map()
  const arrived = new Map()
  const outcomes = new Map()
  const pending = new Set()
  const expanded = new Set()
  let workspace
  const settling = (offer) => now() - (arrived.get(offer) ?? -Infinity) < settleMs
  const locked = (offer) => settling(offer) || pending.has(offer) || !repeatable(outcomes.get(offer))
  for (const element of root.querySelectorAll('[data-next], [data-form], [data-submit]')) arrived.set(offerOf(element), -Infinity)

  function settle() {
    const main = root.querySelector('main[data-workspace]')
    const currentWorkspace = main?.dataset.workspace
    const preserveDrafts = currentWorkspace === workspace && main?.hasAttribute('data-compact')
    workspace = currentWorkspace
    const shown = new Set([...root.querySelectorAll('[data-next], [data-form], [data-submit]')].map(offerOf))
    for (const offer of arrived.keys()) {
      if (shown.has(offer) || (preserveDrafts && (drafts.has(offer) || picks.has(offer)))) continue
      arrived.delete(offer)
      picks.delete(offer)
      drafts.delete(offer)
      expanded.delete(offer)
      if (outcomes.get(offer)?.reason !== 'timeout') outcomes.delete(offer)
    }
    for (const offer of shown) {
      if (arrived.has(offer)) continue
      arrived.set(offer, now())
      later(restore, settleMs + 50)
    }
  }

  function restore() {
    settle()
    for (const next of root.querySelectorAll('.next')) {
      const control = next.querySelector('[data-next], [data-submit]')
      if (!control) continue
      const key = offerOf(control)
      const outcome = outcomes.get(key)
      next.classList.toggle('settling', settling(key))
      next.classList.toggle('busy', pending.has(key) || !repeatable(outcome))
      for (const option of next.querySelectorAll('[data-option]')) {
        const chosen = picks.get(key)?.[Number(option.dataset.question)] === Number(option.dataset.option)
        option.classList.toggle('chosen', chosen)
        option.setAttribute('aria-pressed', String(chosen))
        option.setAttribute('aria-disabled', String(locked(key)))
      }
      const textarea = next.querySelector('textarea')
      const draft = drafts.get(key) ?? ''
      if (textarea && textarea.value !== draft) textarea.value = draft
      const submit = next.querySelector('[data-submit]')
      if (submit) {
        const count = Number(submit.dataset.count)
        const picked = (picks.get(key) ?? []).filter((pick) => pick !== undefined).length
        const complete = picked === 0 ? Boolean(draft.trim()) : picked === count
        submit.disabled = !complete || locked(key)
      }
      const toggle = next.querySelector('[data-expand]')
      if (toggle) {
        const open = expanded.has(toggle.dataset.expand)
        const message = next.querySelector('.trigger-message')
        message?.classList.toggle('expanded', open)
        toggle.setAttribute('aria-expanded', String(open))
        toggle.textContent = open ? '折りたたむ' : '続きを表示'
        if (message && message.clientHeight > 0 && !open) {
          toggle.hidden = message.scrollHeight <= message.clientHeight + 1
        } else {
          toggle.hidden = false
        }
      }
      const sending = pending.has(key) || outcome?.sent === true
      for (const button of next.querySelectorAll('[data-next], [data-submit]')) {
        if (button.hasAttribute('data-next')) button.disabled = locked(key)
        button.classList.toggle('sending', sending && (button.hasAttribute('data-submit') || Number(button.dataset.index) === outcome?.index))
      }
      const shown = statusOf(pending.has(key), outcome)
      if (shown) {
        let status = next.querySelector('.status')
        if (!status) {
          status = next.ownerDocument.createElement('p')
          status.className = 'status'
          status.setAttribute('role', 'status')
          next.appendChild(status)
        }
        status.dataset.state = shown.state
        status.textContent = shown.text
      } else {
        next.querySelector('.status')?.remove()
      }
    }
  }

  async function deliver(element, request, answer) {
    const key = offerOf(element)
    pending.add(key)
    outcomes.set(key, { index: request.index })
    restore()
    let result
    try { result = await (answer ? answerAsk(request) : send(request)) } catch (error) { result = { sent: false, reason: error?.code === 'timeout' ? 'timeout' : 'failed' } }
    pending.delete(key)
    outcomes.set(key, { ...result, index: request.index })
    restore()
  }

  root.addEventListener('input', (event) => {
    if (!event.target.matches('[data-text]')) return
    drafts.set(event.target.dataset.text, event.target.value)
    restore()
  })

  root.addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-expand]')
    if (toggle) {
      const id = toggle.dataset.expand
      if (expanded.has(id)) expanded.delete(id)
      else expanded.add(id)
      restore()
      return
    }
    const pressed = event.target.closest('[data-next], [data-form], [data-submit]')
    if (!pressed) return
    const key = offerOf(pressed)
    if (locked(key)) return
    if (pressed.hasAttribute('data-option')) {
      const chosen = picks.get(key) ?? []
      const question = Number(pressed.dataset.question)
      const option = Number(pressed.dataset.option)
      chosen[question] = chosen[question] === option ? undefined : option
      picks.set(key, chosen)
      restore()
      return
    }
    if (pressed.hasAttribute('data-submit')) {
      if (pressed.disabled) return
      const card = pressed.closest('[data-ask]')
      const answers = [...card.querySelectorAll('[data-option][aria-pressed="true"]')].map((option) => ({
        question: Number(option.dataset.question), label: option.dataset.label
      }))
      void deliver(pressed, { id: card.dataset.ask, revision: Number(card.dataset.revision), answers, text: drafts.get(key) ?? '' }, true)
      return
    }
    void deliver(pressed, { path: pressed.dataset.path, offer: pressed.dataset.next, index: Number(pressed.dataset.index) }, false)
  })

  restore()
  return { restore }
}
