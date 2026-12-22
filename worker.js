import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { detectImage, limit, requestLimit, validateFields } from './photo.js'
import { storageConfig, putPhoto } from './azure-put.js'

function reply(status, error) {
  return Response.json(error ? { error } : { saved: true }, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
}

async function boundedBytes(stream, maximum) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > maximum) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function animated(bytes, type) {
  if (type === 'image/webp') {
    return bytes.toString('ascii', 12, 16) === 'VP8X' && Boolean(bytes[20] & 2)
  }
  if (type === 'image/png') {
    for (let i = 8; i + 12 <= bytes.length; i += bytes.readUInt32BE(i) + 12) {
      if (bytes.toString('ascii', i + 4, i + 8) === 'acTL') return true
    }
  }
  return false
}

// Inspect actual metadata segments, never arbitrary bytes in compressed pixel data.
function hasMetadata(bytes, type) {
  if (type === 'image/webp') {
    for (let i = 12; i + 8 <= bytes.length;) {
      const chunk = bytes.toString('ascii', i, i + 4)
      if (chunk === 'EXIF' || chunk === 'XMP ') return true
      const length = bytes.readUInt32LE(i + 4)
      i += 8 + length + (length % 2)
    }
    return false
  }
  if (type === 'image/png') {
    for (let i = 8; i + 12 <= bytes.length; i += bytes.readUInt32BE(i) + 12) {
      if (['eXIf', 'iTXt', 'tEXt', 'zTXt'].includes(bytes.toString('ascii', i + 4, i + 8))) return true
    }
    return false
  }
  // JPEG APP1 (EXIF/XMP), APP13 (IPTC), and comments before scan data.
  for (let i = 2; i + 4 <= bytes.length;) {
    if (bytes[i++] !== 0xff) return true
    while (bytes[i] === 0xff) i++
    const marker = bytes[i++]
    if (marker === 0xda) return false
    if ([0xe1, 0xed, 0xfe].includes(marker)) return true
    const length = bytes.readUInt16BE(i)
    if (length < 2) return true
    i += length
  }
  return true
}

async function upload(request, env, send) {
  const url = new URL(request.url)
  if (url.pathname !== '/api/photos' || url.search) return reply(404, 'Unknown route.')
  if (request.method !== 'POST') return reply(405, 'Use POST to submit a photo.')
  if (url.protocol !== 'https:' || request.headers.get('origin') !== url.origin ||
      request.headers.get('x-photo-upload') !== '1') return reply(403, 'Open the upload page and try again.')
  // Stable support codes only. Never echo configuration values or provider errors.
  if (!env.IMAGES) return reply(503, 'Upload service configuration is incomplete (U01).')
  if (env.AZURE_STORAGE_CONTAINER?.trim() !== 'nurse-upload') {
    return reply(503, 'Upload service configuration is incomplete (U02).')
  }
  if (!env.AZURE_STORAGE_CONNECTION_STRING?.trim()) {
    return reply(503, 'Upload service configuration is incomplete (U03).')
  }
  const config = storageConfig(env)
  if (!config) return reply(503, 'Upload service configuration is invalid (U04).')
  const contentType = request.headers.get('content-type') || ''
  if (!request.body || !/^multipart\/form-data;/i.test(contentType)) return reply(400, 'Expected a patient ID and photo.')
  const tooLarge = () => reply(413, 'Choose a photo up to 10 MB.')
  if (Number(request.headers.get('content-length')) > requestLimit) return tooLarge()
  let input
  try {
    const bytes = await boundedBytes(request.body, requestLimit)
    if (!bytes) return tooLarge()
    const fields = await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData()
    input = await validateFields(fields)
  } catch {
    return reply(400, 'Invalid upload.')
  }
  if (input.error) return reply(input.status, input.error)
  const { id, file, type } = input
  const invalid = () => reply(415, 'Choose a readable, single-frame photo up to 25 megapixels.')
  if (animated(input.bytes, type)) return invalid()
  let photo
  try {
    const { width, height } = await env.IMAGES.info(file.stream())
    if (!(width > 0 && height > 0 && width * height <= 25_000_000)) return invalid()
    const result = await env.IMAGES.input(file.stream()).output({ format: type, quality: 95, anim: false })
    photo = await boundedBytes(result.image(), limit)
    if (!photo) return tooLarge()
    if (detectImage(photo) !== type || animated(photo, type)) return invalid()
    if (hasMetadata(photo, type)) return reply(415, 'Export a copy without metadata and try again.')
  } catch {
    return reply(422, 'Unable to process the photo. Check the image or contact your administrator.')
  }
  const name = id + '/' + randomUUID() + '.' + type.slice(6)
  try {
    if (await putPhoto(config, name, type, photo, send)) return reply(201)
  } catch {
    // SDK and fetch errors may contain sensitive URLs.
  }
  return reply(502, 'Storage did not confirm the upload. Check before retrying.')
}

let active = 0
export async function handleRequest(request, env, send = fetch) {
  if (!new URL(request.url).pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
  if (active >= 2) return reply(429, 'Uploads are busy. Try again shortly.')
  active++
  try {
    return await upload(request, env, send)
  } catch {
    return reply(500, 'Upload service unavailable.')
  } finally {
    active--
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env)
  },
}
