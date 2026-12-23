// Replaces AgentToken (AVERa) by one that also takes payments by the agent's signed authorization (x402 for AVERa,
// FVLLMP 17 Dec 2026), carrying over its agents, holders, balances and spending, so AVERa's supply still equals what
// was bridged in minus what was brought back. A key admin (a test chain) only: on live the Agent Ring is not yet
// deployed, and will be deployed with this AgentToken directly (tools/deploy-agent-ring.mjs).
//
// The contract keeps no list of who holds AVERa, so the accounts come from a file (the Ledger's participants):
//   AVER_ACCOUNTS=<file.json>  ["ak_…", …]   every account that is or may be an agent or holder
// MarketEscrow (AVERa) and SessionEscrow are bound to the old token; they are deployed again for the new one and must
// hold no AVERa (no open deal or session).
//
//   AVER_NODE_URL=… AVER_COMPILER_URL=… AVER_OUT=<dir with deployment.json> AVER_ACCOUNTS=… AVER_X402_NETWORK=averato:test-city \
//   node tools/replace-agent-token.mjs
// Stop the meters and the faucet before, and restart the gateway and the Ledger after.
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const need = (k) => e[k] ?? (() => { throw new Error(`${k} is needed`) })()
const out = need('AVER_OUT'), network = need('AVER_X402_NETWORK')
const DEPLOYMENT = path.join(out, 'deployment.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(path.join(out, 'system-keys.json')))
const accounts = [...new Set(JSON.parse(fs.readFileSync(need('AVER_ACCOUNTS'))))]
if (deployment.admin?.mode === 'multisig') throw new Error('a key admin only (a test chain)')
const src = (n) => contractSource(n)
const admin = new MemoryAccount(keys.admin), registrar = new MemoryAccount(keys.registrar)
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013') }],
                        accounts: [admin, registrar], onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const as = (a) => ({ onAccount: a })
const read = async (p) => (await p).decodedResult
const acct = (c) => encode(decode(c), Encoding.AccountAddress)
const at = (address) => Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), address })
const energy = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('EnergyMint'), address: deployment.energy_mint })

const old = await at(deployment.agent_token)
const escrows = [deployment.market_escrow_at, deployment.session_escrow].filter(Boolean)
for (const c of escrows) if (await read(old.balance(acct(c))) !== 0n) throw new Error(`${c} still holds AVERa: close its deals or sessions first`)

// 1. Freeze the old token (paying stops; bringing back is still possible, so nothing is stuck), then read it.
await old.pause(as(admin))
const supply = await read(old.total_supply())
const agents = [], holders = [], balances = []
for (const a of accounts) {
  const g = await read(old.agent(a))
  if (g) agents.push({ a, g, s: await read(old.spent_of(a)) })
  else if (await read(old.may_hold(a))) holders.push(a)
  const b = await read(old.balance(a))
  if (b > 0n) balances.push({ a, b })
}
const counted = balances.reduce((t, x) => t + x.b, 0n)
if (counted !== supply) throw new Error(`the accounts listed hold ${counted} of ${supply} µAVERa: list every holder`)

// 2. The new token, minted only by EnergyMint's bridge, with everything carried over, then sealed.
const t = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), onAccount: registrar })
await t.$deploy([admin.address, acct(deployment.energy_mint), registrar.address, network])
for (const { a, g, s } of agents) {
  await t.import_agent(a, g.principal, g.per_tx, g.per_day, g.per_period, g.own_key, g.last_active, as(admin))
  if (s) await t.import_spent(a, s.day, s.day_amount, s.period, s.period_amount, as(admin))
}
for (const a of holders) await t.import_holder(a, as(admin))
for (const { a, b } of balances) await t.import_balance(a, b, as(admin))
await t.seal(as(admin))
await energy.set_agent_token(t.$options.address, as(admin))

// 3. The escrows bound to the token, deployed again for the new one.
const market = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MarketEscrow'), onAccount: registrar })
await market.$deploy([t.$options.address, BigInt(deployment.market_dispute_ms ?? 60 * 24 * 3600 * 1000), BigInt(60 * 24 * 3600 * 1000)])
await t.allow_holder(acct(market.$options.address), true, as(registrar))
let session = null
if (deployment.session_escrow) {
  session = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('SessionEscrow'), onAccount: registrar })
  // as tools/deploy-session-escrow.mjs
  await session.$deploy([t.$options.address, deployment.network_id, BigInt(e.AVER_SESSION_MAX_MS || 24 * 3600000),
                         BigInt(e.AVER_SESSION_MAX_GRACE_MS || 2 * 3600000)])
  await t.allow_holder(acct(session.$options.address), true, as(registrar))
}

// 4. Check before writing anything down.
if (await read(t.total_supply()) !== supply) throw new Error('supply differs')
for (const { a, b } of balances) if (await read(t.balance(a)) !== b) throw new Error(`${a}: balance differs`)
const [bin, bout] = await read(energy.bridge_totals())
if (bin - bout !== supply) throw new Error(`AVERa supply ${supply} != bridged in ${bin} - out ${bout}`)

const now = new Date().toISOString()
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment,
  agent_token: t.$options.address, agent_token_previous: deployment.agent_token, agent_token_changed_at: now, x402_network: network,
  market_escrow_at: market.$options.address, market_escrow_at_previous: deployment.market_escrow_at,
  ...(session ? { session_escrow: session.$options.address, session_escrow_previous: deployment.session_escrow } : {}) }, null, 1) + '\n', { mode: 0o644 })
console.log('AgentToken:', deployment.agent_token, '->', t.$options.address, `(x402 network ${network}; the old one paused)`)
console.log('Agents', agents.length, '; holders', holders.length, '; balances', balances.length, '; supply', String(supply), 'µAVERa (= bridged in - out)')
console.log('MarketEscrow (AVERa):', market.$options.address, session ? `; SessionEscrow: ${session.$options.address}` : '')
console.log('Restart the gateway and the Ledger, then the meters and the faucet.')
