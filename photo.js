import { Buffer } from 'node:buffer'

export const limit = 10 * 1024 * 1024
export const requestLimit = limit + 4096 // Multipart framing and ID

export function detectImage(bytes) {
  if (bytes.length >= 24 && bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.toString('latin1', 0, 4) === 'RIFF' &&
      ['WEBPVP8 ', 'WEBPVP8L', 'WEBPVP8X'].includes(bytes.toString('latin1', 8, 16))) {
    return 'image/webp'
  }
  if (bytes.length >= 45 && bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' &&
      bytes.toString('latin1', 12, 16) === 'IHDR' &&
      bytes.toString('latin1', bytes.length - 8, bytes.length - 4) === 'IEND') return 'image/png'
  if (bytes.length >= 12 && bytes.toString('hex', 0, 3) === 'ffd8ff' &&
      bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return 'image/jpeg'
}

export async function validateFields(fields) {
  const id = fields.get('patientId')
  const file = fields.get('photo')
  if (typeof id !== 'string' || id.length > 32 || !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(id)) {
    return reject(400, { error: 'Enter a valid patient ID.' })
  }
  if (!(file instanceof File) || Array.from(fields.keys()).length !== 2) {
    return reject(400, { error: 'Send one patient ID and one photo.' })
  }
  if (file.size > limit) return reject(413, { error: 'Choose a photo up to 10 MB.' })
  const bytes = Buffer.from(await file.arrayBuffer())
  const type = detectImage(bytes)
  if (!type) return reject(415, { error: 'Unrecognized or incomplete image. Retake it or export a JPEG, PNG or WebP copy.' })
  if (type !== file.type) return reject(415, { error: 'The file type does not match the image data. Export a fresh JPEG, PNG or WebP copy.' })
  return { id, file, type, bytes }
}

function reject(status, { error }) {
  return { status, error }
}
