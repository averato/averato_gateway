// A ring's ballot record, sealed (averato_payment_messenger docs/VOTING.md, frontend/src/lib/votefmt.js; the same
// bytes on both sides). A ballot's text: "Averato ballot|<ring>|<proposal>|<version>|<member>|<choice>|<nonce>|<network>".
// Leaf = BLAKE2b-256(0x00 || text); node = BLAKE2b-256(0x01 || left || right); leaves sorted by their hash; an odd node
// is carried up unchanged (never paired with itself). Only the root goes on the chain (VoteAnchor).
import { hash } from '@aeternity/aepp-sdk'

const hex = (b) => Buffer.from(b).toString('hex')
export const leaf = (text) => hex(hash(Buffer.concat([Buffer.from([0x00]), Buffer.from(text, 'utf8')])))
const pair = (a, b) => hex(hash(Buffer.concat([Buffer.from([0x01]), Buffer.from(a, 'hex'), Buffer.from(b, 'hex')])))

export function root(texts) {
  let level = texts.map(leaf).sort()
  if (level.length === 0) return null
  while (level.length > 1) {
    const next = []
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? pair(level[i], level[i + 1]) : level[i])
    level = next
  }
  return level[0]
}

export const ballotText = ({ ring, proposal, version, member, choice, nonce, network }) =>
  `Averato ballot|${ring}|${proposal}|${version}|${member}|${choice}|${nonce}|${network}`
