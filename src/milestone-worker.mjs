import { createCoreClient } from './core-client.mjs'
import { buildModel } from './model.mjs'
import { renderBody, renderUnavailable } from './render.mjs'
import { openBoardTab } from './orca-cli.mjs'
import { truncate } from './truncate.mjs'

const errorReason = (error) => error.name === 'TimeoutError' ? 'timeout' : 'failed'
const TOOLTIP_LIMIT = 256

export function createMilestoneWorker({ orca, fetch, url, now = Date.now, cli, runCli }) {
  const core = createCoreClient({ fetch, url })
  let focusedId
  let lastHtml
  let started
  let running
  let rerun = false
  let timer
  let sync
  let disconnect
  let turnItems = []
  let turnLabel = ''
  let exceptions = 0
  let turnFocusId
  let focusedAsks = []
  let boardNavigation = Promise.resolve()
  let offline = false

  function publish(html) {
    if (html === lastHtml) return
    orca.panels.post('view.changed', { html })
    lastHtml = html
  }

  async function refreshOnce() {
    if (focusedId === undefined) {
      const context = await orca.host.call('workspace.readContext')
      if (focusedId === undefined) focusedId = context?.workspaceId ?? null
    }
    const { workspaces } = await orca.host.call('workspace.list')
    const id = focusedId
    const focused = workspaces.find((row) => row.id === id)
    const [turn, snapshot] = await Promise.allSettled([
      core.turn(), core.workspaces(focused?.path ?? '')
    ])
    if (id !== focusedId) return
    turnFocusId = id
    focusedAsks = []
    const failed = [snapshot, turn].find((result) => result.status === 'rejected')
    if (failed) {
      turnItems = []
      offline = true
      publish(renderUnavailable(core.url))
      orca.log(`milestone: board read failed: ${failed.reason.message}`)
      await updateStatus()
      return
    }
    turnItems = turn.value.items
    turnLabel = turn.value.label
    exceptions = turn.value.exceptions ?? 0
    offline = false
    const model = buildModel(focused, snapshot.value.workspaces, turn.value, now())
    const askIds = new Set(model.focused?.asks
      .filter((ask) => !['queued', 'sending'].includes(ask.delivery?.status))
      .map((ask) => ask.id))
    focusedAsks = turnItems.filter((item) => item.kind === 'ask' && askIds.has(item.id))
    publish(renderBody(model))
    await updateStatus()
  }

  async function updateStatus() {
    const oldestAsk = focusedAsks[0]
    const oldest = oldestAsk ?? turnItems[0]
    const counts = [
      oldestAsk ? `この作業場の ask ${focusedAsks.length} 件` : oldest && `${turnLabel} ${turnItems.length}`,
      exceptions > 0 && `例外 ${exceptions}`
    ].filter(Boolean)
    const status = offline ? {
      text: 'ボード未接続', tone: 'danger', tooltip: `ボードに接続できません ${core.url}`, visible: true
    } : counts.length ? {
      text: counts.join('・'), tone: 'warning',
      tooltip: oldest ? `${oldest.workspace}\n${oldest.title}` : 'Portfolio を開く', visible: true
    } : { visible: false }
    if (status.tooltip) status.tooltip = truncate(status.tooltip, TOOLTIP_LIMIT)
    try {
      await orca.host.call('statusBar.update', { id: 'turn', ...status })
    } catch (error) {
      orca.log(`milestone: status bar update failed: ${error.message}`)
    }
  }

  async function refresh() {
    if (running) {
      rerun = true
      return running
    }
    running = (async () => {
      do {
        rerun = false
        try {
          await refreshOnce()
        } catch (error) {
          orca.log(`milestone: refresh failed: ${error.message}`)
        }
      } while (rerun)
    })()
    try { await running } finally { running = null }
  }

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(() => void refresh(), 150)
    timer.unref?.()
  }

  function start() {
    started ??= (async () => {
      disconnect = core.listen(schedule)
      sync = setInterval(schedule, 30_000)
      sync.unref?.()
      await refresh()
    })()
    return started
  }

  function stop() {
    disconnect?.()
    clearTimeout(timer)
    clearInterval(sync)
  }

  async function view() {
    await start()
    return { html: lastHtml ?? renderUnavailable() }
  }

  async function openWorkspace(path) {
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      const target = workspaces.find((row) => row.path === path)
      if (!target) return { opened: false }
      await orca.host.call('workspace.open', { workspaceId: target.id })
      return { opened: true }
    } catch (error) {
      orca.log(`milestone: could not open workspace: ${error.message}`)
      return { opened: false }
    }
  }

  async function openTurn() {
    await start()
    while (turnFocusId !== focusedId) {
      const requestedId = focusedId
      await refresh()
      if (focusedId === requestedId && turnFocusId !== requestedId) return { opened: false }
    }
    const oldestAsk = focusedAsks[0]
    if (oldestAsk) {
      const result = await openBoard({ commitment: oldestAsk.id })
      if (!result.opened) throw new Error('ボードで質問を開けませんでした')
      return result
    }
    if (!offline && !turnItems.length && exceptions > 0) return openBoard({ view: 'portfolio' })
    const oldest = turnItems.find((item) => item.path)
    return oldest ? openWorkspace(oldest.path) : { opened: false }
  }

  function workspaceChanged({ context }) {
    focusedId = context?.workspaceId ?? null
    schedule()
  }

  async function sendNext(request) {
    try {
      const result = await core.sendNext(request)
      schedule()
      return result
    } catch (error) {
      orca.log(`milestone: send failed: ${error.message}`)
      return { sent: false, reason: errorReason(error), message: error.message }
    }
  }

  async function answerAsk(request) {
    try {
      const { delivery, warning } = await core.answerAsk(request)
      schedule()
      return { sent: true, ...(delivery?.status === 'saved' && { message: warning }) }
    } catch (error) {
      if (error.status === 409) schedule()
      orca.log(`milestone: answer failed: ${error.message}`)
      return { sent: false, reason: error.status === 409 ? 'changed' : errorReason(error), message: error.message }
    }
  }

  async function openBoard(query) {
    try {
      await start()
      const [{ settings }, { workspaces }] = await Promise.all([
        orca.host.call('settings.get'), orca.host.call('workspace.list')
      ])
      const target = workspaces.find((row) => row.name === (settings.boardWorkspace ?? 'triage-lead')) ?? workspaces.find((row) => row.id === focusedId)
      if (!target) return { opened: false }
      await orca.host.call('workspace.open', { workspaceId: target.id })
      const navigation = boardNavigation.then(() => openBoardTab(cli, target.path, core.url, { run: runCli, query }))
      boardNavigation = navigation.catch(() => {})
      await navigation
      return { opened: true }
    } catch (error) {
      orca.log(`milestone: could not open board: ${error.message}`)
      return { opened: false }
    }
  }

  return { start, refresh, schedule, view, stop, openWorkspace, openTurn, workspaceChanged, agentChanged: schedule, sendNext, answerAsk, openBoard }
}
