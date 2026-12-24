// Deploys or replaces MarketEscrow alone, leaving every other contract and all
// money in place: AverToken, EnergyMint and AveriToken are untouched, so accounts,
// balances and history survive. Use it when the escrow's code changes (first
// needed by MARKET_FORMATS_v0.3, where a relay is paid in introductions and a
// deal's fee is 0: the old code waited for a bond of 0 and never held such a
// deal).
//
// Deals held by the OLD escrow stay there: its code and its money are
// untouched, and its parties can still release, refund or settle them. Only
// new deals go to the new one, so finish or settle the open ones first if you
// can.
//
// Also needed on 24 Dec 2026, when the escrow began to refuse a relay paid in money (RELAY_PAID_IN_MONEY).
//
//   AVER_NODE_URL=… AVER_COMPILER_URL=… AVER_OUT=<dir with deployment.json> \
//   [AVER_MARKET_RING=AVER|AVERa] [AVER_MARKET_DISPUTE_MS=…] [AVER_MARKET_MAX_LOCK_MS=…] node tools/redeploy-market-escrow.mjs
//
// AVER_MARKET_RING=AVERa replaces the Agent Ring's escrow (market_escrow_at, holding AVERa) instead.
//
// The dispute time comes from deployment.json when it is already there (an
// escrow being replaced keeps its own), otherwise from the environment; the
// time lock's limit always from the environment (it is not kept there). Both
// default as in deploy.mjs. A chain that never had a MarketEscrow simply gets
// its first one, and market_dispute_ms is written down with it.
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const out = e.AVER_OUT ?? (() => { throw new Error('AVER_OUT: the directory with deployment.json and system-keys.json') })()
const DEPLOYMENT = path.join(out, 'deployment.json'), KEYS = path.join(out, 'system-keys.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(KEYS))
const src = (n) => contractSource(n)

const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const registrar = new MemoryAccount(keys.registrar)
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [registrar],
                        onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })

const ring = e.AVER_MARKET_RING || 'AVER'
if (!['AVER', 'AVERa'].includes(ring)) throw new Error('AVER_MARKET_RING: AVER or AVERa')
const at = ring === 'AVERa'
const tokenAddress = at ? deployment.agent_token : deployment.aver_token
if (!tokenAddress) throw new Error(`no ${at ? 'agent_token' : 'aver_token'} in deployment.json`)
const KEY = at ? 'market_escrow_at' : 'market_escrow'
const disputeMs = BigInt(deployment.market_dispute_ms ?? e.AVER_MARKET_DISPUTE_MS ?? 60 * 24 * 3600 * 1000)
const maxLockMs = BigInt(e.AVER_MARKET_MAX_LOCK_MS || 60 * 24 * 3600 * 1000)

const market = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MarketEscrow'), onAccount: registrar })
await market.$deploy([tokenAddress, disputeMs, maxLockMs])
const account = encode(decode(market.$options.address), Encoding.AccountAddress)

// The escrow holds the ring's token, so the token must allow its account (as deploy.mjs does).
if (at) {
  const token = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), address: tokenAddress, onAccount: registrar })
  await token.allow_holder(account, true, { onAccount: registrar })
} else {
  const token = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverToken'), address: tokenAddress, onAccount: registrar })
  await token.allow(account, { onAccount: registrar })
  if (!(await token.allowed(account)).decodedResult) throw new Error('the token did not allow the new escrow')
}

const previous = deployment[KEY] ?? null
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, [KEY]: market.$options.address,
                                              market_dispute_ms: Number(disputeMs),
                                              ...(previous ? { [`${KEY}_previous`]: previous } : {}),
                                              [`${KEY}_changed_at`]: new Date().toISOString() }, null, 1) + '\n', { mode: 0o644 })
console.log(`MarketEscrow (${ring}):`, previous ? `${previous} -> ${market.$options.address}` : `first one on this chain: ${market.$options.address}`)
console.log('Dispute time:', Number(disputeMs), 'ms; the time lock\'s limit:', Number(maxLockMs), 'ms')
console.log(`Its account (allowed to hold ${ring}):`, account)
console.log('Everything else, and all balances, are unchanged. Restart the Ledger and the gateway to use it.')
