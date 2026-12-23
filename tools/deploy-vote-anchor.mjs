// Deploys VoteAnchor (the public trace of ring votes: one Merkle root per ring, proposal and version; nothing about a
// ballot) on an existing chain. No admin: the registrar deploys it and is its only writer, the same on a test chain
// and on live.
//   AVER_NODE_URL=… AVER_COMPILER_URL=… AVER_OUT=<dir with deployment.json> node tools/deploy-vote-anchor.mjs
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const out = e.AVER_OUT ?? (() => { throw new Error('AVER_OUT is needed') })()
const DEPLOYMENT = path.join(out, 'deployment.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(path.join(out, 'system-keys.json')))
if (deployment.vote_anchor) throw new Error(`this chain already has a VoteAnchor: ${deployment.vote_anchor}`)
const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const registrar = new MemoryAccount(keys.registrar)
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [registrar],
                        onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const { networkId } = await node.getStatus()
if (networkId !== deployment.network_id) throw new Error(`the node is on ${networkId}, the deployment is for ${deployment.network_id}`)
const va = await Contract.initialize({ ...sdk.getContext(), sourceCode: contractSource('VoteAnchor.aes'), onAccount: registrar })
await va.$deploy([registrar.address])
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, vote_anchor: va.$options.address,
                                              vote_anchor_deployed_at: new Date().toISOString() }, null, 1) + '\n', { mode: 0o644 })
console.log('VoteAnchor:', va.$options.address, '(writer: the registrar)')
console.log('Restart the gateway to use it.')
