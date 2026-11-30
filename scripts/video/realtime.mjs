// Real-time video mode. All narration is synthesized first, so every click
// time is known before recording starts. Each slide is then played in
// Chromium at normal speed and its screen is streamed to FFmpeg as JPEG
// frames. No PNG files are written and the Playwright clock is not mocked.
import { createServer, resolveOptions } from '@slidev/cli'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { freemem } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-chromium'
import { parseNotes } from '../../themes/biim/composables/notes.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
// Bump when a change here alters how clips look, to invalidate cached clips.
const CACHE_VERSION = 'realtime-1'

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
  const { entry, dir, lang: langOverride, voice: voiceOverride, fps, width, holdFrames, silent, range, realtimeWorkers: workers = 1, cacheDir, rebuild } = job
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
    const { frontmatter, note, source } = all[no - 1]
    return { no, start: frontmatter.clicksStart ?? 0, cues: parseNotes(note), speech: new Map(), raw: source?.raw ?? JSON.stringify(all[no - 1]) }
  })

  // 1. Synthesize every narration segment before the browser starts. The CLI
  // answers with the length of each segment in frames and reuses cached
  // segments whose text and voice did not change.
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
      }))
    }
    if (clips.length)
      process.stdout.write('slidev-video:speech ' + JSON.stringify({ voice, clips }) + '\n')
  }
  const synthesisStart = performance.now()
  console.log(`Preparing ${waits.length} narration segment(s)`)
  await Promise.all(waits)
  replies.close()
  process.stdin.pause()
  console.log(`Narration ready in ${((performance.now() - synthesisStart) / 1000).toFixed(1)} s. Aoikane is no longer needed.`)

  // 2. Work out which slide clips can be reused. A clip depends on its slide,
  // the files it references, the deck-wide styles and theme, the slide before
  // it (the page transition starts there) and its narration lengths.
  const cache = cacheDir ? createClipCache(cacheDir) : null
  const deckKey = cache ? await hashDeck(options, { width, height, fps }) : ''
  for (const slide of slides)
    slide.key = hash(deckKey, slide.raw, await hashAssets(slide.raw, options.userRoot))
  const known = cache ? await cache.readClicks() : {}
  for (const slide of slides) {
    if (known[slide.key] !== undefined)
      slide.clicks = known[slide.key]
  }

  let server, browser, context, url
  async function openBrowser() {
    server = await createServer(options, {
      server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: dependencyRoots } },
      cacheDir: join(dir, 'vite'),
    })
    await server.listen(0)
    browser = await chromium.launch({
      executablePath: process.env.SLIDEV_CHROMIUM,
      args: ['--disable-features=PaintHolding'],
    })
    // Pages share one context, so they share the HTTP cache.
    context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    url = server.resolvedUrls.local[0]
  }
  async function openPage() {
    const page = await context.newPage()
    await page.goto(new URL(`${slides[0].no}?embedded=true`, url).href, { waitUntil: 'load', timeout: 120_000 })
    await page.waitForFunction(() => !!window.__slidev__?.nav, undefined, { polling: 50, timeout: 30_000 })
    return page
  }

  try {
    // 3. Count the clicks of slides that are new or changed.
    const unknown = slides.filter(slide => slide.clicks === undefined)
    if (unknown.length) {
      await openBrowser()
      const page = await openPage()
      for (const slide of unknown) {
        await show(page, slide.no, slide.start, slide.start)
        slide.clicks = await page.evaluate(() => window.__slidev__.nav.clicksTotal)
      }
      await page.close()
    }
    for (const slide of slides) {
      const invalid = slide.cues.find(cue => cue.click > slide.clicks)
      if (invalid)
        throw new Error(`Slide ${slide.no} has narration at click ${invalid.click}, but only ${slide.clicks} click(s). Add a v-click step or fix the note marker.`)
    }

    const timeline = planTimeline(slides, holdFrames)
    const files = timeline.clips.map((clip, index) => {
      const previous = index > 0 ? slides[index - 1] : null
      const key = hash(slides[index].key, previous ? [previous.key, previous.clicks] : 'first', clip.states.map(state => [state.click, state.frames]))
      return cache ? cache.clip(key) : join(dir, `clip-${String(index).padStart(4, '0')}.mp4`)
    })
    const todo = []
    for (const [index, file] of files.entries()) {
      if (!cache || rebuild || !await exists(file))
        todo.push(index)
    }
    console.log(`Clips: ${timeline.clips.length - todo.length} reused, ${todo.length} to record (${(todo.reduce((sum, index) => sum + timeline.clips[index].frames, 0) / fps).toFixed(1)} s of video)`)

    // 4. Record the remaining slides on `workers` pages at once. Each page
    // streams its screen; the clip writer repeats the newest frame until
    // Chromium paints something new. A page first shows the previous slide at
    // its last click, so the clip starts with the same page transition as a
    // sequential take.
    if (todo.length) {
      if (cache)
        await mkdir(dirname(files[todo[0]]), { recursive: true })
      if (!browser)
        await openBrowser()
      const count = Math.max(1, Math.min(workers, todo.length))
      const pages = []
      for (let i = 0; i < count; i++) {
        const page = await openPage()
        pages.push({ page, ...await streamScreen(page, width, height) })
      }
      console.log(`Recording on ${count} page(s) at once`)
      let next = 0
      let done = 0
      await Promise.all(pages.map(async worker => {
        while (next < todo.length) {
          const index = todo[next++]
          const clip = timeline.clips[index]
          const previous = index > 0 ? timeline.clips[index - 1] : null
          const target = worker.page
          // Decode the slide first, then wait on the previous slide.
          await show(target, clip.no, clip.states[0].click, clip.states.at(-1).click)
          if (previous)
            await show(target, previous.no, previous.states[0].click, previous.states.at(-1).click)
          else
            await go(target, clip.no, clip.states[0].click)
          await worker.fresh()
          const changes = clip.states.map(({ click, start }, state) => ({
            frame: start - clip.start,
            run: () => go(target, clip.no, click, state === 0 && previous?.no !== clip.no),
          }))
          if (!previous)
            changes.shift()
          const partial = files[index].replace(/\.mp4$/, '.partial.mp4')
          const late = await recordClip({ file: partial, frames: clip.frames, changes, frame: worker.frame, fps, width, height })
          await rename(partial, files[index])
          const free = freemem() / 2 ** 30
          console.log(`Slide ${clip.no} (${++done}/${todo.length}) · ${clip.states.length} state(s) · ${(clip.frames / fps).toFixed(1)} s · free RAM ${free.toFixed(1)} GB${late > 2 ? ` · ${late} frame(s) repeated to keep real time` : ''}`)
        }
      }))
      for (const worker of pages)
        await worker.stop()
    }

    if (cache) {
      await cache.writeClicks(Object.fromEntries(slides.map(slide => [slide.key, slide.clicks])), !range)
      // A partial deck leaves the other slides' clips in place.
      if (!range)
        await cache.prune(files)
    }
    await writeFile(join(dir, 'rendered.json'), JSON.stringify({ frames: timeline.frames, speech: timeline.speech, clips: files }))
  }
  finally {
    try { await browser?.close() }
    finally { await server?.close() }
  }
}

function hash(...parts) {
  const digest = createHash('sha256')
  for (const part of parts)
    digest.update(typeof part === 'string' ? part : JSON.stringify(part)).update('\0')
  return digest.digest('hex').slice(0, 32)
}

async function exists(file) {
  try {
    await access(file)
    return true
  }
  catch {
    return false
  }
}

const fileHashes = new Map()
async function hashFile(file) {
  if (!fileHashes.has(file))
    fileHashes.set(file, readFile(file).then(data => hash(data.toString('base64')), () => 'missing'))
  return fileHashes.get(file)
}

async function hashTree(base, skip = new Set(['node_modules', '.git', 'out', 'dist', '.cache'])) {
  const entries = []
  async function walk(folder) {
    let items
    try { items = await readdir(folder, { withFileTypes: true }) }
    catch { return }
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, item.name)
      if (item.isDirectory()) {
        if (!skip.has(item.name))
          await walk(path)
      }
      else if (item.isFile()) {
        entries.push([relative(base, path), await hashFile(path)])
      }
    }
  }
  await walk(base)
  return hash(entries)
}

// Everything outside the slide text that changes how slides look.
async function hashDeck(options, size) {
  const deck = options.userRoot
  const parts = [CACHE_VERSION, size, options.data.headmatter]
  for (const name of ['style.css', 'slide-bottom.vue', 'global-top.vue', 'global-bottom.vue', 'uno.config.ts', 'vite.config.ts'])
    parts.push(name, await hashFile(join(deck, name)))
  for (const folder of ['setup', 'components', 'layouts', 'styles'])
    parts.push(folder, await hashTree(join(deck, folder)))
  for (const theme of options.themeRoots)
    parts.push(await hashTree(theme))
  return hash(...parts)
}

// Files a slide references with src/href or Markdown images. Paths that start
// with / come from the deck's public folder.
async function hashAssets(raw, deck) {
  const refs = new Set()
  for (const match of raw.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']|!\[[^\]]*\]\(\s*<?([^)\s>]+)/g))
    refs.add(match[1] ?? match[2])
  const parts = []
  for (const ref of [...refs].sort()) {
    if (/^[a-z]+:/i.test(ref) || ref.startsWith('#'))
      continue
    const clean = decodeURI(ref.replace(/[?#].*$/, ''))
    const file = clean.startsWith('/') ? join(deck, 'public', clean) : join(deck, clean)
    parts.push(ref, await hashFile(file))
  }
  return hash(parts)
}

function createClipCache(folder) {
  const clips = join(folder, 'clips')
  const clicksFile = join(folder, 'clicks.json')
  return {
    clip: key => join(clips, `${key}.mp4`).replaceAll('\\', '/'),
    async readClicks() {
      try { return JSON.parse(await readFile(clicksFile, 'utf8')) }
      catch { return {} }
    },
    async writeClicks(current, replace) {
      await mkdir(clips, { recursive: true })
      const merged = replace ? current : { ...await this.readClicks(), ...current }
      await writeFile(clicksFile, JSON.stringify(merged))
    },
    async prune(used) {
      const keep = new Set(used.map(file => basename(file)))
      for (const name of await readdir(clips).catch(() => [])) {
        if (!keep.has(name))
          await rm(join(clips, name), { force: true })
      }
    },
  }
}

async function streamScreen(page, width, height) {
  const cdp = await page.context().newCDPSession(page)
  let latest = null
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    latest = Buffer.from(data, 'base64')
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  const start = () => cdp.send('Page.startScreencast', { format: 'jpeg', quality: 95, maxWidth: width, maxHeight: height, everyNthFrame: 1 })
  await start()
  // Wait until the stream shows the current state. Restarting the screencast
  // makes Chromium send the current screen even when nothing moves.
  async function fresh() {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await cdp.send('Page.stopScreencast')
    latest = null
    await start()
    for (let i = 0; !latest; i++) {
      if (i > 400)
        throw new Error('Chromium sent no screencast frame.')
      await sleep(10)
    }
    await sleep(200)
  }
  return { frame: () => latest, fresh, stop: () => cdp.send('Page.stopScreencast').catch(() => {}) }
}

// Open a slide at its first click, let its v-click steps register, then go
// to `click`. A page that never showed the slide only knows its clicks after
// it mounts.
async function show(page, slide, first, click) {
  await go(page, slide, first, true)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  if (click !== first)
    await go(page, slide, click, true)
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
