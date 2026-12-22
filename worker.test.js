import test from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from './worker.js'

const base = 'https://test.invalid'
const key = Buffer.alloc(64, 9).toString('base64')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const env = {
  AZURE_STORAGE_CONTAINER: 'nurse-upload',
  AZURE_STORAGE_CONNECTION_STRING: 'DefaultEndpointsProtocol=https;AccountName=queryamala;AccountKey=' + key + ';EndpointSuffix=core.windows.net',
  IMAGES: {
    info: async () => ({ width: 1, height: 1 }),
    input: () => ({ output: async () => ({ image: () => new Blob([png]).stream() }) }),
  },
}

function request(id = '00Test-1', bytes = png, origin = base, type = 'image/png') {
  const body = new FormData()
  body.append('patientId', id)
  body.append('photo', new Blob([bytes], { type }), 'photo')
  return new Request(base + '/api/photos', {
    method: 'POST', headers: { Origin: origin, 'X-Photo-Upload': '1' }, body,
  })
}

test('Worker routes static files and returns JSON for an API method mismatch', async () => {
  const assets = { ASSETS: { fetch: () => new Response('form') } }
  assert.equal(await (await handleRequest(new Request(base), assets)).text(), 'form')
  const response = await handleRequest(new Request(base + '/api/photos'), assets)
  assert.equal(response.status, 405)
  assert.ok((await response.json()).error)
})

test('Worker submits a create-only block blob signed consistently with the Azure SDK', async t => {
  const { StorageSharedKeyCredential, StorageSharedKeyCredentialPolicy } = await import('@azure/storage-blob')
  t.mock.timers.enable({ apis: ['Date'], now: 1770000000000 })
  const puts = []
  const response = await handleRequest(request(), env, async (url, options) => {
    puts.push({ url, ...options })
    return new Response(null, { status: 201, headers: { ETag: 'synthetic' } })
  })
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { saved: true })
  assert.equal(puts.length, 1)
  const { url, headers, body, method, redirect } = puts[0]
  assert.match(url, /^https:\/\/queryamala\.blob\.core\.windows\.net\/nurse-upload\/00Test-1\/[a-f0-9-]{36}\.png$/)
  assert.equal(headers['If-None-Match'], '*')
  assert.equal(method, 'PUT')
  assert.equal(redirect, 'manual')
  const sdkHeaders = new Headers(headers)
  sdkHeaders.delete('Authorization')
  sdkHeaders.headersArray = () => Array.from(sdkHeaders, ([name, value]) => ({ name, value }))
  const credential = new StorageSharedKeyCredential('queryamala', key)
  const policy = new StorageSharedKeyCredentialPolicy({}, {}, credential)
  await policy.signRequest({ url, headers: sdkHeaders, body, method })
  assert.equal(headers.Authorization, sdkHeaders.get('Authorization'))
})

test('Worker never follows an Azure redirect or accepts it as success', async () => {
  const calls = []
  const response = await handleRequest(request(), env, async (url, options) => {
    calls.push({ url, redirect: options.redirect })
    return new Response(null, { status: 307, headers: { Location: 'https://other.invalid/', ETag: 'mock' } })
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].redirect, 'manual')
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /other.invalid|00Test|queryamala/)
})

test('Worker rejects cross-origin, malformed, oversized or misconfigured uploads before PUT', async () => {
  let writes = 0
  const send = () => { writes++ }
  for (const [req, overrides, status] of [
    [request('A', png, 'https://elsewhere.invalid'), {}, 403],
    [request('../X'), {}, 400],
    [request('A', Buffer.from('invalid')), {}, 415],
    [request(), { IMAGES: { info: () => ({ width: 6000, height: 5000 }) } }, 415],
    [request(), { IMAGES: null }, 503],
    [request(), { AZURE_STORAGE_CONTAINER: 'other' }, 503],
    [request(), { AZURE_STORAGE_CONNECTION_STRING: 'AccountName=other;AccountKey=bad' }, 503],
    [request('A', Buffer.alloc(10485761)), {}, 413],
  ]) {
    assert.equal((await handleRequest(req, { ...env, ...overrides }, send)).status, status)
  }
  assert.equal(writes, 0)
})

test('configuration support codes identify the missing binding without echoing values', async () => {
  for (const [overrides, code] of [
    [{ IMAGES: undefined }, 'U01'],
    [{ AZURE_STORAGE_CONTAINER: 'private-container' }, 'U02'],
    [{ AZURE_STORAGE_CONNECTION_STRING: undefined }, 'U03'],
    [{ AZURE_STORAGE_CONNECTION_STRING: 'private-input' }, 'U04'],
  ]) {
    const result = await handleRequest(request(), { ...env, ...overrides }, () => assert.fail())
    assert.equal(result.status, 503)
    const text = await result.text()
    assert.ok(text.includes(code))
    assert.doesNotMatch(text, /private-|00Test|AccountKey/)
  }
})

test('Worker protects SAS and patient details and requires a confirmed Azure receipt', async () => {
  const sas = { ...env, AZURE_STORAGE_CONNECTION_STRING: 'BlobEndpoint=https://queryamala.blob.core.windows.net/;SharedAccessSignature=sv=test&sig=mock' }
  for (const status of [201, 403, 409, 0]) {
    const result = await handleRequest(request(), sas, async url => {
      if (!status) throw Error(url)
      return new Response(null, { status })
    })
    assert.equal(result.status, 502)
    assert.doesNotMatch(await result.text(), /00Test|sig=|queryamala/)
  }
})

test('Worker forwards only processed JPEG, PNG and WebP without retained EXIF', async () => {
  const sharp = (await import('sharp')).default
  for (const format of ['jpeg', 'png', 'webp']) {
    const type = 'image/' + format
    const source = await sharp({ create: { width: 8, height: 4, channels: 3, background: 'green' } })
      .withMetadata({ orientation: 6 }).toFormat(format).toBuffer()
    const clean = await sharp(source).autoOrient().toFormat(format).toBuffer()
    const writes = []
    for (const output of [source, clean]) {
      const IMAGES = {
        info: env.IMAGES.info,
        input: () => ({ output: () => ({ image: () => new Blob([output]).stream() }) }),
      }
      const response = await handleRequest(request('010', source, base, type), { ...env, IMAGES }, async (_, options) => {
        writes.push(options.body)
        return new Response(null, { status: 201, headers: { etag: 'mock' } })
      })
      assert.equal(response.status, output === source ? 415 : 201)
    }
    assert.deepEqual(writes, [clean])
  }
})
