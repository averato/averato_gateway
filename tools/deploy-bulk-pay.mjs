// Deploys BulkPay (P-3: bulk payments and payroll) on a chain that already has AverToken, and allows it to hold AVER
// (between a batch's funding and its payout). The registrar only: no admin act.
//   AVER_OUT=<dir with deployment.json> [AVER_BULK_MAX_ITEMS=100] node tools/deploy-bulk-pay.mjs
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const out = e.AVER_OUT ?? (() => { throw new Error('AVER_OUT is needed') })()
const DEPLOYMENT = path.join(out, 'deployment.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(path.join(out, 'system-keys.json')))
if (deployment.bulk_pay) throw new Error(`this chain already has a BulkPay: ${deployment.bulk_pay}`)
const src = (n) => contractSource(n)
const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const registrar = new MemoryAccount(keys.registrar)
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [registrar],
                        onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const { networkId } = await node.getStatus()
if (networkId !== deployment.network_id) throw new Error(`the node is on ${networkId}, the deployment is for ${deployment.network_id}`)
const maxItems = BigInt(e.AVER_BULK_MAX_ITEMS || 100)
const p = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('BulkPay'), onAccount: registrar })
await p.$deploy([deployment.aver_token, maxItems])
const account = encode(decode(p.$options.address), Encoding.AccountAddress)
const token = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverToken'), address: deployment.aver_token })
await token.allow(account, { onAccount: registrar })
if (!(await token.allowed(account)).decodedResult) throw new Error('AverToken did not allow BulkPay')
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, bulk_pay: p.$options.address,
                                              bulk_pay_deployed_at: new Date().toISOString() }, null, 1) + '\n', { mode: 0o644 })
console.log('BulkPay:', p.$options.address, `(up to ${maxItems} payees a batch)`)
console.log('Restart the gateway to use it.')
