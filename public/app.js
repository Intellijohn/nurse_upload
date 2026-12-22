const byId = id => document.getElementById(id)
const file = byId('file')
const choose = byId('choose')
const preview = byId('preview')
const remove = byId('remove')
const save = byId('save')
const status = byId('status')
const patientId = byId('patientId')
let selected
let url

function updateSave() {
  const id = patientId.value
  const valid = id.length <= 32 && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(id)
  patientId.setAttribute('aria-invalid', String(Boolean(id) && !valid))
  save.disabled = !selected || !valid || patientId.disabled
}

patientId.oninput = () => {
  message('')
  updateSave()
}

function message(text, error = false) {
  status.classList.toggle('error', error)
  status.textContent = text
}

function clearPhoto() {
  selected = null
  save.disabled = true
  preview.hidden = byId('details').hidden = true
  byId('empty').hidden = false
  byId('name').textContent = ''
  choose.removeAttribute('aria-label')
  preview.removeAttribute('src')
  if (url) URL.revokeObjectURL(url)
  url = null
  message('')
}

async function select(files) {
  if (choose.disabled || !files.length) return
  clearPhoto()
  const photo = files[0]
  if (files.length !== 1) return message('Choose one photo at a time.', true)
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(photo.type)) {
    return message('Unsupported image type. Choose or export a JPEG, PNG or WebP photo.', true)
  }
  if (photo.size > 10 * 1024 * 1024) return message('Choose a photo up to 10 MB.', true)
  const source = URL.createObjectURL(photo)
  url = preview.src = source
  try {
    await preview.decode()
  } catch {
    if (url !== source) return
    clearPhoto()
    return message('Unable to preview this photo. Choose another file.', true)
  }
  if (url !== source) return
  if (preview.naturalWidth * preview.naturalHeight > 25_000_000) {
    clearPhoto()
    return message('Choose a photo up to 25 megapixels.', true)
  }
  selected = photo
  byId('name').textContent = 'Photo selected'
  byId('empty').hidden = true
  choose.setAttribute('aria-label', 'Change photo')
  preview.hidden = byId('details').hidden = false
  updateSave()
}

choose.onclick = () => file.click()
file.onchange = () => {
  const files = Array.from(file.files)
  file.value = ''
  return select(files)
}
choose.ondragover = event => {
  event.preventDefault()
  if (!choose.disabled) choose.classList.add('drag')
}
choose.ondragleave = () => choose.classList.remove('drag')
choose.ondrop = event => {
  event.preventDefault()
  choose.classList.remove('drag')
  select(event.dataTransfer.files)
}
function showUploaded(done) {
  byId('intro').hidden = byId('upload').hidden = done
  byId('success').hidden = !done
  if (done) byId('uploaded').focus()
  else patientId.focus()
}

byId('startNew').onclick = () => showUploaded(false)
remove.onclick = () => {
  clearPhoto()
  patientId.value = ''
  updateSave()
  patientId.focus()
}
window.addEventListener('pagehide', () => {
  patientId.value = ''
  clearPhoto()
})
save.onclick = async () => {
  updateSave()
  if (!selected || save.disabled) return
  patientId.disabled = choose.disabled = remove.disabled = save.disabled = true
  byId('label').textContent = 'Submitting…'
  message('')
  try {
    const body = new FormData()
    body.append('patientId', patientId.value)
    body.append('photo', selected, 'photo')
    const response = await fetch('/api/photos', {
      method: 'POST',
      redirect: 'error',
      headers: { 'X-Photo-Upload': '1' },
      body,
    })
    if (response.status === 413) return message('Upload too large. Choose a smaller photo.', true)
    if (response.status === 404 || response.status === 405 ||
        !response.headers.get('content-type')?.includes('application/json')) {
      return message('The upload service is unavailable. Contact your administrator before retrying.', true)
    }
    const result = await response.json()
    if (response.status !== 201 || result.saved !== true) {
      return message(result.error || 'Could not confirm the save. Please try again.', true)
    }
    clearPhoto()
    patientId.value = ''
    showUploaded(true)
  } catch {
    message('Upload unconfirmed. Check your connection and confirm the photo was not saved before retrying.', true)
  } finally {
    patientId.disabled = choose.disabled = remove.disabled = false
    updateSave()
    byId('label').textContent = 'Submit'
  }
}
