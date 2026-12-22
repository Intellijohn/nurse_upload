import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { createApp, openContainer, preparePhoto } from './server.js'

const syntheticId = '00Test-009'

// One synthetic pixel.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const mockContainer = upload => ({
  getBlockBlobClient: name => ({ uploadData: (...args) => upload(name, ...args) }),
})

function mockSharp(bytes, options) {
  assert.equal(options.limitInputPixels, 25_000_000)
  assert.equal(options.failOn, 'warning')
  assert.deepEqual(bytes, png)
  const steps = []
  return {
    metadata: async () => ({ format: 'png' }),
    autoOrient: () => steps.push('orient'),
    png: () => steps.push('png'),
    toBuffer: async () => {
      assert.deepEqual(steps, ['orient', 'png'])
      return Buffer.from('synthetic re-encoded output')
    },
  }
}

async function serve(t, container, decoder = mockSharp) {
  const server = createApp(container, decoder).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  return {
    get: path => fetch(base + path),
    post: (bytes = png, type = 'image/png', origin = base, ids = [syntheticId]) => {
      const body = new FormData()
      for (const id of ids) body.append('patientId', id)
      body.append('photo', new Blob([bytes], { type }), 'photo')
      return fetch(base + '/api/photos', {
        method: 'POST', body,
        headers: { 'X-Photo-Upload': '1', ...(origin && { Origin: origin }) },
      })
    },
  }
}

test('serves only public assets and fails closed without storage', async t => {
  const { get, post } = await serve(t, await openContainer({}))
  for (const path of ['/', '/app.js', '/style.css', '/welcare-logo.png']) {
    assert.equal((await get(path)).status, 200)
  }
  assert.equal((await get('/server.js')).status, 404)
  assert.equal((await post()).status, 503)
})

test('rejects invalid, mismatched, oversized and cross-origin uploads before storage', async t => {
  let writes = 0
  const { post } = await serve(t, mockContainer(() => writes++))
  assert.equal((await post(Buffer.alloc(0))).status, 415)
  assert.equal((await post(Buffer.from('plain text'))).status, 415)
  const mismatch = await post(png, 'image/jpeg')
  assert.equal(mismatch.status, 415)
  assert.match((await mismatch.json()).error, /does not match/)
  const truncated = await post(png.subarray(0, -1))
  assert.equal(truncated.status, 415)
  assert.match((await truncated.json()).error, /incomplete/)
  assert.equal((await post(Buffer.alloc(10485761))).status, 413)
  assert.equal((await post(png, 'image/png', 'https://other.invalid')).status, 403)
  assert.equal((await post(png, 'image/png', null)).status, 403)
  assert.equal(writes, 0)
})

test('rejects missing, duplicate, malformed and traversal IDs without a write', async t => {
  let writes = 0
  const { post } = await serve(t, mockContainer(() => writes++))
  for (const ids of [
    [], [syntheticId, syntheticId], [''], [' '], ['-ABC'], ['A--B'], ['A/B'], ['A\nB'], ['X'.repeat(33)],
    ['..'], ['../other'], ['A/../B'], ['..\\other'], ['%2e%2e%2fother'], ['A%2FB'], ['/A'], ['A/'],
  ]) {
    const response = await post(png, 'image/png', undefined, ids)
    assert.equal(response.status, 400)
    assert.equal((await response.text()).includes(syntheticId), false)
  }
  assert.equal(writes, 0)
})

test('uploads without a patient key and omits custom blob metadata and tags', async t => {
  let options
  const { post } = await serve(t, mockContainer((_name, _bytes, uploadOptions) => {
    options = uploadOptions
    return { etag: 'mock-confirmation' }
  }))
  const response = await post()
  assert.equal(response.status, 201)
  assert.equal(Object.hasOwn(options, 'metadata'), false)
  assert.equal(Object.hasOwn(options, 'tags'), false)
  assert.equal(JSON.stringify(options).includes(syntheticId), false)
})

test('repeated uploads share the exact ID prefix with unique create-only names and private responses', async t => {
  const stored = new Map()
  const { post } = await serve(t, mockContainer((name, bytes, options) => {
    stored.set(name, { bytes, options })
    return { etag: 'mock-confirmation' }
  }))
  for (let i = 0; i < 2; i++) {
    const response = await post()
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { saved: true })
  }
  assert.equal(stored.size, 2)
  for (const [blobName, { bytes, options }] of stored) {
    const parts = blobName.split('/')
    assert.equal(parts.length, 2)
    assert.equal(parts[0], syntheticId)
    assert.match(parts[1], /^[a-f0-9-]{36}\.png$/)
    assert.equal(JSON.stringify(options).includes(syntheticId), false)
    assert.deepEqual(bytes, Buffer.from('synthetic re-encoded output'))
    assert.equal(options.blobHTTPHeaders.blobContentType, 'image/png')
    assert.equal(options.blobHTTPHeaders.blobCacheControl, 'private, no-store')
    assert.equal(options.conditions.ifNoneMatch, '*')
  }
})

test('distinct IDs including case and leading zero variants use separate folders', async t => {
  const folders = []
  const { post } = await serve(t, mockContainer(name => {
    folders.push(name.split('/')[0])
    return { etag: 'mock-confirmation' }
  }))
  const ids = ['00Test-009', '00test-009', 'Test-009', '0001', '1', 'B'.repeat(32)]
  for (const id of ids) {
    const response = await post(png, 'image/png', undefined, [id])
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { saved: true })
  }
  assert.deepEqual(folders, ids)
})

test('uses only the specified container and rejects invalid settings or HTTP', async () => {
  const env = { AZURE_STORAGE_CONNECTION_STRING: 'mock-input', AZURE_STORAGE_CONTAINER: 'nurse-upload' }
  const calls = []
  const sdk = url => async () => ({
    BlobServiceClient: {
      fromConnectionString(value) {
        calls.push(value)
        return { url, getContainerClient: name => ({ name }) }
      },
    },
  })
  const secure = sdk('https://queryamala.blob.core.windows.net/')
  for (const name of ['', 'a', '../other', 'not--valid', 'UPPER']) {
    assert.equal(await openContainer({ ...env, AZURE_STORAGE_CONTAINER: name }, secure), null)
  }
  assert.equal(calls.length, 0)
  assert.equal(await openContainer(env, sdk('http://storage.invalid/')), null)
  assert.equal(await openContainer(env, sdk('https://storage.invalid/')), null)
  assert.deepEqual(await openContainer(env, secure), { name: 'nurse-upload' })
  assert.deepEqual(calls, ['mock-input', 'mock-input', 'mock-input'])
})

test('rejects decoder failures, format mismatches, multiple frames and excessive output', async t => {
  let writes = 0
  const container = mockContainer(() => writes++)
  for (const [overrides, expected] of [
    [{ toBuffer: async () => { throw Error('private decoder detail') } }, 415],
    [{ metadata: async () => ({ format: 'jpeg' }) }, 415],
    [{ metadata: async () => ({ format: 'png', pages: 2 }) }, 415],
    [{ toBuffer: async () => Buffer.alloc(10485761) }, 413],
  ]) {
    const { post } = await serve(t, container, (...args) => ({ ...mockSharp(...args), ...overrides }))
    const response = await post()
    assert.equal(response.status, expected)
    assert.doesNotMatch(await response.text(), /private decoder detail/)
  }
  assert.equal(writes, 0)
})

test('no success without a storage receipt', async t => {
  const { post } = await serve(t, mockContainer(() => ({})))
  assert.equal((await post()).status, 502)
})

test('real local decoder strips synthetic metadata when installed', async t => {
  try {
    import.meta.resolve('sharp')
  } catch {
    return t.skip('sharp is not installed')
  }
  const sharp = (await import('sharp')).default
  for (const format of ['png', 'jpeg', 'webp']) {
    const input = await sharp({ create: { width: 8, height: 4, channels: 3, background: 'blue' } })
      .withMetadata({ orientation: 6 }).toFormat(format).toBuffer()
    const output = await preparePhoto(sharp, input, 'image/' + format)
    const meta = await sharp(output).metadata()
    assert.equal(meta.format, format)
    assert.equal(meta.exif, undefined)
    assert.equal(meta.width, 4)
    assert.equal(meta.height, 8)
  }
})

test('awaits provider failure and hides internal details', async t => {
  const logs = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, method, (...args) => logs.push(args.join(' ')))
  }
  const { post } = await serve(t, mockContainer(async () => {
    await new Promise(resolve => setImmediate(resolve))
    throw Error('private detail ' + syntheticId)
  }))
  const response = await post()
  assert.equal(response.status, 502)
  const text = await response.text()
  assert.doesNotMatch(text, /private detail/)
  assert.equal(text.includes(syntheticId), false)
  assert.equal(logs.join(' ').includes(syntheticId), false)
})

async function loadPage(fetch) {
  const html = await readFile('public/index.html', 'utf8')
  const elements = {}
  for (const [, id] of html.matchAll(/id="(\w+)"/g)) {
    elements[id] = {
      disabled: id === 'save',
      hidden: id === 'success',
      focus() { this.focused = true },
      clicks: 0,
      click() { this.clicks++ },
      classList: { toggle() {}, remove() {} },
      removeAttribute(key) { delete this[key] },
      setAttribute(key, value) { this[key] = value },
    }
  }
  elements.patientId.value = ''
  elements.preview.decode = async () => {}
  runInNewContext(await readFile('public/app.js', 'utf8'), {
    document: { getElementById: id => elements[id] }, URL, FormData,
    window: { addEventListener() {} },
    fetch,
  })
  return elements
}

test('Choose photo opens the single standard picker directly', async () => {
  const html = await readFile('public/index.html', 'utf8')
  assert.equal(html.match(/type="file"/g)?.length, 1)
  assert.doesNotMatch(html, /<dialog|capture=|aria-haspopup|Take photo|Choose existing photo/)
  assert.match(html, /id="label">Submit</)
  const { choose, file } = await loadPage()
  assert.equal(file.clicks, 0)
  choose.onclick()
  assert.equal(file.clicks, 1)
})

test('file selection requires a valid ID and explicit Submit', async t => {
  const writes = []
  const { post } = await serve(t, mockContainer((name, bytes, options) => {
    writes.push({ name, options })
    return { etag: 'mock-confirmation' }
  }))
  let requests = 0
  const { file, preview, save, patientId, choose, label, upload, success, startNew, uploaded } = await loadPage(async (path, { body }) => {
    requests++
    assert.equal(path, '/api/photos')
    assert.equal(choose.disabled, true)
    assert.equal(label.textContent, 'Submitting…')
    const image = body.get('photo')
    assert.equal(image.name, 'photo')
    return post(await image.arrayBuffer(), image.type, undefined, [body.get('patientId')])
  })
  choose.onclick()
  file.files = [new File([png], 'synthetic.png', { type: 'image/png' })]
  await file.onchange()
  assert.equal(file.value, '')
  assert.equal(preview.hidden, false)
  assert.equal(save.disabled, true)
  patientId.value = syntheticId
  patientId.oninput()
  assert.equal(save.disabled, false)
  assert.equal(requests, 0)
  await save.onclick()
  assert.equal(requests, 1)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].name.split('/')[0], syntheticId)
  assert.equal(writes[0].options.conditions.ifNoneMatch, '*')
  assert.equal(success.hidden, false)
  assert.equal(upload.hidden, true)
  assert.equal(uploaded.focused, true)
  assert.equal(preview.hidden, true)
  assert.equal(patientId.value, '')
  assert.equal(choose.disabled, false)
  assert.equal(label.textContent, 'Submit')
  startNew.onclick()
  assert.equal(success.hidden, true)
  assert.equal(upload.hidden, false)
  assert.equal(patientId.focused, true)
  assert.equal(patientId.value, '')
  assert.equal(preview.src, undefined)
  assert.equal(save.disabled, true)
  assert.equal(requests, 1)
})

test('cancelling the picker preserves the preview', async () => {
  const { file, choose, preview } = await loadPage()
  choose.onclick()
  file.files = [new File([png], 'test.png', { type: 'image/png' })]
  await file.onchange()
  const src = preview.src
  assert.match(src, /^blob:/)
  choose.onclick()
  assert.equal(file.clicks, 2)
  file.files = []
  await file.onchange()
  assert.equal(preview.src, src)
  assert.equal(preview.hidden, false)
  URL.revokeObjectURL(src)
})

test('file picker enforces format, byte and pixel limits', async () => {
  const { file, preview, save, status, patientId } = await loadPage()
  patientId.value = syntheticId
  file.files = [new File([png], 'synthetic.heic', { type: 'image/heic' })]
  await file.onchange()
  assert.match(status.textContent, /Unsupported/)
  file.files = [{ type: 'image/jpeg', size: 10 * 1024 * 1024 + 1 }]
  await file.onchange()
  assert.match(status.textContent, /10 MB/)
  preview.naturalWidth = 5001
  preview.naturalHeight = 5000
  file.files = [new File([png], 'test.png', { type: 'image/png' })]
  await file.onchange()
  assert.match(status.textContent, /25 megapixels/)
  assert.equal(save.disabled, true)
  assert.equal(preview.hidden, true)
})

test('missing Worker route or HTML fallback keeps the form and reports service unavailable', async () => {
  for (const statusCode of [200, 404, 405]) {
    const { file, save, patientId, status, preview, success } = await loadPage(async () =>
      new Response('<html>site</html>', { status: statusCode, headers: { 'Content-Type': 'text/html' } }))
    patientId.value = syntheticId
    file.files = [new File([png], 'test.png', { type: 'image/png' })]
    await file.onchange()
    await save.onclick()
    assert.match(status.textContent, /service is unavailable/)
    assert.equal(success.hidden, true)
    assert.equal(preview.hidden, false)
    assert.equal(save.disabled, false)
    URL.revokeObjectURL(preview.src)
  }
})

test('preview, failed save, retry and cleanup with simulated DOM and network', async () => {
  const photo = new File([png], syntheticId + '.png', { type: 'image/png' })
  let requests = 0
  const { choose, preview, save, status, patientId, success, upload } = await loadPage(async (path, options) => {
      assert.equal(path, '/api/photos')
      assert.equal(JSON.stringify(options.headers).includes(syntheticId), false)
      assert.equal(options.body.get('photo').name, 'photo')
      assert.equal(options.body.get('patientId'), syntheticId)
      assert.equal(patientId.disabled, true)
      return ++requests === 1 ? Response.json({ error: 'Unavailable' }, { status: 503 })
        : Response.json({ saved: true }, { status: 201 })
  })
  choose.ondrop({ preventDefault() {}, dataTransfer: { files: [photo] } })
  await new Promise(resolve => setImmediate(resolve))
  assert.match(preview.src, /^blob:/)
  assert.equal(preview.hidden, false)
  assert.equal(save.disabled, true)
  patientId.value = 'invalid/id'
  patientId.oninput()
  await save.onclick()
  assert.equal(requests, 0)
  patientId.value = syntheticId
  patientId.oninput()
  await save.onclick()
  assert.equal(status.textContent, 'Unavailable')
  assert.equal(success.hidden, true)
  assert.equal(upload.hidden, false)
  assert.equal(patientId.value, syntheticId)
  assert.equal(save.disabled, false)
  assert.equal(preview.hidden, false)
  await save.onclick()
  assert.equal(success.hidden, false)
  assert.equal(patientId.value, '')
  assert.equal(preview.hidden, true)
  assert.equal(save.disabled, true)
})
