// Replaces EnergyMint alone, carrying over its producers, consumers, their
// debts and the totals, so AverToken's supply still equals minted - settled.
// Every other contract, every account and every balance stays in place. First
// needed for owner's decision C8 (a household is never blocked from
// electricity), which changed EnergyMint's state.
//
// Stop everything that reports readings or settles (the meters, the faucet)
// before running it, and start them again after the gateway and the Ledger have
// restarted with the new deployment.json.
//
// The contract keeps no list of its producers and consumers, so they come from
// a file (the Ledger's participants with an energy role):
//   AVER_ACCOUNTS=<file.json>  {"producers": [{"account": "ak_…", "from_hour": 499190}],
//                               "consumers": [{"account": "ak_…", "household": true}]}
// Credit lines are carried over for every account listed (and any extra
// accounts in "lines": ["ak_…"]), when the old contract has them. With the
// Agent Ring deployed (deployment.agent_token), the new contract is linked to
// AgentToken and becomes its minter, and each principal in "principals":
// ["ak_…"] keeps its ceiling and what it has bridged in, with the bridge totals.
// A producer's from_hour is its first hour in the new contract: the next hour
// its meter will report (earlier hours were counted by the old contract and are
// refused by the new one).
//
//   AVER_NODE_URL=… AVER_COMPILER_URL=… AVER_OUT=<dir with deployment.json> AVER_ACCOUNTS=… \
//   node tools/redeploy-energy-mint.mjs
//
// The operator (owner's decision D6, option D): with AVER_OPERATOR_CAP=<µAVER> the new contract names the operator key
// (created in system-keys.json as `operator' if missing), which does routine registration (consumers, households,
// credit lines up to that cap); the multisig keeps everything else.
//
// A key admin (a test chain) does it in one go. A multisig admin (live) does it in the three steps of
// tools/multisig.mjs, with the meters and the faucet stopped from prepare to submit:
//   AVER_STEP=prepare AVER_PLAN=<plan.json> …  deploys the new contract (registrar) and writes the plan of the admin's
//                                              imports, seal and role changes, with what the old contract holds
//   (each signer: node tools/multisig.mjs show|sign <plan.json>)
//   AVER_STEP=submit AVER_PLAN=<plan.json> AVER_SIGS=<a.sigs.json,b.sigs.json> …
//                                              checks the old contract still holds what the plan read, submits the
//                                              signed transactions, checks the outcome, writes deployment.json
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { planCall, writePlan, submit } from './multisig.mjs'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const need = (k) => e[k] ?? (() => { throw new Error(`${k} is needed`) })()
const out = need('AVER_OUT')
const DEPLOYMENT = path.join(out, 'deployment.json'), KEYS = path.join(out, 'system-keys.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(KEYS))
const accounts = JSON.parse(fs.readFileSync(need('AVER_ACCOUNTS')))
const src = (n) => contractSource(n)
const multisig = deployment.admin?.mode === 'multisig'
const step = multisig ? need('AVER_STEP') : 'all'
if (!['all', 'prepare', 'submit'].includes(step) || (multisig && step === 'all')) throw new Error('AVER_STEP: prepare or submit')

const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const registrar = new MemoryAccount(keys.registrar)
const admin = multisig ? null : new MemoryAccount(keys.admin)
const adminAddress = multisig ? deployment.admin.account : admin.address
if (!multisig && admin.address !== deployment.admin.account) throw new Error('system-keys.json admin is not the deployment\'s admin')
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [registrar, ...(admin ? [admin] : [])],
                        onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const as = (a) => ({ onAccount: a })
const read = async (p) => (await p).decodedResult
const plan = step === 'submit' ? JSON.parse(fs.readFileSync(need('AVER_PLAN'))) : null
const operatorCap = plan ? (plan.state.operator_cap ?? null) : (e.AVER_OPERATOR_CAP ?? null)
if (operatorCap !== null && !/^[0-9]+$/.test(String(operatorCap))) throw new Error('AVER_OPERATOR_CAP: µAVER, a whole number')
if (operatorCap !== null && !keys.operator && step !== 'submit') {
  keys.operator = MemoryAccount.generate().secretKey
  fs.writeFileSync(KEYS, JSON.stringify(keys, null, 1) + '\n', { mode: 0o600 })
}
const operator = operatorCap !== null ? new MemoryAccount(keys.operator) : null
if (plan && operator && plan.state.operator !== operator.address) throw new Error('system-keys.json operator is not the plan\'s')

const token = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverToken'), address: deployment.aver_token })
const old = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('EnergyMint'), address: deployment.energy_mint })
if (plan && (plan.state?.tool !== 'redeploy-energy-mint' || plan.state.old_energy_mint !== deployment.energy_mint))
  throw new Error('the plan is not a redeploy of this deployment\'s EnergyMint')
// the minter is still the old contract (or, resuming a submit that already moved it, the plan's new one)
const minterNow = (await read(token.roles()))[1]
if (minterNow !== encode(decode(deployment.energy_mint), Encoding.AccountAddress) &&
    !(plan && minterNow === encode(decode(plan.state.energy_mint), Encoding.AccountAddress)))
  throw new Error('the token\'s minter is not the deployment\'s EnergyMint: stopping')

// What the old contract holds.
async function snapshot() {
  const [minted, settled] = await read(old.totals())
  const producers = []
  for (const p of accounts.producers) {
    const r = await read(old.producer(p.account))
    if (!r) throw new Error(`${p.account} is not a producer of the old contract`)
    producers.push({ ...p, r })
  }
  const consumers = []
  for (const c of accounts.consumers) {
    const r = await read(old.consumer(c.account))
    if (!r) throw new Error(`${c.account} is not a consumer of the old contract`)
    consumers.push({ ...c, r })
  }
  // Credit lines (contracts from the credit lines on; older ones have none).
  const lines = []
  for (const a of new Set([...accounts.producers.map((p) => p.account), ...accounts.consumers.map((c) => c.account), ...(accounts.lines ?? [])])) {
    const l = await old.line(a).then((r) => r.decodedResult).catch(() => null)
    if (l) lines.push({ account: a, l })
  }
  const principals = []
  if (deployment.agent_token) {
    for (const p of accounts.principals ?? []) {
      const c = await old.ceiling(p).then((r) => r.decodedResult).catch(() => 0n)
      const b = await old.bridged(p).then((r) => r.decodedResult).catch(() => 0n)
      if (c || b) principals.push({ account: p, c, b })
    }
  }
  const bridge = deployment.agent_token ? await old.bridge_totals().then((r) => r.decodedResult).catch(() => [0n, 0n]) : null
  return { minted, settled, producers, consumers, lines, principals, bridge }
}
const plain = (x) => JSON.parse(JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? String(v) : v)))
const ring = deployment.agent_token
  ? await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), address: deployment.agent_token })
  : null

let snap, energy
if (step === 'submit') {
  // the old contract must still hold exactly what the plan read (the meters and the faucet were stopped)
  snap = await snapshot()
  if (JSON.stringify(plain(snap)) !== JSON.stringify(plan.state.snapshot))
    throw new Error('the old EnergyMint changed since the plan was prepared (were the meters and the faucet stopped?): prepare again')
  energy = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('EnergyMint'), address: plan.state.energy_mint })
} else {
  snap = await snapshot()
  // The new contract, with the same token, admin, attester and cycle.
  energy = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('EnergyMint'), onAccount: registrar })
  await energy.$deploy([deployment.aver_token, adminAddress, [deployment.attester], BigInt(deployment.cycle_hours)])
}
const { minted, settled, producers, consumers, lines } = snap

// The admin's calls, in order: run directly by a key admin, or planned for a multisig admin's signers.
const minterOf = encode(decode(energy.$options.address), Encoding.AccountAddress)
const calls = [
  ...producers.flatMap((p) => [[energy, 'EnergyMint', 'set_producer', [p.account, p.r.meter, p.r.capacity_w, p.r.licence, p.r.active], `producer ${p.account}`],
                              [energy, 'EnergyMint', 'import_from_hour', [p.account, BigInt(p.from_hour)], `its first hour in the new contract`]]),
  ...consumers.map((c) => [energy, 'EnergyMint', 'import_consumer', [c.account, c.r.producer, c.r.meter, c.r.debt, c.r.debt_cycle, c.r.active, c.household === true],
                           `consumer ${c.account}, debt ${c.r.debt}`]),
  ...lines.map((x) => [energy, 'EnergyMint', 'import_line', [x.account, x.l.kind, x.l.limit, x.l.drawn], `credit line of ${x.account}`]),
  ...(ring ? [...snap.principals.map((p) => [energy, 'EnergyMint', 'import_principal', [p.account, p.c, p.b], `Agent Ring principal ${p.account}`]),
              [energy, 'EnergyMint', 'import_bridge_totals', [snap.bridge[0], snap.bridge[1]], 'bridge totals']] : []),
  [energy, 'EnergyMint', 'import_totals', [minted, settled], `totals: minted ${minted}, settled ${settled}`],
  [energy, 'EnergyMint', 'seal', [], 'no more imports'],
  ...(operator ? [[energy, 'EnergyMint', 'set_operator', [operator.address, BigInt(operatorCap)],
                   `the operator ${operator.address}: consumers, households, credit lines up to ${operatorCap} µAVER`]] : []),
  [token, 'AverToken', 'set_role', ['minter', minterOf], 'AverToken: the new EnergyMint becomes the only minter'],
  ...(ring ? [[energy, 'EnergyMint', 'set_agent_token', [deployment.agent_token], 'link the new EnergyMint to AgentToken'],
              [ring, 'AgentToken', 'set_role', ['minter', minterOf], 'AgentToken: the new EnergyMint becomes its minter']] : []),
]

if (step === 'all') {
  for (const [c, , fn, args] of calls) await c[fn](...args, as(admin))
} else if (step === 'prepare') {
  const planned = []
  for (const [c, name, fn, args, note] of calls) planned.push(await planCall(c, name, fn, args, adminAddress, node, note))
  const p = writePlan(need('AVER_PLAN'), {
    network_id: deployment.network_id, ga: adminAddress, auth_contract: deployment.admin.auth_contract,
    purpose: `Replace EnergyMint ${deployment.energy_mint} by ${energy.$options.address} (deployed, not yet used), carrying over ` +
             `${producers.length} producers, ${consumers.length} consumers, ${lines.length} credit lines and the totals.`,
    calls: planned, state: { tool: 'redeploy-energy-mint', old_energy_mint: deployment.energy_mint, energy_mint: energy.$options.address,
                             snapshot: plain(snap), operator: operator?.address, operator_cap: operatorCap } })
  console.log(`New EnergyMint deployed (not used yet): ${energy.$options.address}`)
  console.log(`Plan ${p.id}: ${planned.length} admin transactions in ${need('AVER_PLAN')}. Keep the meters and the faucet stopped;`)
  console.log('each signer: node tools/multisig.mjs show|sign <plan>; then AVER_STEP=submit.')
  process.exit(0)
} else {
  const sponsor = keys.fee_sponsor ? new MemoryAccount(keys.fee_sponsor) : null
  await submit(need('AVER_PLAN'), need('AVER_SIGS').split(','), {
    sdk, onNode: node,
    ensureFunded: async (a) => {
      if (sponsor && BigInt(await sdk.getBalance(a)) < 10n ** 18n) await sdk.spend(5n * 10n ** 18n, a, { onAccount: sponsor })
    } })
}

// Check before writing anything down.
const minter = encode(decode(energy.$options.address), Encoding.AccountAddress)
if ((await read(token.roles()))[1] !== minter) throw new Error('the new EnergyMint did not become the minter')
const [m2, s2] = await read(energy.totals())
if (m2 !== minted || s2 !== settled) throw new Error('the totals differ')
if (await read(token.total_supply()) !== m2 - s2) throw new Error('supply != minted - settled')
for (const x of lines) {
  const l = await read(energy.line(x.account))
  if (l.drawn !== x.l.drawn || l.limit !== x.l.limit) throw new Error(`${x.account}: credit line differs`)
}
for (const c of consumers) {
  const k = await read(energy.consumer(c.account))
  if (k.debt !== c.r.debt || k.debt_cycle !== c.r.debt_cycle) throw new Error(`${c.account}: debt differs`)
}

if (operator) {
  const [o, cap] = await read(energy.operator())
  if (o !== operator.address || String(cap) !== String(operatorCap)) throw new Error('the operator was not set')
}

const previous = deployment.energy_mint
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, energy_mint: energy.$options.address, energy_mint_previous: previous,
                                              energy_mint_changed_at: new Date().toISOString() }, null, 1) + '\n', { mode: 0o644 })
console.log('EnergyMint:', previous, '->', energy.$options.address)
console.log('Producers:', producers.length, '; consumers:', consumers.length, `(${consumers.filter((c) => c.household).length} households)`)
console.log('Credit lines:', lines.length)
if (operator) console.log('Operator:', operator.address, '; line cap', String(operatorCap), 'µAVER')
console.log('Totals kept: minted', String(minted), 'settled', String(settled), '; supply', String(m2 - s2))
console.log('Restart the gateway and the Ledger, then the meters and the faucet.')
