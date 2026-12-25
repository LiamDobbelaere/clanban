// Images on tickets: files in the data folder, known by their file name.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { UserError } from './board.mjs'

export const IMAGE_ID = /^[0-9a-f]{16}\.(png|jpg|gif|webp)$/
const TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
const MAX_MB = 20

// Decided by the content, not the name, so nothing else can be stored or served as an image.
function kindOf(b) {
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  if (b.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg'
  if (/^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'gif'
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
}

export class Images {
  constructor(dir) { this.dir = dir; fs.mkdirSync(dir, { recursive: true }) }

  add(bytes) {
    const kind = kindOf(bytes)
    if (!kind) throw new UserError('That is not a PNG, JPEG, GIF or WebP image.')
    if (bytes.length > MAX_MB * 1024 * 1024) throw new UserError(`That image is larger than ${MAX_MB} MB.`)
    const id = `${crypto.randomBytes(8).toString('hex')}.${kind}`
    fs.writeFileSync(path.join(this.dir, id), bytes)
    return id
  }
  addFile(file) {
    const info = fs.statSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) throw new UserError(`There is no file at ${file}`)
    if (info.size > MAX_MB * 1024 * 1024) throw new UserError(`That image is larger than ${MAX_MB} MB.`)
    return this.add(fs.readFileSync(file))
  }
  read(id) {
    const file = path.join(this.dir, id)
    if (!IMAGE_ID.test(id) || !fs.existsSync(file)) return null
    return { type: TYPES[id.split('.')[1]], bytes: fs.readFileSync(file) }
  }
  // Removes what no ticket uses. Recent files are kept, because they may belong to a ticket that is still being written.
  sweep(used) {
    for (const id of fs.readdirSync(this.dir)) {
      const file = path.join(this.dir, id)
      if (IMAGE_ID.test(id) && !used.has(id) && Date.now() - fs.statSync(file).mtimeMs > 86_400_000) fs.unlinkSync(file)
    }
  }
}
