// The sealed ballot record: the same bytes as the messenger's votefmt (its vectors, ee2a083).
import test from 'node:test'
import assert from 'node:assert/strict'
import { leaf, root, ballotText } from '../src/votes.mjs'

const NONCE = '9f1c3e5a7b2d4f6089ace13579bdf02468ace13579bdf02468ace13579bdf024'
const b = (member, choice) => ballotText({ ring: 'ring-varna-1', proposal: 'prop-2026-12-14-0001', version: '3', member, choice, nonce: NONCE, network: 'ae_dev' })
const MINE = b('ak_2a1j2Mk9YSmC1gioUq4PWRm3bsv887MbuRVwyv4KaUGoR1eiKi', 'approve')
const RING = [MINE, b('ak_two', 'reject'), b('ak_three', 'abstain'), b('ak_four', 'approve'), b('ak_five', 'reject')]

test('the messenger\'s vectors: leaf and root of five', () => {
  assert.equal(leaf(MINE), 'bd5ab03de8474a47575b00a58c39bfc34b27c59196df29d871db349c74f74313')
  assert.equal(root(RING), '14b2c2863f4f7a5f45746bdeefde3fb78b7652e4d726bf93a1b9574ac740f83f')
})
test('order does not matter; a duplicated ballot changes the root; empty has no root', () => {
  assert.equal(root([RING[3], RING[0], RING[4], RING[2], RING[1]]), root(RING))
  assert.notEqual(root([RING[0], RING[1], RING[1]]), root([RING[0], RING[1]]))
  assert.equal(root([]), null)
})
