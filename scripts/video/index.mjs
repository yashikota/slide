import { createServer, resolveOptions } from '@slidev/cli'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { parseNotes } from '../../themes/biim/composables/notes.mjs'
import { go, openBrowser, setTime } from './browser.mjs'

const slidesAhead = 2
const root = fileURLToPath(new URL('../../', import.meta.url))

async function main() {
  const { entry, dir, lang: langOverride, voice: voiceOverride, fps, width, holdFrames, silent } = JSON.parse(await readFile(process.argv[2], 'utf8'))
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

    // Keep one browser timeline and prefetch a bounded window of narration.
    const plans = new Map(slides.slice(0, slidesAhead + 1).map((slide, index) => [index, planSpeech(slide)]))
    server = await createServer(options, {
      server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: dependencyRoots } },
      cacheDir: join(dir, 'vite'),
    })
    await server.listen(0)
    const session = await openBrowser(server, width, height)
    browser = session.browser
    const { page, cdp } = session

    const captures = []
    const speech = []
    let previousImage
    let frame = 0
    for (const [index, slide] of slides.entries()) {
      const { cues, jobs } = plans.get(index)
      await go(page, slide.no, slide.start, roundTime(frame), index > 0)
      const clicks = await page.evaluate(() => window.__slidev__.nav.clicksTotal)
      const invalid = cues.find(cue => cue.click > clicks)
      if (invalid)
        throw new Error(`Slide ${slide.no} has narration at click ${invalid.click}, but only ${clicks} click(s). Add a v-click step or fix the note marker.`)

      console.log(`Slide ${index + 1}/${slides.length} · ${clicks - slide.start + 1} state(s)`)
      for (let click = slide.start; click <= clicks; click++) {
        if (click > slide.start)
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
        for (; frame < end; frame++) {
          const moving = await setTime(page, roundTime(frame))
          const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
          if (data !== previousImage) {
            const name = `frame-${captures.length}.png`
            await writeFile(join(dir, name), Buffer.from(data, 'base64'))
            captures.push({ frame, name })
            previousImage = data
          }
          if (!moving && !slide.motion) {
            const remaining = roundTime(end) - roundTime(frame)
            if (remaining > 0)
              await page.clock.fastForward(remaining)
            frame = end
            break
          }
          await page.clock.runFor(roundTime(frame + 1) - roundTime(frame))
        }
      }
      plans.delete(index)
      const next = index + slidesAhead + 1
      if (next < slides.length)
        plans.set(next, planSpeech(slides[next]))
    }

    await writeFile(join(dir, 'rendered.json'), JSON.stringify({ frames: frame, captures, speech }))
  }
  finally {
    replies.close()
    process.stdin.pause()
    try { await browser?.close() }
    finally { await server?.close() }
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
