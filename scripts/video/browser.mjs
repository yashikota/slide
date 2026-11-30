import { chromium } from 'playwright-chromium'

export async function openBrowser(server, width, height) {
  const browser = await chromium.launch({
    executablePath: process.env.SLIDEV_CHROMIUM,
    args: ['--disable-features=PaintHolding'],
  })
  try {
    return { browser, ...await openPage(browser, server, width, height, 1) }
  }
  catch (error) {
    await browser.close()
    throw error
  }
}

export async function openPage(browser, server, width, height, slide) {
  // Playwright's mocked clock is shared by every page in a context.
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
  try {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Animation.enable')
    await cdp.send('Animation.setPlaybackRate', { playbackRate: 0 })
    // Install before application scripts bind to rAF. Slidev needs its
    // startup timers to run until the first slide is mounted.
    await page.clock.install()
    await page.addInitScript(installCapture)
    const url = server.resolvedUrls.local[0]
    await page.goto(new URL(`${slide}?embedded=true`, url).href, { waitUntil: 'load', timeout: 120_000 })
    await page.waitForFunction(() => !!window.__slidev__?.nav, undefined, { polling: 50, timeout: 30_000 })
    await prepare(page, slide)
    const now = await page.evaluate(() => Date.now())
    await page.clock.pauseAt(new Date(now + 75))
    return { page, cdp }
  }
  catch (error) {
    await page.close()
    throw error
  }
}

async function prepare(page, slide) {
  await page.locator(`[data-slidev-no="${slide}"] .slidev-layout`).first().waitFor({ state: 'attached' })
  await page.evaluate(async (slide) => {
    const root = document.querySelector(`[data-slidev-no="${slide}"]`)
    // Resolve the fonts and image sizes before measuring the first frame.
    await document.fonts.ready
    await Promise.all([...root.querySelectorAll('img')].map(img => {
      img.loading = 'eager'
      return img.decode().catch(() => {})
    }))
  }, slide)
}

export async function go(page, slide, click, milliseconds, pageChanged) {
  await setTime(page, milliseconds)
  await page.evaluate(({ slide, click }) => {
    window.slidevVideo.pending = window.__slidev__.nav.go(slide, click, true)
      .then(() => { window.slidevVideo.pending = null })
      .catch(error => { window.slidevVideo.error = String(error); window.slidevVideo.pending = null })
  }, { slide, click })
  // View transitions schedule the route change from a timer. Ordinary
  // transitions complete the route change without advancing the JS clock.
  for (let i = 0; i < 12 && await page.evaluate(() => !!window.slidevVideo.pending); i++)
    await page.clock.runFor(17)
  const state = await page.evaluate(() => ({
    slide: window.__slidev__.nav.currentSlideNo,
    click: window.__slidev__.nav.clicks,
    error: window.slidevVideo.error,
  }))
  if (state.error || state.slide !== slide || state.click !== click)
    throw new Error(`Cannot navigate to slide ${slide}, click ${click}: ${state.error ?? JSON.stringify(state)}`)
  if (pageChanged)
    await prepare(page, slide)
  // Vue's transition classes and responsive layout settle over two rAFs.
  await page.clock.runFor(34)
  await setTime(page, milliseconds)
}

export async function setTime(page, milliseconds, keepTimerMoving = true) {
  return page.evaluate(({ milliseconds, keepTimerMoving }) => {
    window.dispatchEvent(new CustomEvent('slidev-video-time', { detail: milliseconds }))
    return window.slidevVideo.sample(milliseconds, keepTimerMoving)
  }, { milliseconds, keepTimerMoving })
}

export async function captureInterval({ page, cdp }, start, end, motion, roundTime, capture) {
  for (let frame = start; frame < end; frame++) {
    const { moving, changed } = await setTime(page, roundTime(frame), !!capture)
    // A frame in which nothing advanced (for example a GIF still showing the
    // same image) would produce the previous screenshot, which the recorder
    // drops anyway. Skip the screenshot itself; it dominates export time.
    // optimizeForSpeed only lowers PNG compression; pixels are unchanged.
    if (capture && (frame === start || changed || motion)) {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, optimizeForSpeed: true })
      await capture(frame, data)
    }
    if (!moving && !motion) {
      const remaining = roundTime(end) - roundTime(frame)
      if (remaining > 0)
        await page.clock.fastForward(remaining)
      break
    }
    await page.clock.runFor(roundTime(frame + 1) - roundTime(frame))
  }
}

function installCapture() {
  const animations = new WeakMap()
  const images = new Map()
  const videos = new WeakMap()
  const svgStarts = new WeakMap()

  async function openGif(img, source, start) {
    const response = await fetch(source)
    if (!response.ok)
      throw new Error(`Unable to load animated image ${source}`)
    const decoder = new ImageDecoder({ data: await response.arrayBuffer(), type: 'image/gif' })
    try {
      await decoder.tracks.ready
      const { frameCount, repetitionCount } = decoder.tracks.selectedTrack
      const frames = []
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')
      let duration = 0
      for (let index = 0; index < frameCount; index++) {
        const { image } = await decoder.decode({ frameIndex: index })
        canvas.width = image.displayWidth
        canvas.height = image.displayHeight
        duration += (image.duration || 100_000) / 1000
        image.close()
        frames.push({ until: duration, index })
      }
      const state = { start, duration, repetitionCount, frames, canvas, ctx, decoder, current: img.src }
      images.set(img, state)
      return state
    }
    catch (error) {
      decoder.close()
      throw error
    }
  }

  window.slidevVideo = {
    pending: null,
    error: null,
    async sample(time, keepTimerMoving) {
      let moving = false
      // Whether this sample changed anything a screenshot would show.
      let changed = false
      for (const item of document.getAnimations()) {
        let state = animations.get(item)
        if (!state && (item.playState === 'running' || item.pending)) {
          state = { start: time, initial: 0, rate: item.playbackRate }
          animations.set(item, state)
          item.pause()
        }
        if (!state || item.playState === 'idle' || item.playState === 'finished')
          continue
        const end = item.effect?.getComputedTiming().endTime ?? Infinity
        const current = state.initial + (time - state.start) * state.rate
        if (current >= end) {
          item.finish()
          changed = true
        }
        else {
          item.currentTime = current
          moving = true
          changed = true
        }
      }

      const slide = document.querySelector(`[data-slidev-no="${window.__slidev__.nav.currentSlideNo}"]`)
      const visible = element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        && getComputedStyle(element).opacity !== '0'
      const svgAnimations = slide?.querySelectorAll('svg:has(animate, animateMotion, animateTransform, set)') ?? []
      for (const svg of [...svgAnimations].filter(visible)) {
        if (!svgStarts.has(svg)) {
          svg.pauseAnimations()
          svgStarts.set(svg, time)
        }
        svg.setCurrentTime((time - svgStarts.get(svg)) / 1000)
        moving = true
        changed = true
      }

      for (const [img, state] of images) {
        if (!slide?.contains(img) || state.current !== img.src) {
          state.decoder.close()
          images.delete(img)
        }
      }
      await Promise.all([...(slide?.querySelectorAll('img') ?? [])].filter(visible).map(async img => {
        let state = images.get(img)
        const source = img.currentSrc || img.src
        if (!(state && state.current === img.src)) {
          if (!/^data:image\/gif[;,]|\.gif(?:[?#]|$)/i.test(source))
            return
          state = await openGif(img, source, time)
        }
        if (state.frames.length < 2)
          return
        const elapsed = time - state.start
        const repeats = state.repetitionCount + 1
        const active = elapsed < state.duration * repeats
        const frame = active
          ? state.frames.find(frame => frame.until > elapsed % state.duration)
          : state.frames.at(-1)
        if (frame.index !== state.index) {
          const { image } = await state.decoder.decode({ frameIndex: frame.index })
          state.ctx.clearRect(0, 0, state.canvas.width, state.canvas.height)
          state.ctx.drawImage(image, 0, 0)
          image.close()
          img.removeAttribute('srcset')
          img.src = state.current = state.canvas.toDataURL()
          state.index = frame.index
          changed = true
          await img.decode()
        }
        moving ||= active
      }))
      await Promise.all([...(slide?.querySelectorAll('video') ?? [])].filter(visible).map(async video => {
        let state = videos.get(video)
        if (!state && (video.autoplay || !video.paused)) {
          video.pause()
          state = { time, from: video.currentTime }
          videos.set(video, state)
        }
        if (!state)
          return
        if (video.readyState < 1) {
          await new Promise((resolve, reject) => {
            video.addEventListener('loadedmetadata', resolve, { once: true })
            video.addEventListener('error', () => reject(video.error), { once: true })
            video.load()
          })
          video.pause()
        }
        if (!Number.isFinite(video.duration) || !video.duration)
          throw new Error(`Video needs a finite duration: ${video.currentSrc}`)
        const elapsed = state.from + (time - state.time) / 1000 * video.playbackRate
        const offset = video.loop ? elapsed % video.duration : Math.min(elapsed, video.duration)
        if (Math.abs(video.currentTime - offset) > 0.001) {
          await new Promise((resolve, reject) => {
            const cleanup = () => {
              video.removeEventListener('seeked', seeked)
              video.removeEventListener('error', failed)
            }
            const seeked = () => { cleanup(); resolve() }
            const failed = () => { cleanup(); reject(video.error) }
            video.addEventListener('seeked', seeked)
            video.addEventListener('error', failed)
            video.currentTime = offset
          })
          changed = true
        }
        moving ||= video.loop || elapsed < video.duration
      }))
      const timer = keepTimerMoving && !!document.querySelector('.biim-timer')
      return { moving: moving || timer, changed: changed || timer }
    },
  }
}
