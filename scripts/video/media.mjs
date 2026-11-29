import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const sampleRate = 48_000

export function ffmpeg(args, { input, capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], {
      stdio: [input ? 'pipe' : 'ignore', capture ? 'pipe' : 'ignore', 'inherit'],
    })
    const chunks = []
    child.stdout?.on('data', chunk => chunks.push(chunk))
    child.stdin?.on('error', reject)
    if (input)
      child.stdin.end(input)
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0)
        resolve(Buffer.concat(chunks))
      else
        reject(new Error(`FFmpeg exited with status ${code}`))
    })
  })
}

export async function synthesize(text, voice, endpoint) {
  if (!text)
    return Buffer.alloc(0)

  const headers = { 'Content-Type': 'application/json' }
  if (process.env.AOIKANE_TOKEN)
    headers.Authorization = `Bearer ${process.env.AOIKANE_TOKEN}`
  const response = await fetch(new URL('/v1/synthesize', endpoint), {
    method: 'POST',
    headers,
    body: JSON.stringify({ text, voice, format: 'wav' }),
    signal: AbortSignal.timeout(180_000),
  }).catch(error => {
    throw new Error(`Cannot reach Aoikane at ${endpoint}. Start it with aoikane serve --listen 127.0.0.1:8080.`, { cause: error })
  })
  if (!response.ok)
    throw new Error(`Aoikane (${voice}) returned HTTP ${response.status}: ${await response.text()}`)

  return ffmpeg(['-f', 'wav', '-i', 'pipe:0', '-ar', String(sampleRate), '-ac', '1', '-f', 's16le', 'pipe:1'], {
    input: Buffer.from(await response.arrayBuffer()),
    capture: true,
  })
}

export async function encode(dir, captures, frames, fps, output) {
  // The concat demuxer decodes one image per capture. FFmpeg duplicates holds
  // at the output FPS, without saving or decoding one PNG per held frame.
  const durationAt = frame => Math.round(frame * 1_000_000 / fps)
  const files = ['ffconcat version 1.0']
  for (let i = 0; i < captures.length; i++) {
    const { name, frame } = captures[i]
    const next = captures[i + 1]?.frame ?? frames
    files.push(`file '${name}'`, `option framerate ${fps}`,
      `duration ${((durationAt(next) - durationAt(frame)) / 1_000_000).toFixed(6)}`)
  }
  files.push(`file '${captures.at(-1).name}'`, `option framerate ${fps}`)
  const list = join(dir, 'frames.ffconcat')
  await writeFile(list, files.join('\n') + '\n')

  await ffmpeg([
    '-y', '-f', 'concat', '-safe', '0', '-i', list,
    '-f', 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', join(dir, 'audio.pcm'),
    '-map', '0:v', '-map', '1:a', '-vf', `fps=${fps},trim=end_frame=${frames}`,
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', output,
  ])
}
