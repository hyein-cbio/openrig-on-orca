import http from 'node:http'
import { fail } from './runtime.mjs'

// Closed read-only routes. Never follow redirects, use proxies, look up credentials or clean daemon files.
export function readNativeJson(endpoint, pathname, query, signal, maxBytes = 262144) {
  const allowed = new Set(['/api/whoami', '/api/queue/outbox/list', '/api/queue/list', '/healthz'])
  const seatStatus = /^\/api\/seat\/status\/[A-Za-z0-9][A-Za-z0-9._-]*%40[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pathname) && pathname.length <= 220
  const url = new URL(pathname, endpoint)
  if (!(allowed.has(pathname) || seatStatus) || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 1048576) throw fail('invalid_read', 'Only bounded local loopback metadata/message reads are supported')
  if ((seatStatus || pathname === '/healthz') && Object.keys(query || {}).length) throw fail('invalid_read', 'Terminal identity reads do not accept query overrides')
  if (pathname === '/api/whoami' && query?.compact !== '1') throw fail('invalid_read', 'Whoami reads must explicitly use the token-free compact projection')
  if (pathname === '/api/queue/outbox/list' && (typeof query?.senderSession !== 'string' || !query.senderSession || query.senderSession.length > 200 || !/^(?:[1-9]|1\d|20)$/.test(String(query?.limit ?? '')) || Object.keys(query).some(key => !['senderSession', 'limit'].includes(key)))) throw fail('invalid_read', 'Outbox reads require an exact senderSession and bounded limit')
  if (pathname === '/api/queue/list' && (query?.compact !== '1' || query?.limit !== '20' || query?.sort !== 'updated' || typeof query?.sourceSession !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}@external$/.test(query.sourceSession) || typeof query?.destinationSession !== 'string' || !query.destinationSession || query.destinationSession.length > 200 || Object.keys(query).some(key => !['sourceSession', 'destinationSession', 'compact', 'sort', 'limit'].includes(key)))) throw fail('invalid_read', 'User-report reads require exact source/destination filters and bounded compact queue output')
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value))
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(2500)
    http.get(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, agent: false }, response => {
      if (response.statusCode !== 200) { response.destroy(); reject(new Error('Native read unavailable')); return }
      const chunks = []; let bytes = 0
      response.on('data', chunk => { bytes += chunk.length; if (bytes > maxBytes) response.destroy(new Error('Native response exceeds its read budget')); else chunks.push(chunk) })
      response.on('error', reject)
      response.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error('Invalid native response')) } })
    }).on('error', reject)
  })
}
