// Biim shows one line at a time. Other themes keep plain lines in the same
// narration block until they encounter an explicit click marker.
export function parseNotes(note, { biim = false } = {}) {
  const source = (note ?? '').trim()
  if (source.startsWith('{') && source.endsWith('}')) {
    try {
      const settings = JSON.parse(source)
      if (settings && typeof settings === 'object' && !Array.isArray(settings))
        return []
    }
    catch {}
  }

  const cues = []
  let click = 0
  let previous = -1
  let awaitingText = false
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line)
      continue
    const parts = line.split(/(\[click(?::\d+|\+\d+)?\])/g)
    if (biim && parts[0] && !awaitingText)
      click = previous + 1
    for (const part of parts) {
      if (!part.trim())
        continue
      const marker = part.match(/^\[click(?::(\d+)|\+(\d+))?\]$/)
      if (marker) {
        const last = biim ? previous : Math.max(previous, 0)
        click = marker[1] !== undefined ? Number(marker[1]) : Math.max(0, last + Number(marker[2] ?? 1))
        previous = click
        awaitingText = true
        continue
      }
      if (!biim && cues.at(-1)?.click === click)
        cues.at(-1).text += '\n' + part.trim()
      else
        cues.push({ click, text: part.trim() })
      previous = click
      awaitingText = false
    }
  }
  return cues
}
