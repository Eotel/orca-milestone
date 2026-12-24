import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { patchChildren } from '../panel/patch.mjs'
import { sendOnPress } from '../panel/next.mjs'
import { ask as askFixture, flush, harness, turnItem as turnFixture, workspace } from './core-fixture.mjs'

const documentOf = (h) => new JSDOM(h.html()).window.document

test('a 300-character turn title fits the status bar and leaves the ask visible', async (t) => {
  const h = harness(t, {
    workspaces: [workspace('app', { asks: [askFixture()] })],
    items: [turnFixture({ title: '📝'.repeat(300) })]
  })
  await h.worker.start()
  assert.ok(documentOf(h).querySelector('[data-ask="ask:a"]'))
  assert.equal(h.status().tone, 'warning')
  assert.ok(h.status().tooltip.startsWith('app\n📝'))
  assert.ok(h.status().tooltip.endsWith('📝…'))
  assert.ok(h.status().tooltip.length <= 256)
})

test('a status bar rejection leaves the panel usable even at startup and during later refreshes', async (t) => {
  const h = harness(t, {
    workspaces: [workspace('app', { asks: [askFixture()] })],
    statusError: new Error('status bar unavailable')
  })
  assert.match((await h.worker.view()).html, /公開の時期は？/)
  assert.ok(documentOf(h).querySelector('.steps-card'))
  h.state.workspaces = [workspace('app', { asks: [askFixture({ questions: [], text: 'Updated ask' })] })]
  await h.worker.refresh()
  assert.match(h.html(), /Updated ask/)
  assert.doesNotMatch(h.html(), /ボードに接続できません/)
})

test('a host failure before the first update returns a usable panel and recovers', async (t) => {
  const h = harness(t)
  const call = h.orca.host.call
  h.orca.host.call = (method, params) => {
    if (method === 'workspace.list') throw new Error('workspace list unavailable')
    return call(method, params)
  }
  const doc = new JSDOM().window.document
  patchChildren(doc.body, (await h.worker.view()).html)
  assert.equal(doc.querySelector('main').textContent, 'パネルを更新できません')
  assert.ok(doc.querySelector('[data-board]'))

  h.orca.host.call = call
  await h.worker.refresh()
  assert.match((await h.worker.view()).html, /Core goal/)
  assert.equal((await h.worker.view()).html, h.html())
})

test('an oversized panel still sends bounded HTML with current asks and work', async (t) => {
  const largeBody = '長い本文 <>&"\n'.repeat(25_000)
  const h = harness(t, {
    workspaces: [workspace('app', { asks: [
      askFixture({ questions: [], text: largeBody }),
      askFixture({ id: 'ask:older', opened_at: '2026-11-18T10:00:00+09:00', questions: [], text: 'Another ask' })
    ] }), ...Array.from({ length: 800 }, (_, index) => workspace(`other-${index}`))],
    items: [turnFixture()]
  })
  await h.worker.start()
  assert.ok(Buffer.byteLength(JSON.stringify({ html: h.html() })) <= 256 * 1024)
  const doc = documentOf(h)
  assert.match(doc.querySelector('.ask-card').textContent, /長い本文 <>&"/)
  assert.match(doc.querySelector('.ask-card').textContent, /…/)
  assert.match(doc.querySelector('[data-ask="ask:older"]').textContent, /Another ask/)
  assert.ok(doc.querySelector('.steps-card'))
  assert.ok(doc.querySelector('.turn-row [data-open]'))
  assert.ok(doc.querySelector('.others .row [data-open]'))
  assert.ok(doc.querySelector('[data-board]'))
  assert.equal((await h.worker.view()).html, h.html())
  h.state.workspaces = [workspace('app', { asks: [askFixture()] })]
  await h.worker.refresh()
  assert.ok(documentOf(h).querySelector('[data-ask="ask:a"] [data-option]'))
})

test('a large focused next offer keeps its actions in an oversized panel', async (t) => {
  const longText = '長い本文 <>&"\n'.repeat(6000)
  const row = workspace('app', {
    steps: { source: 'tasks', done: 1, total: 21, goal: longText,
      items: Array.from({ length: 20 }, () => ({ text: longText, status: 'pending' })) },
    next: {
      id: 'offer:app', agent: 'codex', stopped_at: '2026-11-18T11:30:00+09:00',
      last_done_step: longText, last_message: longText, suggestions: [
        { prompt: longText }, { label: 'Run tests', prompt: 'Run the focused tests' }
      ]
    }
  })
  const h = harness(t, { workspaces: [row] })
  await h.worker.start()
  assert.ok(Buffer.byteLength(JSON.stringify({ html: h.html() })) <= 256 * 1024)
  const doc = documentOf(h)
  assert.ok(doc.querySelector('main[data-compact]'))
  assert.ok(doc.querySelector('.steps-card'))
  const card = doc.querySelector('.proposal')
  assert.ok(card?.querySelector('time'))
  assert.match(card.querySelector('.trigger-message').textContent, /…$/)
  assert.match(card.querySelector('.suggestion p').textContent, /…$/)
  assert.equal(card.querySelectorAll('[data-next]').length, 2)

  sendOnPress(doc.body, h.worker.sendNext)
  card.querySelector('[data-index="1"]').click()
  await flush()
  const [url, request] = h.requests.find(([, init]) => init.method === 'POST')
  assert.equal(url, 'http://board.test/api/v1/workspaces/next')
  assert.deepEqual(JSON.parse(request.body), { path: '/work/app', offer: 'offer:app', index: 1 })
})

test('a reply retains its field and focus when an oversized update needs a notice', async (t) => {
  const h = harness(t, { workspaces: [workspace('app', { asks: [askFixture()] })] })
  await h.worker.start()
  const doc = documentOf(h)
  const input = doc.querySelector('textarea')
  input.value = 'Draft reply'
  input.focus()
  h.state.workspaces.push(workspace('other', {
    next: { id: 'long', agent: 'codex', suggestions: [{ label: 'Next step', prompt: 'Detail '.repeat(50_000) }] }
  }))
  await h.worker.refresh()
  patchChildren(doc.body, h.html())
  assert.equal(doc.querySelector('textarea'), input)
  assert.equal(doc.activeElement, input)
  assert.equal(input.value, 'Draft reply')
})

test('a temporarily summarized ask restores the selected option and draft at the same revision', async (t) => {
  const question = { ...askFixture().questions[0], context: 'Detail '.repeat(2600) }
  const h = harness(t, { workspaces: [workspace('app', { asks: [askFixture({ questions: [question] })] })] })
  await h.worker.start()
  const doc = documentOf(h)
  const presses = sendOnPress(doc.body, () => {}, { settleMs: 0, later: () => {} })
  const input = doc.querySelector('textarea')
  input.value = 'Draft reply'
  input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }))
  doc.querySelector('[data-option]').click()
  h.state.workspaces.push(workspace('other', {
    next: { id: 'long', agent: 'codex', suggestions: [{ label: 'Next step', prompt: 'Detail '.repeat(50_000) }] }
  }))
  await h.worker.refresh()
  patchChildren(doc.body, h.html())
  presses.restore()
  assert.equal(doc.querySelector('textarea'), null)
  h.state.workspaces.pop()
  await h.worker.refresh()
  patchChildren(doc.body, h.html())
  presses.restore()
  assert.equal(doc.querySelector('textarea').value, 'Draft reply')
  assert.equal(doc.querySelector('[data-option]').getAttribute('aria-pressed'), 'true')
})

test('omitting earlier asks preserves the focused answer control and caret', async (t) => {
  const otherAsks = Array.from({ length: 5 }, (_, index) => askFixture({ id: `ask:large-${index}`, text: 'Detail '.repeat(2050), questions: [] }))
  const h = harness(t, { workspaces: [workspace('app', { asks: [
    ...otherAsks, askFixture({ opened_at: '2026-11-17T10:00:00+09:00' })
  ] })] })
  await h.worker.start()
  const doc = documentOf(h)
  const input = doc.querySelector('[data-ask="ask:a"] textarea')
  input.value = 'Draft reply'
  input.focus()
  input.setSelectionRange(3, 7)
  h.state.workspaces.push(workspace('other', {
    next: { id: 'long', agent: 'codex', suggestions: [{ label: 'Next step', prompt: 'Detail '.repeat(50_000) }] }
  }))
  await h.worker.refresh()
  patchChildren(doc.body, h.html())
  assert.equal(doc.querySelector('[data-ask="ask:large-4"]'), null)
  assert.equal(doc.querySelector('[data-ask="ask:a"] textarea'), input)
  assert.equal(doc.activeElement, input)
  assert.deepEqual([input.selectionStart, input.selectionEnd], [3, 7])
})

test('start reads both core resources and renders the focused path, posting only changed HTML', async (t) => {
  const h = harness(t)
  await h.worker.start()
  assert.deepEqual(h.requests.filter(([url]) => !url.endsWith('/events')).map(([url]) => url), [
    'http://board.test/api/v1/turn', 'http://board.test/api/v1/workspaces?focus=%2Fwork%2Fapp'
  ])
  const doc = documentOf(h)
  assert.equal(doc.querySelector('h1').textContent, 'app')
  assert.equal(doc.querySelector('.agent').textContent, 'Claude 作業中')
  assert.match(doc.querySelector('.steps-card').textContent, /1 \/ 3/)
  assert.equal(doc.querySelector('.goal').textContent, 'Core goal')
  assert.equal(doc.querySelectorAll('.steps li').length, 2)
  assert.equal(doc.querySelectorAll('.turn .turn-row').length, 1)
  assert.ok(!doc.querySelector('.steps-card').textContent.includes('Read spec'))
  await h.worker.refresh()
  assert.equal(h.posts.length, 1)
  h.state.workspaces = [workspace('app', { steps: { source: 'none', goal: null, done: 0, total: 0, items: [] } })]
  await h.worker.refresh()
  assert.equal(h.posts.length, 2)
  assert.equal(documentOf(h).querySelector('.steps-card'), null)
})

test('turn count updates the status bar, opens the oldest reachable item, hides on zero and reports an outage', async (t) => {
  const h = harness(t, { items: [
    { ...workspace(), title: 'Remote oldest', path: null, opened_at: '2026-11-17T12:00:00+09:00' },
    { ...workspace(), title: 'Local next', opened_at: '2026-11-18T10:00:00+09:00' }
  ] })
  await h.worker.start()
  assert.deepEqual(h.status(), { id: 'turn', text: 'Owner の番 2', tone: 'warning', tooltip: 'app\nRemote oldest', visible: true })
  assert.deepEqual(await h.worker.openTurn(), { opened: true })
  assert.deepEqual(h.calls.at(-1), ['workspace.open', { workspaceId: 'identity:app' }])
  h.state.items = []
  await h.worker.refresh()
  assert.deepEqual(h.status(), { id: 'turn', visible: false })
  assert.deepEqual(await h.worker.openTurn(), { opened: false })
  h.state.offline = true
  await h.worker.refresh()
  assert.match(h.html(), /ボードに接続できません.*http:\/\/board.test/)
  assert.ok(documentOf(h).querySelector('[data-board]'), 'the board entry remains available during an outage')
  assert.deepEqual(h.status(), { id: 'turn', text: 'ボード未接続', tone: 'danger', tooltip: 'ボードに接続できません http://board.test', visible: true })
  h.state.offline = false
  await h.worker.refresh()
  assert.match(h.html(), /Core goal/)
})

test('the status bar adds the project exception count and opens Portfolio when nothing else waits', async (t) => {
  const cliCalls = []
  const h = harness(t, { exceptions: 121, runCli: async (_cli, args) => {
    cliCalls.push(args)
    return { ok: true, result: { tabs: [] } }
  } })
  await h.worker.start()
  assert.equal(h.status().text, 'Owner の番 1・例外 121')
  h.state.items = []
  await h.worker.refresh()
  assert.deepEqual(h.status(), { id: 'turn', text: '例外 121', tone: 'warning', tooltip: 'Portfolio を開く', visible: true })
  assert.deepEqual(await h.worker.openTurn(), { opened: true })
  assert.deepEqual(cliCalls.at(-1), ['tab', 'create', '--url', 'http://board.test/?view=portfolio', '--worktree', 'path:/work/app', '--json'])
  h.state.exceptions = null
  await h.worker.refresh()
  assert.deepEqual(h.status(), { id: 'turn', visible: false })
})

test('changed SSE, all agent events, focused workspace events and the 30 second fallback debounce refreshes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const h = harness(t)
  await h.worker.start()
  const reads = () => h.requests.filter(([url]) => url.endsWith('/turn')).length
  h.changed()
  h.worker.agentChanged({ paneKey: 'p', state: 'working' })
  h.worker.agentChanged({ paneKey: 'p', state: 'working' })
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(149)
  assert.equal(reads(), 1)
  t.mock.timers.tick(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reads(), 2)
  h.state.workspaces.push(workspace('other', { agents: [{ agent: 'codex', state: 'blocked' }] }))
  h.state.hostRows.push({ id: 'identity:other', name: 'other', path: '/work/other', hostId: 'local' })
  h.worker.workspaceChanged({ context: { workspaceId: 'identity:other', displayName: 'wrong name' } })
  t.mock.timers.tick(150)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(documentOf(h).querySelector('h1').textContent, 'other')
  assert.equal(documentOf(h).querySelector('.agent').textContent, 'Codex 入力待ち')
  assert.equal(h.requests.at(-1)[0], 'http://board.test/api/v1/workspaces?focus=%2Fwork%2Fother')
  h.worker.agentChanged({ paneKey: 'p', state: 'working' })
  t.mock.timers.tick(150)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reads(), 4, 'even a repeated state event reads core')
  t.mock.timers.tick(30000)
  t.mock.timers.tick(150)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reads(), 5)
  h.worker.workspaceChanged({ context: null })
  t.mock.timers.tick(150)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(documentOf(h).querySelector('h1'), null)
})

test('a refresh in flight coalesces further requests into one later refresh', async (t) => {
  const h = harness(t)
  await h.worker.start()
  let release
  h.state.readGate = new Promise((resolve) => { release = resolve })
  const first = h.worker.refresh()
  await new Promise((resolve) => setImmediate(resolve))
  const reads = () => h.requests.filter(([url]) => url.endsWith('/turn')).length
  const second = h.worker.refresh()
  const third = h.worker.refresh()
  assert.equal(reads(), 2)
  release()
  await Promise.all([first, second, third])
  assert.equal(reads(), 3)
})

test('a workspace switch ignores details that arrive for the previous focus', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const h = harness(t)
  await h.worker.start()
  const postCount = h.posts.length
  let release
  h.state.readGate = new Promise((resolve) => { release = resolve })
  h.state.workspaces = [
    workspace('app', { steps: { source: 'none', goal: null, done: 0, total: 0, items: [] } }),
    workspace('other')
  ]
  h.state.hostRows.push({ id: 'identity:other', name: 'other', path: '/work/other', hostId: 'local' })
  const stale = h.worker.refresh()
  await new Promise((resolve) => setImmediate(resolve))
  h.worker.workspaceChanged({ context: { workspaceId: 'identity:other' } })
  release()
  await stale
  assert.equal(h.posts.length, postCount)
  t.mock.timers.tick(150)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(documentOf(h).querySelector('h1').textContent, 'other')
})

test('asks precede steps newest first, preserve questions and recommended labels, and escape core text', async (t) => {
  const { ask } = await import('./core-fixture.mjs')
  const h = harness(t, { workspaces: [workspace('app', { asks: [
    ask({ id: 'ask:old', opened_at: '2026-11-16T10:00:00+09:00', questions: [], text: '<script>free text</script>', waits_on: 'triage' }),
    ask({ title: 'Newer', questions: [ask().questions[0], { ...ask().questions[0], question: '表示場所は？' }] })
  ] })] })
  await h.worker.start()
  const doc = documentOf(h)
  const cards = [...doc.querySelectorAll('[data-ask]')]
  assert.deepEqual(cards.map((card) => card.dataset.ask), ['ask:a', 'ask:old'])
  assert.deepEqual(cards.map((card) => [card.classList.contains('ask-card'), card.querySelector('h2 span').textContent]),
    [[true, 'ask'], [false, 'triage への ask']], 'only an ask in the turn list is marked as the owner\'s')
  assert.equal(cards[0].querySelector('time').textContent, new Date(ask().opened_at).toTimeString().slice(0, 5))
  assert.equal(cards[1].querySelector('time').textContent, '11/16')
  assert.equal(cards[0].querySelectorAll('.question').length, 2)
  assert.equal(cards[0].querySelectorAll('.recommended').length, 2)
  assert.match(cards[0].textContent, /すぐに公開/)
  assert.ok(cards[0].querySelector('[data-submit]').disabled)
  assert.ok(cards[1].querySelector('textarea'))
  assert.equal(cards[1].querySelector('script'), null)
  assert.match(cards[1].textContent, /<script>free text<\/script>/)
  assert.ok(h.html().indexOf('ask-card') < h.html().indexOf('steps-card'))
})

test('turn rows show elapsed ages and openable paths; other rows use core counts and done offers first', async (t) => {
  const { turnItem } = await import('./core-fixture.mjs')
  const briefSteps = { source: 'brief', goal: null, done: 0, total: 3, items: [] }
  const h = harness(t, { items: [
    turnItem({ path: null, workspace: 'remote', opened_at: '2026-11-16T12:00:00+09:00' }),
    turnItem({ workspace: 'busy', path: '/work/busy', opened_at: '2026-11-18T10:00:00+09:00' }),
    turnItem({ opened_at: '2026-11-18T11:48:00+09:00' })
  ], workspaces: [
    workspace(), workspace('busy'), workspace('empty', { agents: [], steps: { source: 'none', done: 0, total: 0, items: [] } }),
    workspace('ready', { agents: [{ agent: 'codex', state: 'done' }], next: { id: 'offer:r', agent: 'codex', suggestions: [{ label: '送る', prompt: 'Core prompt' }] } }),
    workspace('steps-only', { agents: [] }),
    workspace('brief-only', { agents: [], steps: briefSteps }),
    workspace('active-brief', { steps: briefSteps }),
    workspace('finished', { agents: [], steps: { source: 'tasks', goal: null, done: 5, total: 5, items: [] } }),
    workspace('agent-only', { steps: { source: 'none', goal: null, done: 0, total: 0, items: [] } }),
    workspace('pair', { agents: [{ agent: 'claude', state: 'done' }, { agent: 'claude', state: 'done' }] }),
    workspace('asking', { agents: [{ agent: 'claude', state: 'waiting' }], steps: { source: 'none', goal: null, done: 0, total: 0, items: [] } })
  ] })
  await h.worker.start()
  const doc = documentOf(h)
  assert.deepEqual([...doc.querySelectorAll('.turn .age')].map((node) => node.textContent), ['2日経過', '2時間経過', '12分経過'])
  assert.equal(doc.querySelector('.turn h2 span:last-child').textContent, '3')
  assert.equal(doc.querySelectorAll('.turn [data-open]').length, 2)
  assert.equal(doc.querySelector('.turn h2 span').textContent, 'Owner の番')
  assert.equal(doc.querySelector('.turn .title').textContent, 'Review the design')
  assert.deepEqual([...doc.querySelectorAll('.others .name')].map((node) => node.textContent), ['asking', 'ready', 'busy', 'steps-only', 'active-brief', 'pair'])
  assert.equal(doc.querySelector('.others [data-key="/work/pair"] .row-agent').textContent, 'Claude 待機中 ×2')
  const ready = doc.querySelector('.others [data-key="/work/ready"]')
  assert.match(ready.textContent, /Codex 待機中.*step 1 \/ 3.*Core prompt.*Codex に送信/s)
  assert.equal(ready.querySelector('[data-next]').dataset.path, '/work/ready')
  assert.equal(ready.querySelector('[data-next]').dataset.index, '0')
  assert.equal(doc.querySelector('[data-board]').textContent, 'ボードを開く')
})

test('next and ask submits go through core, preserving refusal reasons and refreshing after revision conflict', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const h = harness(t)
  await h.worker.start()
  for (const [reason, status] of [['stale', 200], ['typing', 200], ['failed', 502]]) {
    h.state.postResult = { sent: false, reason }
    h.state.postStatus = status
    assert.deepEqual(await h.worker.sendNext({ path: '/work/app', offer: 'abc', index: 0 }), { sent: false, reason })
  }
  h.state.postResult = { error: 'revision changed' }
  h.state.postStatus = 409
  assert.deepEqual(await h.worker.answerAsk({ id: 'ask:a', revision: 3, answers: [{ question: 0, label: '今週' }], text: '' }), { sent: false, reason: 'changed', message: 'revision changed' })
  const before = h.requests.length
  t.mock.timers.tick(150)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.requests.length, before + 2)
  h.state.postError = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  assert.equal((await h.worker.answerAsk({ id: 'ask:a', revision: 4, answers: [], text: '公開します' })).reason, 'timeout')
  h.state.postError = null
  h.state.postResult = { output: 'sent' }
  h.state.postStatus = 200
  assert.deepEqual(await h.worker.answerAsk({ id: 'ask:a', revision: 4, answers: [], text: '公開します' }), { sent: true })
  assert.deepEqual(JSON.parse(h.requests.at(-1)[1].body), { revision: 4, answers: [], text: '公開します' })
  h.state.postResult = { output: '', warning: '回答は保存済みです。指揮が担当に届けます。', delivery: { status: 'saved' } }
  assert.deepEqual(await h.worker.answerAsk({ id: 'ask:a', revision: 4, answers: [], text: '公開します' }),
    { sent: true, message: '回答は保存済みです。指揮が担当に届けます。' })
})

test('board opens in the configured workspace and switches its matching browser tab', async (t) => {
  const cliCalls = []
  const h = harness(t, { settings: { boardWorkspace: 'control' }, hostRows: [
    { id: 'identity:app', name: 'app', path: '/work/app', hostId: 'local' },
    { id: 'identity:control', name: 'control', path: '/work/control', hostId: 'local' }
  ], runCli: async (cli, args) => {
    cliCalls.push([cli, args])
    if (args[1] === 'list') return { ok: true, result: { tabs: [
      { browserPageId: 'wrong', url: 'http://other.test' },
      { browserPageId: 'board-page', url: 'http://board.test/commitments' }
    ] } }
    return { ok: true, result: { switched: 1, browserPageId: 'board-page' } }
  } })
  await h.worker.start()
  assert.deepEqual(await h.worker.openBoard(), { opened: true })
  assert.deepEqual(h.calls.filter(([method]) => method === 'workspace.open'), [['workspace.open', { workspaceId: 'identity:control' }]])
  assert.deepEqual(cliCalls, [
    ['bundled-orca', ['tab', 'list', '--worktree', 'path:/work/control', '--json']],
    ['bundled-orca', ['tab', 'switch', '--page', 'board-page', '--worktree', 'path:/work/control', '--focus', '--json']]
  ])
})

test('the status bar counts the focused workspace asks and opens its oldest in the existing board tab', async (t) => {
  const cliCalls = []
  const h = harness(t, {
    workspaces: [workspace('app', { asks: [
      askFixture({ id: 'new' }), askFixture({ id: 'ask:old & local' }), askFixture({ id: 'other-owner' })
    ] })],
    items: [
      turnFixture({ id: 'elsewhere', workspace: 'elsewhere', path: '/work/elsewhere' }),
      turnFixture({ id: 'ask:old & local', title: 'Confirm changes', path: null }),
      turnFixture({ id: 'new' })
    ],
    settings: { boardWorkspace: 'control' },
    hostRows: [
      { id: 'identity:app', name: 'app', path: '/work/app' },
      { id: 'identity:control', name: 'control', path: '/work/control' },
      { id: 'identity:elsewhere', name: 'elsewhere', path: '/work/elsewhere' }
    ],
    runCli: async (_cli, args) => {
      cliCalls.push(args)
      return { ok: true, result: { tabs: [
        { browserPageId: 'similar-origin', url: 'http://board.test.example/commitments' },
        { browserPageId: 'board-page', url: 'http://board.test/?commitment=another' }
      ] } }
    }
  })
  await h.worker.start()
  assert.equal(h.status().text, 'この作業場の ask 2 件')
  assert.equal(h.status().tooltip, 'app\nConfirm changes')
  assert.deepEqual(await h.worker.openTurn(), { opened: true })
  assert.deepEqual(cliCalls[0], ['tab', 'list', '--worktree', 'path:/work/control', '--json'])
  assert.deepEqual(cliCalls[1].slice(0, 2), ['eval', '--expression'])
  assert.match(cliCalls[1][2], /commitment=ask%3Aold\+%26\+local/)
  assert.match(cliCalls[1][2], /PopStateEvent/)
  assert.deepEqual(cliCalls[1].slice(3), ['--page', 'board-page', '--expect-url', 'http://board.test/?commitment=another', '--worktree', 'path:/work/control', '--json'])
  assert.deepEqual(cliCalls[2], ['tab', 'switch', '--page', 'board-page', '--worktree', 'path:/work/control', '--focus', '--json'])
  h.worker.workspaceChanged({ context: { workspaceId: 'identity:elsewhere' } })
  assert.deepEqual(await h.worker.openTurn(), { opened: true })
  assert.equal(h.status().text, 'Owner の番 3')
  assert.deepEqual(h.calls.at(-1), ['workspace.open', { workspaceId: 'identity:elsewhere' }])
  assert.equal(cliCalls.length, 3)
})

test('the status bar creates a board tab with the focused ask selected when none is open', async (t) => {
  const cliCalls = []
  const h = harness(t, {
    workspaces: [workspace('app', { asks: [askFixture()] })],
    runCli: async (_cli, args) => {
      cliCalls.push(args)
      return { ok: true, result: { tabs: [] } }
    }
  })
  assert.deepEqual(await h.worker.openTurn(), { opened: true })
  assert.deepEqual(cliCalls.at(-1), ['tab', 'create', '--url', 'http://board.test/?commitment=ask%3Aa', '--worktree', 'path:/work/app', '--json'])
})

test('a failed board navigation rejects the status bar command so Orca can display an error', async (t) => {
  const h = harness(t, {
    workspaces: [workspace('app', { asks: [askFixture()] })],
    runCli: async (_cli, args) => args[1] === 'list'
      ? { ok: true, result: { tabs: [{ browserPageId: 'board-page', url: 'http://board.test/' }] } }
      : { ok: false, error: { message: 'The tab closed' } }
  })
  await assert.rejects(h.worker.openTurn(), /ボードで質問を開けませんでした/)
})

test('a focus change during a status bar refresh uses the new workspace ask', async (t) => {
  const cliCalls = []
  const names = ['app', 'other', 'new']
  const h = harness(t, {
    workspaces: names.map((name) => workspace(name, { asks: [askFixture({ id: `ask:${name}` })] })),
    hostRows: names.map((name) => ({ id: name, name, path: `/work/${name}` })),
    context: { workspaceId: 'app' },
    items: names.map((name) => turnFixture({ id: `ask:${name}`, path: `/work/${name}` })),
    runCli: async (_cli, args) => {
      cliCalls.push(args)
      return { ok: true, result: { tabs: [] } }
    }
  })
  await h.worker.start()
  const gate = Promise.withResolvers()
  h.state.turnGate = gate.promise
  h.worker.workspaceChanged({ context: { workspaceId: 'other' } })
  const clicked = h.worker.openTurn()
  await flush()
  assert.ok(h.requests.some(([url]) => url.endsWith('focus=%2Fwork%2Fother')))
  h.worker.workspaceChanged({ context: { workspaceId: 'new' } })
  gate.resolve()
  await clicked
  assert.deepEqual(cliCalls.at(-1), ['tab', 'create', '--url', 'http://board.test/?commitment=ask%3Anew', '--worktree', 'path:/work/new', '--json'])
})

test('two clicks while the Board tab is opening reuse one tab', async (t) => {
  const destination = 'http://board.test/?commitment=ask%3Aa'
  const gate = Promise.withResolvers()
  const commands = []
  const tabs = []
  const h = harness(t, {
    workspaces: [workspace('app', { asks: [askFixture()] })],
    runCli: async (_cli, args) => {
      commands.push(args)
      if (args[1] === 'list') return { ok: true, result: { tabs: [...tabs] } }
      if (args[1] === 'create') {
        await gate.promise
        tabs.push({ browserPageId: 'board-page', url: destination })
      }
      return { ok: true, result: {} }
    }
  })
  await h.worker.start()
  const first = h.worker.openTurn()
  const second = h.worker.openTurn()
  await flush()
  gate.resolve()
  await Promise.all([first, second])
  assert.equal(commands.filter((args) => args[1] === 'create').length, 1)
  assert.equal(commands.filter((args) => args[0] === 'eval').length, 1)
})

test('board defaults to triage-lead, creates a tab when absent, and falls back to the focused workspace', async (t) => {
  const cliCalls = []
  const h = harness(t, { runCli: async (_cli, args) => {
    cliCalls.push(args)
    return { ok: true, result: args[1] === 'list' ? { tabs: [] } : { browserPageId: 'created' } }
  } })
  await h.worker.start()
  assert.deepEqual(await h.worker.openBoard(), { opened: true })
  assert.deepEqual(cliCalls.at(-1), ['tab', 'create', '--url', 'http://board.test', '--worktree', 'path:/work/app', '--json'])
  h.state.hostRows.push({ id: 'identity:lead', name: 'triage-lead', path: '/work/triage-lead', hostId: null })
  await h.worker.openBoard()
  assert.deepEqual(h.calls.filter(([method]) => method === 'workspace.open').at(-1), ['workspace.open', { workspaceId: 'identity:lead' }])
  h.state.runCli = null
  h.worker.workspaceChanged({ context: null })
  h.state.hostRows = []
  assert.deepEqual(await h.worker.openBoard(), { opened: false })
})

test('a failed tab command is reported without claiming the board opened', async (t) => {
  const h = harness(t, { runCli: async () => ({ ok: false, error: { message: 'CLI unavailable' } }) })
  await h.worker.start()
  assert.deepEqual(await h.worker.openBoard(), { opened: false })
})

test('turn navigation opens a listed workspace on its host and a missing path sends no open call', async (t) => {
  const h = harness(t, { items: [{ id: 'ask:remote', workspace: 'remote', path: '/remote/app', title: 'Review', opened_at: '2026-11-17T12:00:00+09:00' }],
    hostRows: [{ id: 'remote:app', name: 'app', path: '/remote/app', hostId: 'ssh:remote' }]
  })
  await h.worker.start()
  assert.deepEqual(await h.worker.openTurn(), { opened: true })
  assert.deepEqual(h.calls.at(-1), ['workspace.open', { workspaceId: 'remote:app' }])
  assert.deepEqual(await h.worker.openWorkspace('/missing'), { opened: false })
})

test('one failed GET waits for the other GET before allowing a further refresh', async (t) => {
  const h = harness(t)
  await h.worker.start()
  let release
  h.state.turnGate = new Promise((resolve) => { release = resolve })
  h.state.failWorkspaces = true
  const one = h.worker.refresh()
  await new Promise((resolve) => setImmediate(resolve))
  const two = h.worker.refresh()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.requests.filter(([url]) => new URL(url).pathname.endsWith('/workspaces')).length, 2)
  release()
  await Promise.all([one, two])
  assert.equal(h.status().text, 'ボード未接続')
})

test('values from the core cannot add markup to the panel', async (t) => {
  const hostile = '"><img src=x onerror=alert(1)>'
  const h = harness(t, { workspaces: [
    workspace('app', {
      agents: [{ agent: 'claude', state: hostile }],
      steps: { source: 'tasks', goal: 'Goal', done: hostile, total: hostile, items: [{ text: 'Step', status: hostile }] },
      asks: [{ id: 'ask:x', revision: hostile, title: 'T', text: 'T', opened_at: '2026-11-18T11:30:00+09:00', waits_on: 'Owner', can_answer: true, questions: [] }]
    }),
    workspace('other', { steps: { source: 'tasks', goal: 'Goal', done: hostile, total: 3, items: [] } })
  ] })
  await h.worker.start()
  assert.equal(documentOf(h).querySelector('img'), null)
})

test('the focused cards show what a press sends and no form for an ask the core refuses', async (t) => {
  const { turnItem } = await import('./core-fixture.mjs')
  const h = harness(t, { items: [turnItem({ id: 'ask:m' })], workspaces: [workspace('app', {
    agents: [{ agent: 'claude', state: 'done' }],
    asks: [{ id: 'ask:m', revision: 1, title: 'Pick', text: 'Pick', opened_at: '2026-11-18T11:30:00+09:00', waits_on: 'Owner', can_answer: false,
      questions: [{ question: 'Pick several', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }] }],
    next: { id: 'offer:a', agent: 'claude', suggestions: [{ label: 'Step', prompt: '「Step」を進めてください' }] }
  })] })
  await h.worker.start()
  const doc = documentOf(h)
  assert.equal(doc.querySelector('.ask-card .ask-text').textContent, 'Pick several')
  assert.equal(doc.querySelector('.ask-card button, .ask-card textarea'), null)
  assert.deepEqual([...doc.querySelectorAll('.proposal .suggestion')].map((node) => [node.querySelector('p').textContent, node.querySelector('button').textContent]),
    [['「Step」を進めてください', 'Claude に送信']])
})

test('next offers show when the agent stopped, the last done step, and the last message without inventing missing fields', async (t) => {
  const sameDay = '2026-11-18T12:00:00+09:00'
  const earlierDay = '2026-11-17T09:05:00+09:00'
  const sameDayLabel = `${new Date(sameDay).toTimeString().slice(0, 5)} 停止`
  const earlierDate = new Date(earlierDay)
  const earlierDayLabel = `${earlierDate.getMonth() + 1}/${earlierDate.getDate()} ${earlierDate.toTimeString().slice(0, 5)} 停止`
  const longMessage = '長い発言です。'.repeat(12)
  const h = harness(t, { workspaces: [
    workspace('app', {
      agents: [{ agent: 'claude', state: 'done' }],
      next: {
        id: 'offer:focus', agent: 'claude', stopped_at: sameDay,
        last_done_step: '<b>Finished step</b>', last_message: `<script>alert(1)</script>${longMessage}`,
        suggestions: [{ label: 'Next', prompt: '「Next」を進めてください' }]
      }
    }),
    workspace('other', {
      agents: [{ agent: 'codex', state: 'done' }],
      next: {
        id: 'offer:other', agent: 'codex', stopped_at: earlierDay,
        last_done_step: '   ', last_message: '修正待ちです',
        suggestions: [{ label: 'Continue', prompt: '「Continue」を進めてください' }]
      }
    }),
    workspace('minimal', {
      agents: [{ agent: 'claude', state: 'done' }],
      next: {
        id: 'offer:min', agent: 'claude', stopped_at: null,
        last_done_step: null, last_message: null,
        suggestions: [{ label: 'Go', prompt: '「Go」を進めてください' }]
      }
    }),
    workspace('empty-suggestions', {
      agents: [{ agent: 'claude', state: 'done' }],
      next: { id: 'offer:empty', agent: 'claude', stopped_at: sameDay, suggestions: [] }
    })
  ] })
  await h.worker.start()
  const doc = documentOf(h)
  const proposal = doc.querySelector('section.proposal')
  assert.equal(proposal.querySelector('h2 time').textContent, sameDayLabel)
  assert.equal(proposal.querySelector('.trigger-done .trigger-step').textContent, '<b>Finished step</b>')
  assert.equal(proposal.querySelector('.trigger-message').textContent, `<script>alert(1)</script>${longMessage}`)
  assert.equal(proposal.querySelector('[data-expand]').getAttribute('aria-expanded'), 'false')
  assert.equal(proposal.querySelector('[data-next]').getAttribute('aria-label'), '「Next」を Claude に送信')
  assert.equal(proposal.querySelector('script, b'), null)

  const other = doc.querySelector('.others [data-key="/work/other"] .row-next')
  assert.equal(other.querySelector('.trigger time').textContent, earlierDayLabel)
  assert.equal(other.querySelector('.trigger-done-inline'), null)
  assert.equal(other.querySelector('.trigger-message').textContent, '修正待ちです')
  assert.equal(other.querySelector('[data-expand]'), null)
  assert.equal(other.querySelector('.suggestion p').textContent, '「Continue」を進めてください')
  assert.equal(other.querySelector('[data-next]').getAttribute('aria-label'), 'other の Codex に「Continue」を送信')
  assert.equal(other.querySelector('[data-next]').dataset.index, '0')

  const minimal = doc.querySelector('.others [data-key="/work/minimal"] .row-next')
  assert.equal(minimal.querySelector('.trigger'), null)
  assert.equal(doc.querySelector('.others [data-key="/work/empty-suggestions"] .row-next'), null)
})
