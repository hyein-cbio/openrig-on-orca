#!/usr/bin/env node
import { createServer } from 'node:http'
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** Static allowlist only. YAML and synthetic Live Agent drafts stay in the browser. */
export async function startTopologyPreview(port = 0, { liveMessageDemo = false } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Use a port between 0 and 65535')
  const assets = JSON.parse(await readFile(path.join(root, 'src', 'visualizer', 'assets.json'), 'utf8'))
  const routes = new Map([['/topology.html', path.join(root, 'src', 'topology.html')], ['/topology.css', path.join(root, 'src', 'topology.css')], ['/plugin.css', path.join(root, 'src', 'plugin.css')], ['/pi-live.css', path.join(root, 'src', 'pi-live.css')]])
  for (const file of assets.files) routes.set(`/visualizer/${file.path}`, path.join(root, 'src', 'visualizer', file.path))
  const demoPath = '/visualizer/live-message-demo.html'
  if (liveMessageDemo) {
    routes.set(demoPath, routes.get('/visualizer/plugin.html'))
    routes.set('/live-message-demo.mjs', path.join(root, 'scripts', 'live-message-demo.mjs'))
  }
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'none'; media-src 'none'; font-src 'self'; connect-src 'none'; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'")
    response.setHeader('X-Content-Type-Options', 'nosniff'); response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405); response.end(); return }
    let pathname
    try { pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname) } catch { response.writeHead(400); response.end(); return }
    if (pathname === '/') { response.writeHead(302, { Location: '/visualizer/plugin.html' }); response.end(); return }
    const file = routes.get(pathname)
    if (!file) { response.writeHead(404); response.end(); return }
    try {
      let data = await readFile(file)
      if (pathname === demoPath) data = data.toString('utf8')
        .replace('<title>OpenRig for Orca</title>', '<title>Live Agent Message Demo · Simulation</title>')
        .replace('<script type="module"', '<script src="/live-message-demo.mjs"></script>\n  <script type="module"')
      response.setHeader('Content-Type', file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : file.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : 'text/plain; charset=utf-8')
      response.writeHead(200); response.end(request.method === 'HEAD' ? undefined : data)
    } catch { response.writeHead(404); response.end() }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  const url = `http://127.0.0.1:${server.address().port}/`
  return { server, url, ...(liveMessageDemo ? { demoUrl: new URL(demoPath, url).href } : {}) }
}
if (process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()) {
  const args = process.argv.slice(2)
  const preview = await startTopologyPreview(Number(args.find(arg => !arg.startsWith('--')) || 0), { liveMessageDemo: args.includes('--live-message-demo') })
  console.log(JSON.stringify({ url: preview.demoUrl || preview.url, readOnly: true, uploads: false, ...(preview.demoUrl ? { simulation: true } : {}) }))
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { preview.server.closeAllConnections(); preview.server.close() })
}
