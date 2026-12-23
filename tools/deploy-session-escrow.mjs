// Deploys SessionEscrow (metered compute sessions in AT, M-6; averato_payment_rings docs/METERED_SESSIONS.md) on a
// chain that already has the Agent Ring, and lets it hold AT. It has no admin, so only the registrar acts: the same
// on a key-admin test chain and on a multisig-admin chain (live).
//   AVER_NODE_URL=… AVER_COMPILER_URL=… AVER_OUT=<dir with deployment.json> [AVER_SESSION_MAX_MS=86400000]
//   [AVER_SESSION_MAX_GRACE_MS=7200000] node tools/deploy-session-escrow.mjs
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const out = e.AVER_OUT ?? (() => { throw new Error('AVER_OUT is needed') })()
const DEPLOYMENT = path.join(out, 'deployment.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(path.join(out, 'system-keys.json')))
const src = (n) => contractSource(n)
if (!deployment.agent_token) throw new Error('this chain has no Agent Ring yet: deploy it first (deploy-agent-ring.mjs)')
if (deployment.session_escrow) throw new Error(`this chain already has a SessionEscrow: ${deployment.session_escrow}`)

const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const registrar = new MemoryAccount(keys.registrar)
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [registrar],
                        onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const { networkId } = await node.getStatus()
if (networkId !== deployment.network_id) throw new Error(`the node is on ${networkId}, the deployment is for ${deployment.network_id}`)
const maxMs = BigInt(e.AVER_SESSION_MAX_MS || 24 * 3600000), maxGrace = BigInt(e.AVER_SESSION_MAX_GRACE_MS || 2 * 3600000)

const at = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), address: deployment.agent_token })
const se = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('SessionEscrow'), onAccount: registrar })
await se.$deploy([deployment.agent_token, networkId, maxMs, maxGrace])
const account = encode(decode(se.$options.address), Encoding.AccountAddress)
await at.allow_holder(account, true, { onAccount: registrar })
if (!(await at.may_hold(account)).decodedResult) throw new Error('AgentToken did not allow the SessionEscrow to hold AT')
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, session_escrow: se.$options.address,
                                              session_escrow_deployed_at: new Date().toISOString() }, null, 1) + '\n', { mode: 0o644 })
console.log('SessionEscrow:', se.$options.address, `(sessions up to ${Number(maxMs) / 3600000} h, grace up to ${Number(maxGrace) / 3600000} h)`)
console.log('Restart the gateway and the Ledger to use it.')
