import type { PiLiveBatch, PiLiveScope } from './protocol'

const POLL_MS = 2000
const CATCHUP_MS = 200
const WAIT_MS = 5000
interface Request { (name: string, input: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown> }
interface View {
  reset(label: string, runtime?: PiLiveScope['runtime']): void
  append(batch: PiLiveBatch): void
  status(message: string, restart?: boolean): void
  setPreview?(open: boolean): void
  terminal?(snapshot: PiLiveBatch['terminal']): void
  hide(): void
}
interface Selection { scope: PiLiveScope; label: string }
interface Follow extends Selection { id: string; cancel: AbortController; waiting?: boolean; verified?: boolean; preview?: symbol; timer?: ReturnType<typeof setTimeout> }
const labelFor = (runtime: PiLiveScope['runtime']) => runtime === 'codex' ? 'Codex' : runtime === 'fx' ? 'fx' : 'Pi'
const id = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

/** Follow one selection. Scope changes and visibility loss discard both rows and late replies. */
export function createPiLiveController(request: Request | null, view: View, matchesScope: (scope: PiLiveScope) => boolean, visible: () => boolean,
  { canOpen = () => true, makeId = id }: { canOpen?: () => boolean; makeId?: () => string } = {}) {
  let follow: Follow | undefined, selection: Selection | undefined
  const reset = (target: Selection) => view.reset(target.label, target.scope.runtime)
  const end = () => {
    const old = follow; follow = undefined
    if (!old) return
    clearTimeout(old.timer); old.cancel.abort()
    void request?.('pi-live.stop', { id: old.id }, { timeoutMs: 3000 }).catch(() => {})
  }
  const close = () => { end(); selection = undefined; view.hide() }
  function sync() {
    if (!selection) return
    if (!matchesScope(selection.scope)) { close(); return }
    if (follow && !visible()) {
      end(); reset(selection); view.status('Paused while hidden. Resume to verify the same seat again.', true)
    }
  }
  function toggleTerminalPreview() {
    sync()
    if (follow?.scope.runtime !== 'fx') return
    // A new disclosure must not show a pending reply from an earlier one.
    follow.preview = follow.preview ? undefined : Symbol()
    view.setPreview?.(Boolean(follow.preview))
  }
  async function poll(current: Follow, starting: boolean) {
    sync()
    if (!request || follow !== current) return
    const { runtime, ...scope } = current.scope
    const fx = runtime === 'fx', runtimeLabel = labelFor(runtime)
    const preview = !starting && fx ? current.preview : undefined
    try {
      const input = starting ? { ...scope, ...(runtime && runtime !== 'pi' ? { runtime } : {}), id: current.id } : { id: current.id, ...(preview ? { preview: true } : {}) }
      const batch = await request(starting ? 'pi-live.start' : 'pi-live.read', input, { signal: current.cancel.signal, timeoutMs: starting ? 60000 : 55000 }) as PiLiveBatch
      sync()
      if (follow !== current) return
      if (batch?.id !== current.id || !Array.isArray(batch.events) || batch.events.length > 24) throw new Error('Unexpected Live Agent response')
      current.verified = !batch.waiting
      if (batch.waiting) {
        if (!current.waiting || current.preview) { current.preview = undefined; reset(current) }
        current.waiting = true
        view.status(`Waiting for verified ${runtimeLabel} history for this seat…`)
      } else {
        current.waiting = false
        if (batch.reset) { current.preview = undefined; reset(current) }
        const { terminal, ...timeline } = batch
        if (timeline.events.length || timeline.skippedRecords || timeline.omittedHistory) view.append(timeline)
        if (preview && current.preview === preview) view.terminal?.(typeof terminal?.text === 'string' && typeof terminal.truncated === 'boolean' ? terminal : null)
        if (fx) {
          const activity = batch.activity === 'working' ? 'Working (current turn in progress)' : batch.activity === 'idle' ? 'Idle' : 'Unknown'
          view.status(`${batch.more ? 'Loading recent completed fx turns…' : 'Following completed fx turns'} · Activity: ${activity}`)
        } else view.status(batch.more ? 'Loading recent records…' : '')
      }
      current.timer = setTimeout(() => { void poll(current, false) }, batch.waiting ? WAIT_MS : batch.more ? CATCHUP_MS : POLL_MS)
    } catch (error) {
      sync()
      if (follow === current) {
        end(); reset(current)
        const busy = error && typeof error === 'object' && 'code' in error && error.code === 'pi_live_busy'
        view.status(busy ? 'Close another Live Agent view before opening a new one.' : `The selected ${runtimeLabel} history could not be verified.`, true)
      }
    }
  }
  function open(scope: PiLiveScope, label: string) {
    if (!request || !matchesScope(scope) || !visible() || !canOpen()) return false
    end(); selection = { scope, label }
    const current = { ...selection, id: makeId(), cancel: new AbortController() }
    follow = current; reset(current); view.status(`Verifying the selected ${labelFor(scope.runtime)} seat…`)
    void poll(current, true); return true
  }
  return { open, close, sync, toggleTerminalPreview, target: () => selection && ({ ...selection, verified: follow?.verified === true }),
    resume: () => selection ? open(selection.scope, selection.label) : false }
}
