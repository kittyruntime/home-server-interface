import { extensionOf } from './file-sort'

// The families of files people think in, for the filters, the thumbnails and
// the view a folder opens in.

export const CATEGORIES = ['image', 'video', 'audio', 'document', 'archive', 'other'] as const
export type Category = typeof CATEGORIES[number]

const EXTENSIONS: Record<Exclude<Category, 'other'>, string> = {
  image: 'jpg jpeg png gif webp avif bmp ico svg tif tiff heic heif raw cr2 cr3 nef arw dng',
  video: 'mp4 m4v mov mkv webm avi wmv flv mpg mpeg ts m2ts 3gp ogv',
  audio: 'mp3 flac wav ogg oga opus m4a aac wma aiff alac',
  document: 'pdf doc docx odt rtf txt md markdown epub xls xlsx ods csv tsv ppt pptx odp',
  archive: 'zip tar gz tgz bz2 xz zst 7z rar iso',
}
const BY_EXTENSION = new Map(Object.entries(EXTENSIONS).flatMap(([c, list]) => list.split(' ').map(e => [e, c as Category] as const)))

export const categoryOf = (name: string): Category => BY_EXTENSION.get(extensionOf(name)) ?? 'other'

/** What the server makes a thumbnail of (camera raws and drawings keep their icon). */
const THUMBS = new Set('jpg jpeg png gif webp bmp ico avif tif tiff heic heif mp4 m4v mov mkv webm avi wmv flv mpg mpeg ts m2ts 3gp ogv mp3 flac m4a ogg oga opus aac wma aiff'.split(' '))
export const hasThumb = (name: string): boolean => THUMBS.has(extensionOf(name))

/** Pictures no browser shows by itself: the server's rendering is what one sees. */
const RENDERED = new Set(['heic', 'heif', 'tif', 'tiff'])
export const needsRendering = (name: string): boolean => RENDERED.has(extensionOf(name))

/** What the full-screen viewer opens. */
export function isViewable(name: string): boolean {
  const c = categoryOf(name)
  return c === 'video' || c === 'audio' || (c === 'image' && hasThumb(name))
}
