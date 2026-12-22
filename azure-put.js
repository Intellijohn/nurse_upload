import { createHmac } from 'node:crypto'
import { Buffer } from 'node:buffer'

const account = 'queryamala'
const endpoint = 'https://queryamala.blob.core.windows.net'
const container = 'nurse-upload'

// The Worker only needs one Azure REST operation. Never follow redirects with credentials.
export function storageConfig(env) {
  if (env.AZURE_STORAGE_CONTAINER?.trim() !== container || !env.AZURE_STORAGE_CONNECTION_STRING) return null
  // Some dashboards preserve quotes copied from a dotenv file.
  const value = env.AZURE_STORAGE_CONNECTION_STRING.trim().replace(/^(['"])(.*)\1$/, '$2')
  const fields = new Map()
  for (const part of value.split(';')) {
    if (!part.trim()) continue
    const split = part.indexOf('=')
    const name = part.slice(0, split).trim().toLowerCase()
    if (split < 1 || fields.has(name)) return null
    fields.set(name, part.slice(split + 1).trim())
  }
  const base = fields.get('blobendpoint')?.replace(/\/$/, '')
  const name = fields.get('accountname')
  if ((base && base !== endpoint) || (name && name !== account) ||
      (name !== account && base !== endpoint) ||
      (fields.get('defaultendpointsprotocol') ?? 'https') !== 'https' ||
      (fields.get('endpointsuffix') ?? 'core.windows.net') !== 'core.windows.net') return null

  const key = fields.get('accountkey')
  const sas = fields.get('sharedaccesssignature')?.replace(/^\?/, '')
  if (key && !sas && name === account && /^[A-Za-z0-9+/]+=*$/.test(key)) {
    return { key: Buffer.from(key, 'base64') }
  }
  if (sas && !key && !sas.includes('#')) {
    const params = new URLSearchParams(sas)
    if (params.get('sig') && !params.has('comp') && !params.has('restype')) return { sas }
  }
  return null
}

export async function putPhoto(config, blobName, type, bytes, send = fetch) {
  const path = '/' + container + '/' + blobName
  const headers = {
    'Content-Type': type,
    'If-None-Match': '*',
    'x-ms-blob-cache-control': 'private, no-store',
    'x-ms-blob-type': 'BlockBlob',
    'x-ms-date': new Date().toUTCString(),
    'x-ms-version': '2023-11-03',
  }
  if (config.key) {
    // Azure Shared Key for a fixed-size PUT with no query parameters.
    const canonical = Object.keys(headers).filter(h => h.startsWith('x-ms-')).sort()
      .map(h => h + ':' + headers[h])
    const signed = [
      'PUT', '', '', String(bytes.byteLength), '', type, '', '', '', '*', '', '',
      ...canonical, '/' + account + path,
    ].join('\n')
    const signature = createHmac('sha256', config.key).update(signed).digest('base64')
    headers.Authorization = 'SharedKey ' + account + ':' + signature
  }
  const url = endpoint + path + (config.sas ? '?' + config.sas : '')
  // At this Worker's compatibility date, redirect: 'error' rejects before sending.
  // Manual never follows Location. Only a direct 201 with an ETag counts.
  const response = await send(url, {
    method: 'PUT', body: bytes, headers, redirect: 'manual', signal: AbortSignal.timeout(60000),
  })
  const confirmed = response.status === 201 && Boolean(response.headers.get('etag'))
  await response.body?.cancel().catch(() => {})
  return confirmed
}
