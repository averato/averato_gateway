// Finality (spec §4.4): on a development node (no election contract) only
// the depth counts; on Averato Chain, when reachable on this host, the
// validators' finalized epoch is read from the election contract.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AeSdk, Node, CompilerHttp } from '@aeternity/aepp-sdk'
import { makeFinality } from '../src/finality.mjs'

const open = async (url) => {
  const node = new Node(url)
  const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], onCompiler: new CompilerHttp((process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080')) })
  return { node, f: await makeFinality(sdk, node) }
}

test('A development node has no election contract: depth only', async () => {
  const { f } = await open(process.env.AVER_NODE_URL || 'http://127.0.0.1:3013')
  assert.equal(f.hasElection(), false)
  assert.equal(await f.finalizedHeight(), null)
})

test('Averato Chain: the last finalized epoch ends behind the top, within two epochs', async (t) => {
  const url = process.env.AVER_CHAIN_URL || 'http://127.0.0.1:21013'
  const up = await fetch(`${url}/v3/status`).then((r) => r.json()).catch(() => null)
  if (up?.network_id !== 'aver') return t.skip('Averato Chain not reachable here')
  const { node, f } = await open(url)
  assert.equal(f.hasElection(), true)
  const fin = await f.finalizedHeight()
  const top = (await node.getStatus()).topBlockHeight
  assert.ok(fin !== null && fin < top && top - fin <= 200, `finalized ${fin}, top ${top}`)
})
