import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectSubject, formatProblem, guessKind, imageExtension, nameProblem, uploadName } from '../src/previewNames.ts'
import type { Named } from '../src/previewNames.ts'

const known: Named[] = [
  { type: 'enemy', name: 'Hilichurl', start: 'Hilichurl' },
  { type: 'enemy', name: 'Hilichurl Fighter', start: 'Hilichurl Fighter' },
  { type: 'enemy', name: 'Super-Heavy Landrover: Mechanized Fortress', start: 'Super-Heavy Landrover: Mechanized Fortress' },
  { type: 'character', name: 'Kaeya', start: 'Frostgnaw' },
  { type: 'character', name: 'Kaeya', start: 'Idle Kaeya' },
  { type: 'character', name: 'Nahida', start: 'All Schemes to Know' },
  { type: 'character', name: 'Xiao', start: 'Conqueror of Evil: Guardian Yaksha' },
]
const found = (file: string) => detectSubject(file, known)?.name ?? null

test('finds the character or enemy a file is named after', () => {
  assert.equal(found('Hilichurl Fighter Swing.mp4'), 'Hilichurl Fighter')
  assert.equal(found('hilichurl_jump.MP4'), 'Hilichurl')
  assert.equal(found('Hilichurls Swing.mp4'), null)
  assert.equal(found('Super-Heavy Landrover Mechanized Fortress Buzzsaw.mp4'), 'Super-Heavy Landrover: Mechanized Fortress')
  assert.equal(found('Frostgnaw Preview.mp4'), 'Kaeya')
  assert.equal(found('Conqueror of Evil Guardian Yaksha Preview.mp4'), 'Xiao')
  assert.equal(found('Idle Kaeya 1.mp4'), 'Kaeya')
})

test('keeps the uploaded name and only refuses what the wiki does', () => {
  assert.equal(uploadName('my_clip  v1.2.mp4'), 'my_clip  v1.2')
  assert.equal(nameProblem('my_clip  v1.2'), '')
  assert.notEqual(nameProblem('Slam #2'), '')
  assert.notEqual(nameProblem('_'), '')
})

test('recognizes still images and wrong extensions', () => {
  assert.deepEqual(['a.png', 'b v1.2.JPG', 'c.jpeg', 'd.mp4', 'e.webp', 'png'].map(imageExtension), ['png', 'JPG', 'jpeg', '', '', ''])
  assert.equal(found('Frostgnaw Preview.png'), 'Kaeya')
  assert.equal(formatProblem('a.PNG', 'png') + formatProblem('a.jpg', 'jpeg') + formatProblem('a.mp4', undefined), '')
  assert.match(formatProblem('a.png', 'jpeg'), /JPEG image/)
  assert.match(formatProblem('a.png', undefined), /video/)
  assert.match(formatProblem('a.mp4', 'png'), /PNG image/)
})

test('tells idles from previews', () => {
  assert.equal(guessKind('Idle Kaeya 1.mp4'), 'idle')
  assert.equal(guessKind('Hilichurl_Idle.mp4'), 'idle')
  assert.equal(guessKind('Idleness Preview.mp4'), 'preview')
})
