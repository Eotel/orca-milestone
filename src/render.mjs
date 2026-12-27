import { truncate } from './truncate.mjs'

function escape(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

const AGENT_NAMES = { claude: 'Claude', codex: 'Codex' }
const AGENT_STATES = { working: '作業中', waiting: '入力待ち', blocked: '入力待ち', done: '待機中' }
const FOOTER = '<footer><button type="button" data-board>ボードを開く</button><p class="status" role="status"></p></footer>'
const TRUNCATED = '<p class="empty">一部を省略しています。ボードで全文を確認できます。</p>'
const NO_TRUNCATION = '<p class="empty" hidden></p>'
const KIB = 1024
const PANEL_LIMIT = 256 * KIB
const PREVIEW_LIMIT = 1024
const NEXT_TEXT_LIMIT = 640
const NEXT_PREVIEW_LIMIT = 160

const htmlBytes = (html) => Buffer.byteLength(JSON.stringify(html)) - 2
const preview = (text) => truncate(String(text), PREVIEW_LIMIT)

function nextPreview(text) {
  const value = String(text)
  return value.length > NEXT_TEXT_LIMIT ? truncate(value, NEXT_PREVIEW_LIMIT) : value
}

function renderRows(rows, render, budget = Infinity) {
  const rendered = []
  for (const row of rows) {
    const html = render(row)
    const bytes = budget === Infinity ? 0 : htmlBytes(html)
    if (bytes > budget) continue
    rendered.push(html)
    budget -= bytes
  }
  return rendered.join('')
}

function agentName(agent) {
  return AGENT_NAMES[agent] ?? String(agent ?? '')
}

function agentLabel(row) {
  const counts = Map.groupBy(row.agents, ({ agent, state }) => `${agentName(agent)} ${AGENT_STATES[state] ?? state}`)
  return [...counts].map(([label, agents]) => agents.length > 1 ? `${label} ×${agents.length}` : label).join('・')
}

function renderSteps(row, compact) {
  const steps = row.steps
  if (steps.source === 'none') return ''
  const percent = steps.total === 0 ? 0 : Math.round(steps.done / steps.total * 100)
  const open = steps.items.filter((item) => item.status !== 'done')
  const goal = compact && steps.goal ? preview(steps.goal) : steps.goal
  const items = renderRows(open, (item) => `<li class="${escape(item.status)}"><span class="mark" aria-hidden="true">${item.status === 'in_progress' ? '●' : '○'}</span><span>${escape(compact ? preview(item.text) : item.text)}</span></li>`,
    compact ? 24 * KIB : Infinity)
  return `<section class="steps-card" data-key="${escape(`steps\n${row.path}\n${goal}`)}"><div class="count"><span>step</span><strong>${escape(steps.done)} / ${escape(steps.total)}</strong></div>${goal ? `<p class="goal">${escape(goal)}</p>` : ''}<div class="bar" role="progressbar" aria-label="進捗" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><div style="width:${percent}%"></div></div><ol class="steps">${items}</ol></section>`
}

function openedAt(value, now) {
  const date = new Date(value)
  const today = new Date(now)
  return date.toDateString() === today.toDateString()
    ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    : `${date.getMonth() + 1}/${date.getDate()}`
}

function stoppedAt(value, now) {
  if (!value) return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  const date = new Date(ms)
  const today = new Date(now)
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  return date.toDateString() === today.toDateString()
    ? `${hm} 停止`
    : `${date.getMonth() + 1}/${date.getDate()} ${hm} 停止`
}

function renderQuestion(question, position, key, canAnswer) {
  const details = [question.context, question.impact].filter(Boolean)
    .map((text) => `<p class="question-detail">${escape(text)}</p>`).join('')
  const prompt = `<p class="${canAnswer ? 'ask' : 'ask-text'}">${escape(question.question)}</p>`
  if (!canAnswer) return `<div class="question">${prompt}${details}</div>`
  const buttons = question.options.map((option, index) => {
    const recommended = option.label === question.recommended ? '<span class="recommended">推奨</span>' : ''
    const label = `<span class="label">${escape(option.label)}${recommended}</span>`
    const description = option.description ? `<span class="description">${escape(option.description)}</span>` : ''
    return `<button type="button" class="action option" data-form="${escape(key)}" data-question="${position}" data-option="${index}" data-label="${escape(option.label)}" aria-pressed="false" aria-disabled="true">${label}${description}</button>`
  }).join('')
  const options = `<div class="options" role="group" aria-label="${escape(question.question)}">${buttons}</div>`
  return `<div class="question">${prompt}${details}${options}</div>`
}

function renderAsk(ask, now, mine, compact) {
  const key = `${ask.id}\n${ask.revision}`
  const card = mine ? 'ask-card' : ''
  const head = `<h2 class="count"><span>${mine ? 'ask' : `${escape(ask.waits_on)} への ask`}</span><time datetime="${escape(ask.opened_at)}">${openedAt(ask.opened_at, now)}</time></h2>`
  const canAnswer = ask.can_answer !== false
  const hasChoices = ask.questions.length > 0
  const body = hasChoices ? ask.questions.map((question, position) => renderQuestion(question, position, key, canAnswer)).join('')
    : `<p class="ask-text">${escape(ask.text)}</p>`
  const saved = ask.delivery?.status === 'saved' ? `<p class="delivery" role="status">${escape(ask.delivery.message)}</p>` : ''
  if (compact && htmlBytes(body) > 16 * KIB) {
    return `<section class="${card}" data-key="${escape(`ask\n${key}`)}">${head}${saved}<p class="ask-text">${escape(preview(ask.questions[0]?.question ?? ask.text))}</p></section>`
  }
  if (!canAnswer) return `<section class="${card}" data-key="${escape(`ask\n${key}`)}">${head}${saved}${body}</section>`
  const inputId = `answer-${escape(encodeURIComponent(key))}`
  const label = `<label class="answer-label" for="${inputId}">${hasChoices ? '自由記述・補足' : '回答'}</label>`
  const instructions = hasChoices ? `<p class="answer-hint" id="${inputId}-hint">自由記述だけでも送信できます。${ask.questions.length > 1 ? '選択肢で回答する場合はすべての質問で選択してください。' : ''}</p>` : ''
  const input = `<textarea id="${inputId}" data-text="${escape(key)}"${hasChoices ? ` aria-describedby="${inputId}-hint"` : ''} rows="${hasChoices ? 2 : 3}"></textarea>`
  return `<section class="next ${card}" data-key="${escape(`ask\n${key}`)}" data-ask="${escape(ask.id)}" data-revision="${escape(ask.revision)}">${head}${saved}${body}${label}${instructions}${input}<button type="button" class="submit" data-submit="${escape(key)}" data-count="${ask.questions.length}" disabled>回答を送信</button></section>`
}

function nextButton(row, index, content, ariaLabel) {
  return `<button type="button" class="action" data-next="${escape(row.next.id)}" data-path="${escape(row.path)}" data-index="${index}" aria-label="${escape(ariaLabel)}">${content}</button>`
}

function renderTrigger(next, now, { inline = false, compact = false } = {}) {
  const stopped = inline ? stoppedAt(next.stopped_at, now) : null
  const shown = compact ? nextPreview : String
  const done = typeof next.last_done_step === 'string' ? shown(next.last_done_step.trim()) : ''
  const message = typeof next.last_message === 'string' ? shown(next.last_message.trim()) : ''
  if (!stopped && !done && !message) return ''
  const parts = []
  if (inline) {
    const meta = []
    if (stopped) meta.push(`<time datetime="${escape(next.stopped_at)}">${escape(stopped)}</time>`)
    if (done) meta.push(`<span class="trigger-done-inline"><span class="trigger-tag">完了</span><span class="trigger-step" title="${escape(done)}">${escape(done)}</span></span>`)
    if (meta.length) parts.push(`<div class="trigger-meta">${meta.join('')}</div>`)
  } else if (done) {
    parts.push(`<p class="trigger-done"><span class="trigger-tag">完了</span><span class="trigger-step" title="${escape(done)}">${escape(done)}</span></p>`)
  }
  if (message) {
    const collapsible = message.length > (inline ? 54 : 78)
    parts.push(`<div class="trigger-body"><p class="trigger-message" aria-label="直前の発言">${escape(message)}</p>${collapsible ? `<button type="button" class="trigger-toggle" data-expand="${escape(next.id)}" aria-expanded="false">続きを表示</button>` : ''}</div>`)
  }
  return `<div class="trigger">${parts.join('')}</div>`
}

function renderNext(row, now, compact) {
  if (!row.next?.suggestions?.length) return ''
  const agent = agentName(row.next.agent)
  const stopped = stoppedAt(row.next.stopped_at, now)
  const head = stopped
    ? `<h2 class="count"><span>次の作業</span><time datetime="${escape(row.next.stopped_at)}">${escape(stopped)}</time></h2>`
    : '<h2>次の作業</h2>'
  const trigger = renderTrigger(row.next, now, { compact })
  const shown = compact ? nextPreview : String
  const actions = renderRows(row.next.suggestions.entries(), ([index, suggestion]) => {
    const prompt = shown(suggestion.prompt)
    const label = shown(suggestion.label || suggestion.prompt)
    return `<li class="suggestion"><p>${escape(prompt)}</p>${nextButton(row, index, `${agent} に送信`, `「${label}」を ${agent} に送信`)}</li>`
  }, compact ? 16 * KIB : Infinity)
  return `<section class="next proposal" data-key="${escape(`next\n${row.path}\n${row.next.id}`)}">${head}${trigger}<ol class="actions">${actions}</ol></section>`
}

function elapsed(value, now) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(value)) / 60_000))
  if (minutes < 60) return `${minutes}分経過`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}時間経過`
  return `${Math.floor(minutes / 1440)}日経過`
}

function renderTurn({ label, items }, now, compact) {
  if (items.length === 0) return ''
  const entries = renderRows(items, (item) => {
    const title = escape(compact ? preview(item.title) : item.title)
    return `<li class="turn-row" data-key="${escape(item.id)}"><div class="turn-head"${item.path ? ` role="button" tabindex="0" data-open="${escape(item.path)}"` : ''}><span class="dot attention"></span><span class="name">${escape(item.workspace)}</span><span class="age">${elapsed(item.opened_at, now)}</span><span class="title" title="${title}">${title}</span></div></li>`
  }, compact ? 40 * KIB : Infinity)
  return `<section class="turn"><h2 class="count"><span>${escape(compact ? preview(label) : label)}</span><span>${items.length}</span></h2><ol class="rows">${entries}</ol></section>`
}

function renderOther(row, now) {
  const steps = row.steps.source === 'none' ? '' : `<span class="of">step ${escape(row.steps.done)} / ${escape(row.steps.total)}</span>`
  const first = row.next?.suggestions?.[0]
  const agent = first ? agentName(row.next.agent) : ''
  const next = first
    ? `<div class="next row-next" data-key="${escape(`next\n${row.path}\n${row.next.id}`)}">${renderTrigger(row.next, now, { inline: true })}<div class="suggestion"><p>${escape(first.prompt)}</p>${nextButton(row, 0, `${agent} に送信`, `${row.workspace} の ${agent} に「${first.label || first.prompt}」を送信`)}</div></div>`
    : ''
  const state = row.agents.some((agent) => agent.state === 'working') ? 'working' : row.agents.some((agent) => ['waiting', 'blocked'].includes(agent.state)) ? 'waiting' : 'done'
  return `<li class="row ${state}" data-key="${escape(row.path)}"><div class="head" role="button" tabindex="0" data-open="${escape(row.path)}"><span class="dot ${state}"></span><span class="name">${escape(row.workspace)}</span><span class="row-agent">${escape(agentLabel(row))}</span>${steps}</div>${next}</li>`
}

function renderPanel(model, compact = false) {
  const row = model.focused
  const shown = (text) => escape(compact ? preview(text) : text)
  const header = row ? `<header><h1>${shown(row.workspace)}</h1><span class="agent ${shown(row.agents[0]?.state ?? '')}">${shown(agentLabel(row))}</span></header>` : ''
  const mine = new Set(model.turn.items.map((item) => item.id))
  const sorted = row ? [...row.asks].sort((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at)) : []
  const asks = renderRows(sorted, (ask) => renderAsk(ask, model.now, mine.has(ask.id), compact), compact ? 64 * KIB : Infinity)
  const work = row ? renderSteps(row, compact) + renderNext(row, model.now, compact) : ''
  const entries = renderRows(model.others, (item) => {
    const html = renderOther(item, model.now)
    return compact && htmlBytes(html) > 8 * KIB ? renderOther({ ...item, next: null }, model.now) : html
  }, compact ? 56 * KIB : Infinity)
  const others = entries ? `<section class="others"><h2>ほかの workspace</h2><ol class="rows">${entries}</ol></section>` : ''
  const scope = row ? ` data-workspace="${escape(preview(row.path))}"` : ''
  return `<main${scope}${compact ? ' data-compact' : ''}>${header}${compact ? TRUNCATED : NO_TRUNCATION}${asks}${work}${renderTurn(model.turn, model.now, compact)}${others}</main>${FOOTER}`
}

export function renderUnavailable(boardUrl) {
  const message = boardUrl ? `ボードに接続できません ${escape(preview(boardUrl))}` : 'パネルを更新できません'
  return `<main><p class="empty">${message}</p></main>${FOOTER}`
}

export function renderBody(model) {
  const html = renderPanel(model)
  if (Buffer.byteLength(JSON.stringify({ html })) <= PANEL_LIMIT) return html
  return renderPanel(model, true)
}
