// Deploys OfflinePurse (offline payments; averato_payment_rings docs/OFFLINE_PAYMENTS.md) on an existing chain and lets
// it hold AVER. No admin: the registrar deploys it and allows it; the same on a test chain and on live.
//   AVER_NODE_URL=… AVER_COMPILER_URL=… AVER_OUT=<dir with deployment.json> [AVER_PURSE_NOTICE_MS=259200000]
//   node tools/deploy-offline-purse.mjs
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const out = e.AVER_OUT ?? (() => { throw new Error('AVER_OUT is needed') })()
const DEPLOYMENT = path.join(out, 'deployment.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(path.join(out, 'system-keys.json')))
if (deployment.offline_purse) throw new Error(`this chain already has an OfflinePurse: ${deployment.offline_purse}`)
const src = (n) => contractSource(n)
const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const registrar = new MemoryAccount(keys.registrar)
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [registrar],
                        onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const { networkId } = await node.getStatus()
if (networkId !== deployment.network_id) throw new Error(`the node is on ${networkId}, the deployment is for ${deployment.network_id}`)
const notice = BigInt(e.AVER_PURSE_NOTICE_MS || 3 * 24 * 3600000)
const p = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('OfflinePurse'), onAccount: registrar })
await p.$deploy([deployment.aver_token, networkId, notice])
const account = encode(decode(p.$options.address), Encoding.AccountAddress)
const token = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverToken'), address: deployment.aver_token })
await token.allow(account, { onAccount: registrar })
if (!(await token.allowed(account)).decodedResult) throw new Error('AverToken did not allow the OfflinePurse')
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, offline_purse: p.$options.address,
                                              offline_purse_deployed_at: new Date().toISOString() }, null, 1) + '\n', { mode: 0o644 })
console.log('OfflinePurse:', p.$options.address, `(release notice ${Number(notice) / 3600000} h)`)
console.log('Restart the gateway to use it.')
