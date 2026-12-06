import { mountTranscript } from '../vendor/pi-esp/view.js'
import type { TranscriptEvent } from '../vendor/pi-esp/records.js'
import type { PiLiveBatch, PiLiveEvent, PiLiveScope } from './protocol'

function transcriptEvent(event: PiLiveEvent): TranscriptEvent {
  const date = typeof event.time === 'number' ? new Date(event.time) : null
  const row = { key: event.key, ...(date && Number.isFinite(date.getTime()) ? { at: date.toISOString() } : {}) }
  switch (event.kind) {
    case 'tool': return { ...row, kind: 'tool-call', callId: event.toolId, name: event.title, target: event.text }
    case 'result': return { ...row, kind: 'tool-result', callId: event.toolId, name: event.title, output: event.text, failed: event.error === true }
    case 'shell': return { ...row, kind: 'shell', command: event.title, output: event.text, failed: event.error === true }
    case 'marker': return { ...row, kind: 'notice', text: event.title }
    case 'error': return { ...row, kind: 'error', text: event.text ? `${event.title}: ${event.text}` : event.title }
    default: return { ...row, kind: event.kind, text: event.text }
  }
}

/** Bind Native projections to the embedded read-only renderer; the controller still owns the selection and polling. */
export function createPiLiveView(root: HTMLElement) {
  const at = <T extends HTMLElement>(id: string) => root.querySelector<T>(`#${id}`)!
  const log = at('pi-live-log'), title = at('pi-live-heading'), target = at('pi-live-target'), status = at('pi-live-status')
  const restart = at<HTMLButtonElement>('pi-live-resume'), close = at<HTMLButtonElement>('pi-live-close'), note = at('pi-live-note'), empty = at('pi-live-empty')
  const runtimeBadge = at('pi-live-runtime'), completed = at('pi-live-completed')
  const previewButton = at<HTMLButtonElement>('fx-live-preview-toggle'), terminalRegion = at('fx-live-preview')
  const terminalStatus = at('fx-live-preview-status'), terminalText = at('fx-live-preview-text')
  const transcript = mountTranscript(log), feed = log.querySelector('.pi-esp-feed'), scroll = log.querySelector('.pi-esp-scroll')
  let skipped = 0, omitted = false, resetHeldFocus = false
  function setPreview(open: boolean) {
    previewButton.setAttribute('aria-expanded', String(open))
    terminalRegion.hidden = !open; terminalText.hidden = true
    terminalText.textContent = ''
    terminalStatus.textContent = open ? 'Waiting for the next verified read…' : ''
  }
  function reset(label: string | null, runtime?: PiLiveScope['runtime']) {
    resetHeldFocus = label !== null && root.contains(root.ownerDocument.activeElement)
    root.hidden = label === null; target.textContent = label ?? ''
    const fx = runtime === 'fx'
    const codex = runtime === 'codex'
    runtimeBadge.textContent = fx ? 'NATIVE FX / READ ONLY' : codex ? 'NATIVE CODEX / READ ONLY' : 'NATIVE PI / READ ONLY'
    scroll?.setAttribute('aria-label', fx ? 'Completed fx turns' : codex ? 'Codex transcript' : 'Pi transcript')
    completed.textContent = fx ? 'Completed turns only, not live typing.' : 'Completed records only.'
    previewButton.hidden = !fx; setPreview(false)
    transcript.clear(); skipped = 0; omitted = false
    log.hidden = note.hidden = true; empty.hidden = false; note.textContent = ''
  }
  return {
    focus() { title.focus(); root.scrollIntoView({ block: 'nearest' }) },
    reset,
    setPreview,
    terminal(snapshot: PiLiveBatch['terminal']) {
      if (terminalRegion.hidden) return
      terminalText.textContent = snapshot?.text ?? ''
      terminalText.hidden = !snapshot?.text
      terminalStatus.textContent = snapshot?.text ? snapshot.truncated ? 'Preview truncated.' : '' : 'No verified terminal output available.'
    },
    hide: () => reset(null),
    dispose: () => transcript.dispose(),
    status(message: string, canRestart = false) {
      if (status.textContent !== message) status.textContent = message
      restart.hidden = !canRestart; empty.hidden = !log.hidden || canRestart
      previewButton.disabled = canRestart
      if (resetHeldFocus) (canRestart ? restart : close).focus({ preventScroll: true })
      resetHeldFocus = false
    },
    append(batch: PiLiveBatch) {
      if (batch.events.length) {
        const oldest = feed?.firstElementChild
        // Unhide before append so the renderer measures the real scroll viewport.
        log.hidden = false; empty.hidden = true
        transcript.append(batch.events.map(transcriptEvent))
        if (oldest && !feed?.contains(oldest)) omitted = true
      }
      omitted ||= batch.omittedHistory; skipped += batch.skippedRecords
      note.textContent = [omitted ? 'Older history not shown.' : '', skipped ? `${skipped} oversized or invalid ${skipped === 1 ? 'record' : 'records'} skipped.` : ''].filter(Boolean).join(' ')
      note.hidden = !note.textContent
    }
  }
}
