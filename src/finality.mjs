// Finality on Averato Chain (docs/AVERATO_LEDGER_SPEC.md §4.4): a block is
// final once its epoch is finalized by the validators' votes, recorded in
// the Hyperchain's election contract (finalize_epoch at the epoch's last
// block); otherwise once it is `depth' blocks deep. On a chain without an
// election contract (a development node) only the depth counts.
import fs from 'node:fs'
import { Contract } from '@aeternity/aepp-sdk'
import { fastReads } from './reads.mjs'
import { contractSource } from './contracts.mjs'

const CACHE_MS = 3000

export async function makeFinality(sdk, node) {
  let election = null
  try {
    const r = await fetch(`${node.$host.replace(/\/$/, '')}/v3/hyperchain/contracts`)
    if (r.ok) {
      const { election: address } = await r.json()
      const sourceCode = contractSource('vendor/HCElection.aes')
      election = fastReads(await Contract.initialize({ ...sdk.getContext(), sourceCode, address, omitUnknown: true }))
    }
  } catch { election = null }

  let cached = { at: 0, height: null }
  // The last height of the last epoch finalized with votes, or null.
  async function finalizedHeight() {
    if (!election) return null
    if (Date.now() - cached.at < CACHE_MS) return cached.height
    let height = null
    try {
      const f = (await election.finalize_info()).decodedResult
      if (f && f.fork != null && f.votes != null && f.votes.length > 0) {
        const e = (await election.epoch_info_epoch(f.epoch)).decodedResult
        height = Number(e.start) + Number(e.length) - 1
      }
    } catch { height = cached.height }       // keep the last known on a transient failure
    cached = { at: Date.now(), height }
    return height
  }
  return { finalizedHeight, hasElection: () => election !== null }
}
