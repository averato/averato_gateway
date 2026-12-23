// Replaces AverToken (AVER) on a key-admin chain (the test city), carrying over every balance, allowed flag, limit
// and spending record, so the supply still equals EnergyMint's minted − settled. First needed for automatic bill
// settlement (P-2), which changed the token's state. Live has no AVER yet and takes the new token with its upgrade.
//
// The contracts bound to the old token are deployed again for the new one, and the AVER they hold goes back to the
// people who put it in, read from the old contracts: an offline purse's balance to its owner, an open or held deal's
// price to its buyer (and a relay's bond to the seller). What cannot be attributed stays, visibly, with the old
// contract's address (it can never move).
//
// Then run tools/redeploy-energy-mint.mjs (unchanged): the new token's minter is set, for now, to the current
// EnergyMint, which that tool replaces by a new one bound to the new token.
//
//   AVER_OUT=<dir with deployment.json> AVER_ACCOUNTS=<["ak_…", …]> AVER_MARKET_REFS=<["<32 hex>", …]> \
//   node tools/replace-aver-token.mjs
// Stop the meters, the faucet and the dashboard before; the old token is paused (settling is still allowed there).
//
// A MULTISIG admin (live) is supported only while the old token holds no AVER (live before metering): nothing is
// carried but the allowed flags. AVER_STEP=prepare deploys and allows everything the registrar may (the new token, the
// contracts bound to it) and writes a plan of the admin's acts (pause the old token, set the new AverEscrow, seal the
// new token) for tools/multisig.mjs; AVER_STEP=submit AVER_SIGS=… submits it and writes deployment.json.
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const need = (k) => e[k] ?? (() => { throw new Error(`${k} is needed`) })()
const out = need('AVER_OUT')
const DEPLOYMENT = path.join(out, 'deployment.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(path.join(out, 'system-keys.json')))
const multisig = deployment.admin?.mode === 'multisig'
const accounts = [...new Set(JSON.parse(fs.readFileSync(need('AVER_ACCOUNTS'))))]
const refs = multisig ? [] : [...new Set(JSON.parse(fs.readFileSync(need('AVER_MARKET_REFS'))))]
const src = (n) => contractSource(n)
const admin = multisig ? null : new MemoryAccount(keys.admin), registrar = new MemoryAccount(keys.registrar)
const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }],
                        accounts: [registrar, ...(admin ? [admin] : [])], onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const as = (a) => ({ onAccount: a })
const read = async (p) => (await p).decodedResult
const acct = (c) => encode(decode(c), Encoding.AccountAddress)
const at = (n, address) => Contract.initialize({ ...sdk.getContext(), sourceCode: src(n), address, omitUnknown: true })

const old = await at('AverToken', deployment.aver_token)
if (multisig) { await freshForMultisig(); process.exit(0) }
const [, oldMinter] = await read(old.roles())
if (oldMinter !== acct(deployment.energy_mint)) throw new Error('the old token\'s minter is not the deployment\'s EnergyMint')

// 1. Freeze the old token, then read it.
await old.pause(as(admin))
const supply = await read(old.total_supply())
const bound = ['market_escrow', 'market_escrow_previous', 'offline_purse', 'aver_escrow'].filter((k) => deployment[k])
const boundAccts = new Set(bound.map((k) => acct(deployment[k])))
const credit = new Map()                                     // account → µAVER
const add = (a, x) => { if (x > 0n) credit.set(a, (credit.get(a) ?? 0n) + x) }
const rows = []
for (const a of accounts) {
  if (boundAccts.has(a)) continue
  rows.push({ a, b: await read(old.balance(a)), allowed: await read(old.allowed(a)), lim: await read(old.limits_of(a)), sp: await read(old.spent_of(a)) })
}
// The bound contracts' AVER back to its people.
const back = []
for (const k of bound) {
  const held = await read(old.balance(acct(deployment[k])))
  if (held === 0n) continue
  let given = 0n
  if (k === 'offline_purse') {
    const purse = await at('OfflinePurse', deployment[k])
    for (const a of accounts) { const p = await read(purse.purse(a)); if (p && p.balance > 0n) { add(a, p.balance); given += p.balance } }
  } else if (k.startsWith('market_escrow')) {
    const m = await at('MarketEscrow', deployment[k])
    for (const r of refs) {
      const d = await read(m.deal(r)).catch(() => null)
      if (!d || !['opened', 'held'].includes(d.state)) continue
      if (d.paid) { add(d.buyer, d.price); given += d.price }
      const relayed = typeof d.relay === 'string' || d.relay?.Some
      if (d.bonded && relayed && d.fee > 0n) { add(d.seller, d.fee); given += d.fee }
    }
  } else throw new Error(`${k} holds ${held} µAVER and is not handled: settle it first`)
  if (given > held) throw new Error(`${k}: attributed ${given} > held ${held}`)
  if (given < held) add(acct(deployment[k]), held - given)            // unattributed: stays with the retired contract
  back.push({ k, held, given })
}
const counted = rows.reduce((t, x) => t + x.b, 0n) + [...credit.values()].reduce((t, x) => t + x, 0n)
if (counted !== supply) throw new Error(`the accounts listed hold ${counted} of ${supply} µAVER: list every holder`)

// 2. The new token (minter for now: the current EnergyMint, replaced next by tools/redeploy-energy-mint.mjs).
const t = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverToken'), onAccount: registrar })
await t.$deploy([admin.address, acct(deployment.energy_mint), registrar.address])
const balances = new Map(rows.map((x) => [x.a, x.b]))
for (const [a, x] of credit) balances.set(a, (balances.get(a) ?? 0n) + x)
const allowedOf = new Map(rows.map((x) => [x.a, x.allowed]))
for (const [a, b] of balances) await t.import_account(a, b, allowedOf.get(a) ?? !boundAccts.has(a), as(admin))
for (const x of rows) {
  if (x.lim) await t.import_limits(x.a, x.lim.owner, x.lim.per_tx, x.lim.per_day, x.lim.per_period, as(admin))
  if (x.sp) await t.import_spent(x.a, x.sp.day, x.sp.day_amount, x.sp.period, x.sp.period_amount, as(admin))
}
if (await read(t.total_supply()) !== supply) throw new Error('supply differs')

// 3. The contracts bound to the token, deployed again for the new one.
const fresh = {}
const deployC = async (n, args) => { const c = await Contract.initialize({ ...sdk.getContext(), sourceCode: src(n), onAccount: registrar }); await c.$deploy(args); return c }
if (deployment.market_escrow) {
  const m = await deployC('MarketEscrow', [t.$options.address, BigInt(deployment.market_dispute_ms ?? 60 * 24 * 3600 * 1000), BigInt(60 * 24 * 3600 * 1000)])
  await t.allow(acct(m.$options.address), as(registrar)); fresh.market_escrow = m.$options.address
}
if (deployment.offline_purse) {
  const notice = await read((await at('OfflinePurse', deployment.offline_purse)).notice_ms())
  const p = await deployC('OfflinePurse', [t.$options.address, deployment.network_id, notice])
  await t.allow(acct(p.$options.address), as(registrar)); fresh.offline_purse = p.$options.address
}
if (deployment.aver_escrow) {
  const x = await deployC('AverEscrow', [t.$options.address, admin.address, BigInt(deployment.escrow_hold_ms ?? 7 * 24 * 3600 * 1000)])
  await t.allow(acct(x.$options.address), as(registrar)); await t.set_escrow(x.$options.address, as(admin)); fresh.aver_escrow = x.$options.address
}
if (deployment.bulk_pay) {
  if (await read(old.balance(acct(deployment.bulk_pay))) !== 0n) throw new Error('BulkPay holds AVER: pay out or cancel its funded batches first')
  const bp = await deployC('BulkPay', [t.$options.address, BigInt(e.AVER_BULK_MAX_ITEMS || 100)])
  await t.allow(acct(bp.$options.address), as(registrar)); fresh.bulk_pay = bp.$options.address
}
await t.seal(as(admin))

const now = new Date().toISOString()
const prev = Object.fromEntries(['aver_token', ...Object.keys(fresh)].map((k) => [`${k}_previous`, deployment[k]]))
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, ...prev, aver_token: t.$options.address, aver_token_changed_at: now, ...fresh },
                                            null, 1) + '\n', { mode: 0o644 })
console.log('AverToken:', deployment.aver_token, '->', t.$options.address, '(the old one paused)')
console.log('Accounts', balances.size, '; supply', String(supply), 'µAVER carried over')
for (const b of back) console.log(`  ${b.k}: ${b.held} held, ${b.given} back to its people, ${b.held - b.given} kept at the retired contract`)
console.log('Deployed again:', JSON.stringify(fresh))
console.log('Next: tools/redeploy-energy-mint.mjs (binds a new EnergyMint to the new token), then restart the gateway and the Ledger.')

// -- A multisig admin, while the old token holds no AVER (live before metering) ------------------------------------------
async function freshForMultisig() {
  const { planCall, writePlan, submit } = await import('./multisig.mjs')
  const step = need('AVER_STEP')
  const ga = deployment.admin.account
  if (step === 'submit') {
    const plan = JSON.parse(fs.readFileSync(need('AVER_PLAN')))
    if (plan.state?.tool !== 'replace-aver-token' || plan.state.old_aver_token !== deployment.aver_token) throw new Error('not this deployment\'s token plan')
    const sponsor = keys.fee_sponsor ? new MemoryAccount(keys.fee_sponsor) : null
    await submit(need('AVER_PLAN'), need('AVER_SIGS').split(','), { sdk, onNode: node,
      ensureFunded: async (a) => { if (sponsor && BigInt(await sdk.getBalance(a)) < 10n ** 18n) await sdk.spend(5n * 10n ** 18n, a, { onAccount: sponsor }) } })
    const t = await at('AverToken', plan.state.aver_token)
    if (!(await read(t.sealed()))) throw new Error('the new token is not sealed')
    const fresh = plan.state.fresh
    const prev = Object.fromEntries(['aver_token', ...Object.keys(fresh)].filter((k) => deployment[k]).map((k) => [`${k}_previous`, deployment[k]]))
    fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, ...prev, aver_token: plan.state.aver_token,
                                                  aver_token_changed_at: new Date().toISOString(), ...fresh }, null, 1) + '\n', { mode: 0o644 })
    console.log('AverToken:', deployment.aver_token, '->', plan.state.aver_token, '; deployed again:', JSON.stringify(fresh))
    console.log('Next: tools/redeploy-energy-mint.mjs (prepare/sign/submit), then restart the gateway and the Ledger.')
    return
  }
  if (step !== 'prepare') throw new Error('AVER_STEP: prepare or submit')
  const supply = await read(old.total_supply())
  if (supply !== 0n) throw new Error(`the old token holds ${supply} µAVER: a multisig replacement carries none`)
  // the new token; minter for now the current EnergyMint (the next tool replaces it); registrar's acts only
  const t = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverToken'), onAccount: registrar })
  await t.$deploy([ga, acct(deployment.energy_mint), registrar.address])
  let allowed = 0
  for (const a of accounts) if (await read(old.allowed(a))) { await t.allow(a, as(registrar)); allowed++ }
  const fresh = {}
  const deployC = async (n, args) => { const c = await Contract.initialize({ ...sdk.getContext(), sourceCode: src(n), onAccount: registrar }); await c.$deploy(args); await t.allow(acct(c.$options.address), as(registrar)); return c.$options.address }
  fresh.market_escrow = await deployC('MarketEscrow', [t.$options.address, BigInt(deployment.market_dispute_ms ?? 60 * 24 * 3600 * 1000), BigInt(60 * 24 * 3600 * 1000)])
  fresh.offline_purse = await deployC('OfflinePurse', [t.$options.address, deployment.network_id, BigInt(e.AVER_PURSE_NOTICE_MS || 3 * 24 * 3600000)])
  fresh.aver_escrow = await deployC('AverEscrow', [t.$options.address, ga, BigInt(deployment.escrow_hold_ms ?? 7 * 24 * 3600 * 1000)])
  fresh.bulk_pay = await deployC('BulkPay', [t.$options.address, BigInt(e.AVER_BULK_MAX_ITEMS || 100)])
  const calls = [
    await planCall(old, 'AverToken', 'pause', [], ga, node, `pause the old AverToken ${deployment.aver_token} (it holds no AVER)`),
    await planCall(t, 'AverToken', 'set_escrow', [fresh.aver_escrow], ga, node, `the new AverToken's escrow for selling back: ${fresh.aver_escrow}`),
    await planCall(t, 'AverToken', 'seal', [], ga, node, 'the new AverToken takes no imports'),
  ]
  const p = writePlan(need('AVER_PLAN'), { network_id: deployment.network_id, ga, auth_contract: deployment.admin.auth_contract,
    purpose: `Replace AverToken ${deployment.aver_token} (no AVER on this chain) by ${t.$options.address}, with ${allowed} accounts allowed, ` +
             `and the contracts bound to it deployed again: ${JSON.stringify(fresh)}.`,
    calls, state: { tool: 'replace-aver-token', old_aver_token: deployment.aver_token, aver_token: t.$options.address, fresh } })
  console.log(`New AverToken ${t.$options.address} (not used yet), ${allowed} accounts allowed; deployed again: ${JSON.stringify(fresh)}`)
  console.log(`Plan ${p.id}: ${calls.length} admin transactions in ${need('AVER_PLAN')}; each signer: node tools/multisig.mjs show|sign <plan>; then AVER_STEP=submit.`)
}
