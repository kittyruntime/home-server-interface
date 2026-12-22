// Subtitles next to a film ("Film.srt", "Film.fr.srt"), for the browser's own
// player, which only reads WebVTT.

export interface Subtitle { path: string; label: string }

export function subtitlesFor(film: string, files: readonly { name: string; path: string; type: string }[]): Subtitle[] {
  const base = film.replace(/\.[^.]+$/, '')
  return files.flatMap(f => {
    if (f.type !== 'file' || !f.name.startsWith(`${base}.`)) return []
    const rest = /^(?:(.+)\.)?(?:srt|vtt)$/i.exec(f.name.slice(base.length + 1))
    return rest ? [{ path: f.path, label: rest[1] ?? '' }] : []
  })
}

export function toVtt(text: string): string {
  // A byte order mark, as Windows editors leave.
  const body = (text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text).replace(/\r\n?/g, '\n')
  if (body.startsWith('WEBVTT')) return body
  return `WEBVTT\n\n${body.replace(/^(\d{1,2}:\d{2}:\d{2}),(\d{3}) --> (\d{1,2}:\d{2}:\d{2}),(\d{3})/gm, '$1.$2 --> $3.$4')}`
}
