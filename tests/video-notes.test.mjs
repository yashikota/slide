import assert from 'node:assert/strict'
import test from 'node:test'
import { parseNotes } from '../themes/biim/composables/notes.mjs'

test('Kota joins consecutive lines and uses explicit click cues', () => {
  assert.deepEqual(parseNotes('導入\r\n続き [click] 表を表示\n[click:3] 図\n[click+2]\n結果'), [
    { click: 0, text: '導入\n続き' },
    { click: 1, text: '表を表示' },
    { click: 3, text: '図' },
    { click: 5, text: '結果' },
  ])
})

test('Biim narration and the speech panel use the same click sequence', () => {
  assert.deepEqual(parseNotes('Intro\n\nNext\n[click:4] Example\n[click+2] Result', { biim: true }), [
    { click: 0, text: 'Intro' },
    { click: 1, text: 'Next' },
    { click: 4, text: 'Example' },
    { click: 6, text: 'Result' },
  ])
})

test('Slide settings comments do not become narration', () => {
  assert.deepEqual(parseNotes('{"layout":"title-and-body"}'), [])
})

test('a Biim click marker on its own line applies to the next line of speech', () => {
  assert.deepEqual(parseNotes('[click] Intro\n[click:3]\nNext', { biim: true }), [
    { click: 0, text: 'Intro' },
    { click: 3, text: 'Next' },
  ])
})
