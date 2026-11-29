import { createServer, resolveOptions } from '@slidev/cli'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { parseNotes } from '../../themes/biim/composables/notes.mjs'
import { captureInterval, go, openBrowser, openPage } from './browser.mjs'

const slidesAhead = 2
const root = fileURLToPath(new URL('../../', import.meta.url))

async function main() {
  const { entry, dir, lang: langOverride, voice: voiceOverride, fps, width, holdFrames, silent, renderWorkers = 1 } = JSON.parse(await readFile(process.argv[2], 'utf8'))
  const options = await resolveOptions({ entry, routerMode: 'history' }, 'dev')
  const { config, headmatter } = options.data
  const lang = langOverride || headmatter.lang || 'ja'
  const language = String(lang).toLowerCase().split('-')[0]
  if (!['ja', 'en'].includes(language))
    throw new Error('Set lang: ja or lang: en, or specify --lang.')
  const voice = voiceOverride || (language === 'en' ? 'en-alba' : 'aoi')
  const biimRoot = join(root, 'themes/biim')
  const biim = options.themeRoots.some(themeRoot => resolve(themeRoot) === biimRoot)
  const height = Math.max(2, Math.round(width / config.aspectRatio / 2) * 2)
  const roundTime = frame => Math.round(frame * 1000 / fps)
  // An external deck can resolve KaTeX fonts and other bundled assets from
  // this install rather than its own Vite workspace.
  const dependencyRoots = [join(root, 'node_modules'), options.cliRoot.replace(/[/\\]\.pnpm[/\\].*$/i, '')]

  const replies = createInterface({ input: process.stdin, terminal: false })
  const pendingSpeech = new Map()
  let speechID = 0
  let speechClosed = false
  replies.on('line', line => {
    const { id, frames, error } = JSON.parse(line)
    pendingSpeech.get(id)?.({ frames, error })
    pendingSpeech.delete(id)
  })
  replies.on('close', () => {
    speechClosed = true
    for (const resolve of pendingSpeech.values())
      resolve({ error: 'The video CLI closed the speech stream.' })
    pendingSpeech.clear()
  })

  function planSpeech(slide) {
    const cues = parseNotes(slide.note, { biim })
    const narration = new Map()
    for (const { click, text } of cues) {
      const state = Math.max(click, slide.start)
      narration.set(state, [narration.get(state), text].filter(Boolean).join('\n'))
    }
    const jobs = new Map()
    const clips = []
    if (!silent) {
      for (const [click, text] of [...narration].sort(([a], [b]) => a - b)) {
        if (!text)
          continue
        const id = speechID++
        const reply = speechClosed
          ? Promise.resolve({ error: 'The video CLI closed the speech stream.' })
          : new Promise(resolve => pendingSpeech.set(id, resolve))
        jobs.set(click, { reply, id })
        clips.push({ id, text })
      }
    }
    if (clips.length && !speechClosed)
      process.stdout.write('slidev-video:speech ' + JSON.stringify({ voice, clips }) + '\n')
    return { cues, jobs }
  }

  let server, browser
  try {
    const slides = options.data.slides.map(({ content, frontmatter, note }, index) => ({
      no: index + 1,
      note,
      start: frontmatter.clicksStart ?? 0,
      motion: frontmatter['video-motion'] === true || /\bv-motion(?:[:.\s=>]|$)/.test(content),
    }))
    if (!slides.length)
      throw new Error('The deck has no enabled slides.')

    // Prefetch a bounded window of narration while planning the timeline.
    const plans = new Map(slides.slice(0, slidesAhead + 1).map((slide, index) => [index, planSpeech(slide)]))
    server = await createServer(options, {
      server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: dependencyRoots } },
      cacheDir: join(dir, 'vite'),
    })
    await server.listen(0)
    const session = await openBrowser(server, width, height)
    browser = session.browser
    const { page } = session
    const workers = renderWorkers > 1
      ? createRenderQueue({ browser, server, width, height, dir, roundTime, biim, renderWorkers })
      : null

    const recording = createRecording(dir, 'frame')
    const speech = []
    let frame = 0
    for (const [index, slide] of slides.entries()) {
      const { cues, jobs } = plans.get(index)
      await go(page, slide.no, slide.start, roundTime(frame), index > 0)
      const clicks = await page.evaluate(() => window.__slidev__.nav.clicksTotal)
      const invalid = cues.find(cue => cue.click > clicks)
      if (invalid)
        throw new Error(`Slide ${slide.no} has narration at click ${invalid.click}, but only ${clicks} click(s). Add a v-click step or fix the note marker.`)

      console.log(`Slide ${index + 1}/${slides.length} · ${clicks - slide.start + 1} state(s)`)
      const intervals = []
      for (let click = slide.start; click <= clicks; click++) {
        if (click > slide.start && !workers)
          await go(page, slide.no, click, roundTime(frame), false)
        let count = holdFrames
        const job = jobs.get(click)
        if (job) {
          const { frames, error } = await job.reply
          if (error)
            throw new Error(`Slide ${slide.no}, click ${click}: ${error}`)
          count = frames
          speech.push({ id: job.id, frame })
        }
        const end = frame + count
        if (workers)
          intervals.push({ click, start: frame, end })
        else
          await captureInterval(session, frame, end, slide.motion, roundTime, recording.capture)
        frame = end
      }
      plans.delete(index)
      const next = index + slidesAhead + 1
      if (next < slides.length)
        plans.set(next, planSpeech(slides[next]))
      if (workers)
        await workers.add({ ...slide, intervals })
    }

    const captures = workers ? await workers.finish() : recording.captures
    await writeFile(join(dir, 'rendered.json'), JSON.stringify({ frames: frame, captures, speech }))
  }
  finally {
    replies.close()
    process.stdin.pause()
    try { await browser?.close() }
    finally { await server?.close() }
  }
}

function createRecording(dir, prefix) {
  const captures = []
  let previousImage
  return {
    captures,
    async capture(frame, data) {
      if (data !== previousImage) {
        const name = `${prefix}-${captures.length}.png`
        await writeFile(join(dir, name), Buffer.from(data, 'base64'))
        captures.push({ frame, name })
        previousImage = data
      }
    },
  }
}

function createRenderQueue({ browser, server, width, height, dir, roundTime, biim, renderWorkers }) {
  const active = new Set()
  const output = []
  const splitEnds = []
  let previous
  let failure

  async function render(slide, predecessor, earlierSplits) {
    const session = await openPage(browser, server, width, height, predecessor?.no ?? slide.no)
    const { page } = session
    try {
      if (biim && earlierSplits.length) {
        await page.evaluate(ends => {
          window.dispatchEvent(new CustomEvent('slidev-video-splits', { detail: ends }))
        }, earlierSplits)
      }
      // Re-create the outgoing slide on this page so Slidev can take its
      // own transition snapshot. No images are written during the replay.
      if (predecessor)
        await play(predecessor, false)
      const recording = createRecording(dir, `slide-${slide.no}`)
      await play(slide, !!predecessor, recording.capture)
      return recording.captures
    }
    finally {
      await page.close()
    }

    async function play(item, pageChanged, capture) {
      for (const [index, { click, start, end }] of item.intervals.entries()) {
        await go(page, item.no, click, roundTime(start), pageChanged && index === 0)
        await captureInterval(session, start, end, item.motion, roundTime, capture)
      }
    }
  }

  return {
    async add(slide) {
      if (active.size >= renderWorkers)
        await Promise.race(active)
      if (failure)
        throw failure
      const task = render(slide, previous, splitEnds.slice(0, -1)).then(captures => {
        output[slide.no - 1] = captures
      }, error => { failure ??= error }).finally(() => active.delete(task))
      active.add(task)
      previous = slide
      splitEnds.push(roundTime(slide.intervals.at(-1).end))
    },
    async finish() {
      await Promise.all(active)
      if (failure)
        throw failure
      const captures = output.flat()
      for (const [index, capture] of captures.entries()) {
        const name = `frame-${index}.png`
        await rename(join(dir, capture.name), join(dir, name))
        capture.name = name
      }
      return captures
    },
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
