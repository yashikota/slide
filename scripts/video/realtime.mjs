// Real-time video mode. All narration is synthesized first, so every click
// time is known before recording starts. Each slide is then played in
// Chromium at normal speed and its screen is streamed to FFmpeg as JPEG
// frames. No PNG files are written and the Playwright clock is not mocked.
import { createServer, resolveOptions } from '@slidev/cli'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { freemem } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-chromium'
import { parseNotes } from '../../themes/biim/composables/notes.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

export function parseRange(range, count) {
  if (!range)
    return Array.from({ length: count }, (_, index) => index + 1)
  const selected = new Set()
  for (const part of String(range).split(',')) {
    const match = part.trim().match(/^(\d+)(?:-(\d+))?$/)
    if (!match)
      throw new Error(`Invalid --range part "${part}". Use slide numbers such as 1,3-5.`)
    const from = Number(match[1])
    const to = Number(match[2] ?? match[1])
    if (from < 1 || to > count || from > to)
      throw new Error(`--range ${part} is outside slides 1-${count}.`)
    for (let no = from; no <= to; no++)
      selected.add(no)
  }
  return [...selected].sort((a, b) => a - b)
}

// One state per click from the slide's first click to its last. A state
// lasts as long as its narration (with the tail the CLI added) or `hold`.
export function planTimeline(slides, holdFrames) {
  const speech = []
  let frame = 0
  const clips = slides.map(slide => {
    const states = []
    for (let click = slide.start; click <= slide.clicks; click++) {
      const job = slide.speech.get(click)
      const count = job ? job.frames : holdFrames
      if (job)
        speech.push({ id: job.id, frame })
      states.push({ click, start: frame, frames: count })
      frame += count
    }
    return { no: slide.no, start: states[0].start, frames: frame - states[0].start, states }
  })
  return { frames: frame, speech, clips }
}

async function main() {
  const job = JSON.parse(await readFile(process.argv[2], 'utf8'))
  const { entry, dir, lang: langOverride, voice: voiceOverride, fps, width, holdFrames, silent, range } = job
  const options = await resolveOptions({ entry, routerMode: 'history' }, 'dev')
  const { config, headmatter } = options.data
  const lang = langOverride || headmatter.lang || 'ja'
  const language = String(lang).toLowerCase().split('-')[0]
  if (!['ja', 'en'].includes(language))
    throw new Error('Set lang: ja or lang: en, or specify --lang.')
  const voice = voiceOverride || (language === 'en' ? 'en-alba' : 'aoi')
  const height = Math.max(2, Math.round(width / config.aspectRatio / 2) * 2)
  const dependencyRoots = [join(root, 'node_modules'), options.cliRoot.replace(/[/\\]\.pnpm[/\\].*$/i, '')]

  const all = options.data.slides
  if (!all.length)
    throw new Error('The deck has no enabled slides.')
  const slides = parseRange(range, all.length).map(no => {
    const { frontmatter, note } = all[no - 1]
    return { no, start: frontmatter.clicksStart ?? 0, cues: parseNotes(note), speech: new Map() }
  })

  // 1. Synthesize every narration segment before the browser starts. The CLI
  // answers with the length of each segment in frames.
  const replies = createInterface({ input: process.stdin, terminal: false })
  const pending = new Map()
  replies.on('line', line => {
    const { id, frames, error } = JSON.parse(line)
    pending.get(id)?.({ frames, error })
    pending.delete(id)
  })
  replies.on('close', () => {
    for (const resolve of pending.values())
      resolve({ error: 'The video CLI closed the speech stream.' })
    pending.clear()
  })
  let id = 0
  const waits = []
  for (const slide of slides) {
    const narration = new Map()
    for (const { click, text } of slide.cues) {
      const state = Math.max(click, slide.start)
      narration.set(state, [narration.get(state), text].filter(Boolean).join('\n'))
    }
    if (silent)
      continue
    const clips = []
    for (const [click, text] of [...narration].sort(([a], [b]) => a - b)) {
      if (!text)
        continue
      const clip = { id: id++, text }
      clips.push(clip)
      waits.push(new Promise(resolve => pending.set(clip.id, resolve)).then(({ frames, error }) => {
        if (error)
          throw new Error(`Slide ${slide.no}, click ${click}: ${error}`)
        slide.speech.set(click, { id: clip.id, frames })
        console.log(`Narration ${clip.id + 1} · slide ${slide.no}, click ${click} · ${(frames / fps).toFixed(1)} s`)
      }))
    }
    if (clips.length)
      process.stdout.write('slidev-video:speech ' + JSON.stringify({ voice, clips }) + '\n')
  }
  console.log(`Synthesizing ${waits.length} narration segment(s)`)
  await Promise.all(waits)
  replies.close()
  process.stdin.pause()
  console.log('Narration ready. Aoikane is no longer needed.')

  let server, browser
  try {
    server = await createServer(options, {
      server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: dependencyRoots } },
      cacheDir: join(dir, 'vite'),
    })
    await server.listen(0)
    browser = await chromium.launch({
      executablePath: process.env.SLIDEV_CHROMIUM,
      args: ['--disable-features=PaintHolding'],
    })
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
    const url = server.resolvedUrls.local[0]
    await page.goto(new URL(`${slides[0].no}?embedded=true`, url).href, { waitUntil: 'load', timeout: 120_000 })
    await page.waitForFunction(() => !!window.__slidev__?.nav, undefined, { polling: 50, timeout: 30_000 })

    // 2. Visit every slide once at its last click. This compiles each slide in
    // Vite, decodes its images and counts its clicks, so nothing loads while
    // recording.
    for (const slide of slides) {
      await go(page, slide.no, slide.start, true)
      // v-click elements register their steps after the slide mounts.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      slide.clicks = await page.evaluate(() => window.__slidev__.nav.clicksTotal)
      await go(page, slide.no, slide.clicks)
      await settle(page, slide.no)
      const invalid = slide.cues.find(cue => cue.click > slide.clicks)
      if (invalid)
        throw new Error(`Slide ${slide.no} has narration at click ${invalid.click}, but only ${slide.clicks} click(s). Add a v-click step or fix the note marker.`)
    }
    await go(page, slides[0].no, slides[0].start)
    await settle(page, slides[0].no)

    const timeline = planTimeline(slides, holdFrames)
    console.log(`Recording ${slides.length} slide(s) · ${(timeline.frames / fps).toFixed(1)} s in real time`)

    // 3. Stream the screen. Keep the newest frame; the clip writer repeats it
    // until Chromium paints something new.
    const cdp = await page.context().newCDPSession(page)
    let latest = null
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      latest = Buffer.from(data, 'base64')
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 95, maxWidth: width, maxHeight: height, everyNthFrame: 1 })
    for (let i = 0; !latest; i++) {
      if (i > 200)
        throw new Error('Chromium sent no screencast frame.')
      await sleep(10)
    }

    const files = []
    for (const [index, clip] of timeline.clips.entries()) {
      const file = `clip-${String(index).padStart(4, '0')}.mp4`
      const previous = index > 0 ? timeline.clips[index - 1].no : null
      const changes = clip.states.map(({ click, start }, state) => ({
        frame: start - clip.start,
        run: () => go(page, clip.no, click, state === 0 && previous !== clip.no),
      }))
      // The first slide is already on screen.
      if (index === 0)
        changes.shift()
      const free = freemem() / 2 ** 30
      console.log(`Slide ${clip.no} (${index + 1}/${timeline.clips.length}) · ${clip.states.length} state(s) · ${(clip.frames / fps).toFixed(1)} s · free RAM ${free.toFixed(1)} GB`)
      const late = await recordClip({ file: join(dir, file), frames: clip.frames, changes, frame: () => latest, fps, width, height })
      if (late > 2)
        console.log(`  ${late} frame(s) were repeated to keep real time`)
      files.push(file)
    }
    await cdp.send('Page.stopScreencast')
    await writeFile(join(dir, 'rendered.json'), JSON.stringify({ frames: timeline.frames, speech: timeline.speech, clips: files }))
  }
  finally {
    try { await browser?.close() }
    finally { await server?.close() }
  }
}

async function go(page, slide, click, pageChanged = false) {
  await page.evaluate(({ slide, click }) => window.__slidev__.nav.go(slide, click, true), { slide, click })
  const state = await page.evaluate(() => ({ slide: window.__slidev__.nav.currentSlideNo, click: window.__slidev__.nav.clicks }))
  if (state.slide !== slide || state.click !== click)
    throw new Error(`Cannot navigate to slide ${slide}, click ${click}: ${JSON.stringify(state)}`)
  if (pageChanged)
    await settle(page, slide).catch(() => {})
}

async function settle(page, slide) {
  await page.locator(`[data-slidev-no="${slide}"] .slidev-layout`).first().waitFor({ state: 'attached', timeout: 60_000 })
  await page.evaluate(async (slide) => {
    const root = document.querySelector(`[data-slidev-no="${slide}"]`)
    await document.fonts.ready
    await Promise.all([...root.querySelectorAll('img')].map(img => {
      img.loading = 'eager'
      return img.decode().catch(() => {})
    }))
  }, slide)
}

// Write exactly `frames` frames at `fps` against the wall clock. If a write
// falls behind, the current screen is repeated so the clip keeps its length
// and the planned click times stay aligned with the narration.
async function recordClip({ file, frames, changes, frame, fps, width, height }) {
  const encoder = spawn(process.env.FFMPEG || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-frames:v', String(frames), '-vf', `scale=${width}:${height},format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(fps),
    '-video_track_timescale', String(fps * 1000), file,
  ], { stdio: ['pipe', 'inherit', 'inherit'] })
  const exited = once(encoder, 'exit')
  const start = performance.now()
  let written = 0
  let next = 0
  let repeated = 0
  let failure
  const pendingChanges = []
  while (written < frames) {
    while (next < changes.length && changes[next].frame <= written) {
      pendingChanges.push(changes[next++].run().catch(error => { failure ??= error }))
    }
    if (failure)
      break
    const due = Math.min(frames, Math.floor((performance.now() - start) * fps / 1000) + 1)
    if (due - written > 1)
      repeated += due - written - 1
    while (written < due) {
      if (!encoder.stdin.write(frame()))
        await once(encoder.stdin, 'drain')
      written++
      if (next < changes.length && changes[next].frame <= written)
        break
    }
    const wait = start + written * 1000 / fps - performance.now()
    if (wait > 1)
      await sleep(wait)
  }
  encoder.stdin.end()
  await Promise.all(pendingChanges)
  const [code] = await exited
  if (failure)
    throw failure
  if (code !== 0)
    throw new Error(`FFmpeg exited with code ${code} while encoding ${file}`)
  return repeated
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
