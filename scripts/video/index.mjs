import { createServer, resolveOptions } from '@slidev/cli'
import { mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseNotes } from '../../themes/biim/composables/notes.mjs'
import { go, openBrowser, setTime } from './browser.mjs'
import { encode, sampleRate, synthesize } from './media.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const usage = `Usage: pnpm video <deck.md> [options]
  --output, -o PATH       MP4 destination (default: <deck>.mp4)
  --theme kota|biim       Override the deck theme
  --lang ja|en            Narration language (default: deck lang, then ja)
  --voice ID              Aoikane voice (default: aoi or en-alba)
  --aoikane-url URL       Aoikane server (default: http://127.0.0.1:8080)
  --fps N                 24, 25, 30, 50 or 60 (default: 30)
  --width PX              Output width (even, default: 1920)
  --hold SECONDS          Minimum time per click state (default: 0.8)
  --tail SECONDS          Pause after each narration block (default: 0.25)
  --silent                Render without calling Aoikane
`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      theme: { type: 'string' },
      lang: { type: 'string' },
      voice: { type: 'string' },
      'aoikane-url': { type: 'string', default: 'http://127.0.0.1:8080' },
      fps: { type: 'string', default: '30' },
      width: { type: 'string', default: '1920' },
      hold: { type: 'string', default: '0.8' },
      tail: { type: 'string', default: '0.25' },
      silent: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(usage)
    return
  }
  if (positionals.length !== 1 || !/\.md$/i.test(positionals[0]))
    throw new Error(usage)

  const entry = resolve(positionals[0])
  const output = resolve(values.output ?? entry.replace(/\.md$/i, '.mp4'))
  if (extname(output).toLowerCase() !== '.mp4')
    throw new Error('Output must be an .mp4 file.')
  const fps = Number(values.fps)
  const width = Number(values.width)
  const hold = Number(values.hold)
  const tail = Number(values.tail)
  if (![24, 25, 30, 50, 60].includes(fps))
    throw new Error('--fps must be 24, 25, 30, 50 or 60.')
  if (!Number.isInteger(width) || width < 2 || width % 2)
    throw new Error('--width must be a positive even integer.')
  if (!Number.isFinite(hold) || hold <= 0 || !Number.isFinite(tail) || tail < 0)
    throw new Error('--hold must be positive and --tail must be non-negative.')

  const themes = { kota: root, biim: join(root, 'themes/biim') }
  if (values.theme && !Object.hasOwn(themes, values.theme))
    throw new Error('--theme must be kota or biim.')
  // Slidev resolves relative theme directories from the Markdown file.
  const theme = values.theme
    ? './' + relative(dirname(entry), themes[values.theme]).replaceAll('\\', '/')
    : undefined
  const options = await resolveOptions({ entry, theme, routerMode: 'history' }, 'dev')
  const { config, headmatter } = options.data
  const lang = values.lang ?? headmatter.lang ?? 'ja'
  const language = String(lang).toLowerCase().split('-')[0]
  if (!['ja', 'en'].includes(language))
    throw new Error('Set lang: ja or lang: en, or specify --lang.')
  const voice = values.voice ?? (language === 'en' ? 'en-alba' : 'aoi')
  const biim = options.themeRoots.some(themeRoot => resolve(themeRoot) === themes.biim)
  // A deck at the repository root otherwise picks up the root Kota files
  // as user overrides of the Biim theme.
  if (biim && resolve(options.userRoot) === resolve(root))
    options.roots.splice(options.roots.indexOf(options.userRoot), 1)
  const height = Math.max(2, Math.round(width / config.aspectRatio / 2) * 2)
  const samplesPerFrame = sampleRate / fps
  const roundTime = frame => Math.round(frame * 1000 / fps)
  // An external deck can resolve KaTeX fonts and other bundled assets from
  // this install rather than its own Vite workspace.
  const dependencyRoots = [join(root, 'node_modules'), options.cliRoot.replace(/[/\\]\.pnpm[/\\].*$/i, '')]

  await mkdir(dirname(output), { recursive: true })
  const dir = await mkdtemp(join(dirname(output), '.slidev-video-'))
  let server, browser
  try {
    server = await createServer(options, {
      server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: dependencyRoots } },
      cacheDir: join(dir, 'vite'),
    })
    await server.listen(0)
    const session = await openBrowser(server, width, height)
    browser = session.browser
    const { page, cdp } = session
    const slides = options.data.slides.map(({ content, frontmatter, note }, index) => ({
      no: index + 1,
      note,
      start: frontmatter.clicksStart ?? 0,
      motion: frontmatter['video-motion'] === true || /\bv-motion(?:[:.\s=>]|$)/.test(content),
    }))
    if (!slides.length)
      throw new Error('The deck has no enabled slides.')

    const captures = []
    let previousImage
    let frame = 0
    const audio = await open(join(dir, 'audio.pcm'), 'w')
    try {
      for (const [index, slide] of slides.entries()) {
        await go(page, slide.no, slide.start, roundTime(frame), index > 0)
        const clicks = await page.evaluate(() => window.__slidev__.nav.clicksTotal)
        const cues = parseNotes(slide.note, { biim })
        const invalid = cues.find(cue => cue.click > clicks)
        if (invalid)
          throw new Error(`Slide ${slide.no} has narration at click ${invalid.click}, but only ${clicks} click(s). Add a v-click step or fix the note marker.`)

        const narration = new Map()
        for (const { click, text } of cues) {
          const state = Math.max(click, slide.start)
          narration.set(state, [narration.get(state), text].filter(Boolean).join('\n'))
        }
        console.log(`Slide ${index + 1}/${slides.length} · ${clicks - slide.start + 1} state(s)`)
        // Aoikane stays warm in a separate process while the browser renders.
        let speechJob = getSpeech(slide.start)
        function getSpeech(click) {
          return (values.silent ? Promise.resolve(Buffer.alloc(0))
            : synthesize(narration.get(click), voice, values['aoikane-url']))
            .then(pcm => ({ pcm }), error => ({ error }))
        }
        for (let click = slide.start; click <= clicks; click++) {
          if (click > slide.start)
            await go(page, slide.no, click, roundTime(frame), false)
          const { pcm, error } = await speechJob
          if (error)
            throw new Error(`Slide ${slide.no}, click ${click}: ${error.message}`, { cause: error })
          if (click < clicks)
            speechJob = getSpeech(click + 1)
          const samples = pcm.length / 2
          const count = Math.max(1, Math.ceil(hold * fps),
            Math.ceil((samples + (samples ? Math.round(tail * sampleRate) : 0)) / samplesPerFrame))
          await audio.writeFile(pcm)
          await audio.writeFile(Buffer.alloc((count * samplesPerFrame - samples) * 2))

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
      }
    }
    finally {
      await audio.close()
    }
    await browser.close()
    browser = undefined
    await server.close()
    server = undefined

    const temporaryOutput = join(dir, 'encoded.mp4')
    console.log(`Encoding ${frame} frames from ${captures.length} captures`)
    await encode(dir, captures, frame, fps, temporaryOutput)
    await rename(temporaryOutput, output)
    console.log(output)
  }
  finally {
    try { await browser?.close() }
    finally {
      try { await server?.close() }
      finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) }
    }
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
