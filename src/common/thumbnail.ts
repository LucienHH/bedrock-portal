import { readFile, stat } from 'fs/promises'
import debugFn from 'debug'

import type Rest from '../rest'
import type { GalleryImage } from '../types/gallery'

const debug = debugFn('bedrock-portal')

/**
 * A path to a JPEG file, or the JPEG bytes.
 */
export type ThumbnailSource = string | Uint8Array

export type Thumbnail = {
  data: Buffer,
  /** The time the image was taken. */
  takenTime: Date,
}

// The time taken used for raw bytes, which have no modification time.
const BUFFER_TAKEN_TIME = new Date(Date.UTC(2024, 0, 1))

/**
 * Reads a thumbnail into memory, from a file path or raw bytes.
 */
export async function loadThumbnail(source: ThumbnailSource): Promise<Thumbnail> {
  let data: Buffer
  let takenTime: Date

  if (typeof source === 'string') {
    const [file, info] = await Promise.all([readFile(source), stat(source)])
    data = file
    takenTime = new Date(Math.floor(info.mtimeMs / 1000) * 1000)
  }
  else {
    data = Buffer.from(source)
    takenTime = BUFFER_TAKEN_TIME
  }

  if (data.length === 0) throw new Error('Thumbnail image is empty')

  if (!(data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF)) {
    debug('Thumbnail does not look like a JPEG; Minecraft may not accept it')
  }

  return { data, takenTime }
}

/**
 * Uploads the image as the account's featured gallery image.
 */
export async function setShowcaseImage(rest: Rest, { data, takenTime }: Thumbnail): Promise<GalleryImage> {
  const image = await rest.uploadGalleryImage(data, { featured: true, takenTime })
  debug(`Set thumbnail as featured gallery image ${image.id}`)
  return image
}
