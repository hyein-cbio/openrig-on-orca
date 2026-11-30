// Also evaluated inside the Orca renderer by the browser and desktop tests.
export function readLivePiPanel(document) {
  const byId = id => document.getElementById(id)
  const panel = byId('pi-live'), resume = byId('pi-live-resume')
  const status = byId('pi-live-status').textContent
  return {
    open: !panel.hidden,
    paused: !panel.hidden && !resume.hidden && status.startsWith('Paused while hidden'),
    resumeEnabled: !resume.hidden && !resume.disabled,
    status,
    rows: [...byId('pi-live-log').querySelectorAll('.pi-esp-user-bubble')].map(row => row.textContent)
  }
}
