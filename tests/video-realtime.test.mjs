import assert from 'node:assert/strict'
import test from 'node:test'
import { parseRange, planTimeline } from '../scripts/video/realtime.mjs'

test('--range selects sorted, unique slide numbers', () => {
  assert.deepEqual(parseRange('', 3), [1, 2, 3])
  assert.deepEqual(parseRange('5,2-3,3', 6), [2, 3, 5])
  assert.throws(() => parseRange('0-2', 6))
  assert.throws(() => parseRange('4-9', 6))
  assert.throws(() => parseRange('a', 6))
})

test('real-time timeline places each narration after its clicks', () => {
  const slides = [
    { no: 1, start: 0, clicks: 0, speech: new Map([[0, { id: 0, frames: 30 }]]) },
    { no: 2, start: 0, clicks: 2, speech: new Map([[0, { id: 1, frames: 45 }], [2, { id: 2, frames: 60 }]]) },
  ]
  const timeline = planTimeline(slides, 24)
  assert.equal(timeline.frames, 30 + 45 + 24 + 60)
  assert.deepEqual(timeline.speech, [{ id: 0, frame: 0 }, { id: 1, frame: 30 }, { id: 2, frame: 99 }])
  assert.deepEqual(timeline.clips.map(clip => [clip.no, clip.start, clip.frames]), [[1, 0, 30], [2, 30, 129]])
  assert.deepEqual(timeline.clips[1].states.map(state => [state.click, state.start, state.frames]), [[0, 30, 45], [1, 75, 24], [2, 99, 60]])
})
