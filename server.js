import { limit, requestLimit, validateFields } from './photo.js'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const assets = new Map([
  ['/', 'text/html; charset=utf-8'],
  ['/app.js', 'text/javascript'],
  ['/style.css', 'text/css'],
  ['/welcare-logo.png', 'image/png'],
])

export async function openContainer(env, loadSdk = () => import('@azure/storage-blob')) {
  const connection = env.AZURE_STORAGE_CONNECTION_STRING
  const name = env.AZURE_STORAGE_CONTAINER?.trim()
  if (!connection?.trim() || name !== 'nurse-upload') return null
  const { BlobServiceClient } = await loadSdk()
  const service = BlobServiceClient.fromConnectionString(connection)
  const endpoint = new URL(service.url)
  if (endpoint.origin !== 'https://queryamala.blob.core.windows.net' || endpoint.pathname !== '/') return null
  return service.getContainerClient(name)
}

export async function preparePhoto(sharp, bytes, type) {
  const image = sharp(bytes, { limitInputPixels: 25_000_000, failOn: 'warning' })
  const { format, pages } = await image.metadata()
  if ('image/' + format !== type || (pages ?? 1) !== 1) throw Error('Invalid image')
  // Apply EXIF orientation before the encoder removes the source metadata.
  image.autoOrient()
  if (format === 'jpeg') image.jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
  if (format === 'webp') image.webp({ lossless: true })
  if (format === 'png') image.png()
  return image.toBuffer()
}

async function upload(req, res, container, sharp) {
  function reply(status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(data))
  }
  const host = '127.0.0.1:' + req.socket.localPort
  if (req.headers['x-photo-upload'] !== '1' || req.headers.host !== host ||
      req.headers.origin !== 'http://' + host) {
    return reply(403, { error: 'Open the upload page and try again.' })
  }
  const tooLarge = () => reply(413, { error: 'Choose a photo up to 10 MB.' })
  if (Number(req.headers['content-length']) > requestLimit) return tooLarge()
  const contentType = req.headers['content-type'] || ''
  if (!/^multipart\/form-data;/i.test(contentType)) return reply(400, { error: 'Expected a patient ID and photo.' })
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > requestLimit) return tooLarge()
    chunks.push(chunk)
  }
  let fields
  try {
    fields = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': contentType } }).formData()
  } catch {
    return reply(400, { error: 'Invalid upload.' })
  }
  const { id, bytes, type, status, error } = await validateFields(fields)
  if (error) return reply(status, { error })
  if (!container || !sharp) return reply(503, { error: 'Storage is unavailable. Contact your administrator.' })
  let photo
  try {
    photo = await preparePhoto(sharp, bytes, type)
  } catch {
    return reply(415, { error: 'Choose a readable, single-frame photo up to 25 megapixels.' })
  }
  if (photo.length > limit) return reply(413, { error: 'The processed photo exceeds 10 MB. Choose a smaller photo.' })
  const blobName = id + '/' + randomUUID() + '.' + type.slice(6)
  try {
    const receipt = await container.getBlockBlobClient(blobName).uploadData(photo, {
      blobHTTPHeaders: { blobContentType: type, blobCacheControl: 'private, no-store' },
      conditions: { ifNoneMatch: '*' },
      abortSignal: AbortSignal.timeout(60_000),
    })
    if (!receipt?.etag) throw Error('Missing write confirmation')
  } catch {
    return reply(502, { error: 'Could not confirm the save. Please try again.' })
  }
  reply(201, { saved: true })
}

export function createApp(container, sharp) {
  let active = 0
  return createServer({ requestTimeout: 30_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'")
    try {
      if (req.method === 'POST' && req.url === '/api/photos') {
        if (active >= 2) return res.writeHead(429, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: 'Uploads are busy. Try again shortly.' }))
        active++
        try {
          return await upload(req, res, container, sharp)
        } finally {
          active--
        }
      }
      if (req.method !== 'GET' || !assets.has(req.url)) return res.writeHead(404).end()
      const path = req.url === '/' ? '/index.html' : req.url
      const body = await readFile(new URL('./public' + path, import.meta.url))
      res.writeHead(200, { 'Content-Type': assets.get(req.url) }).end(body)
    } catch {
      res.writeHead(500).end()
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const azure = process.argv.includes('--azure')
  let container, sharp
  if (azure) {
    try {
      sharp = (await import('sharp')).default
      container = await openContainer(process.env)
      if (!container) throw Error()
    } catch {
      console.error('Azure mode unavailable. Check dependencies and storage destination.')
      process.exit(1)
    }
  } else {
    console.log('Preview only. Storage disabled.')
  }
  createApp(container, sharp).listen(3000, '127.0.0.1', () => console.log('http://127.0.0.1:3000'))
}
