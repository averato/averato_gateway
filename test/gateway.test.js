// aver-gateway over HTTP against the development node (aver-devnet): fresh
// v0.6 contracts, then the energy cycle as the Ledger service will drive it.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryAccount, hash } from '@aeternity/aepp-sdk'
import { Wallet } from 'ethers'
import { deployEnergy } from '../src/deploy.mjs'
import { start, config } from '../src/server.mjs'
import { readingText } from '../src/chain.mjs'

const NODE = process.env.AVER_NODE_URL || 'http://127.0.0.1:3013'
const devKeys = JSON.parse(fs.readFileSync(process.env.AVER_DEVNET_KEYS || new URL('../../chain-tests/.devnet/keys.json', import.meta.url)))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aver-gateway-'))
const TOKEN = 'test-token'
let g, base
const H = 240n
const kWh = (x) => String(BigInt(Math.round(x * 1e6)))

const api = async (method, p, body, token = TOKEN) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
                                    body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}
const ok = async (method, p, body) => {
  const r = await api(method, p, body)
  assert.equal(r.status, 200, `${method} ${p}: ${JSON.stringify(r.body)}`)
  return r.body
}
const meterSign = async (meter, kind, account, hour, amount) =>
  Buffer.from(await meter.unsafeSign(hash(readingText(kind, account, hour, amount)))).toString('hex')

before(async () => {
  await deployEnergy({ nodeUrl: NODE, compilerUrl: (process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080'), funderKey: devKeys.admin.secretKey, out: dir,
                       adminMode: 'key', cycleHours: 24n, fund: 10n })
  const cfg = config({ GATEWAY_TOKEN: TOKEN, GATEWAY_LISTEN: '127.0.0.1:8149', AVER_NODE_URL: NODE,
                       GATEWAY_DEPLOYMENT: path.join(dir, 'deployment.json'), GATEWAY_SYSTEM_KEYS: path.join(dir, 'system-keys.json'),
                       GATEWAY_KEYSTORE: path.join(dir, 'keystore.json'), GATEWAY_FINAL_DEPTH: '0' })
  g = await start(cfg)
  base = 'http://127.0.0.1:8149'
})
after(async () => { await g?.close(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 100) })

// Companies' wallets and meters, shared by the steps below (they build on each other).
const walletP = Wallet.createRandom(), walletC = Wallet.createRandom()
const meterP = MemoryAccount.generate(), meterC = MemoryAccount.generate()
const s = {}

test('Only the Ledger may call it; the chain is healthy and empty', async () => {
  assert.equal((await api('GET', '/health', null, null)).status, 200)
  const r = await api('GET', '/v1/chain', null, 'wrong')
  assert.equal(r.status, 401)
  assert.equal(r.body.code, 'UNAUTHORIZED')
  const c = await ok('GET', '/v1/chain')
  assert.equal(c.supply, '0')
  assert.equal(c.invariant_ok, true)
})

test('Accounts: two companies on their own wallets, one service account', async () => {
  s.producer = (await ok('POST', '/v1/accounts', { kind: 'company', eth: walletP.address })).account
  s.consumer = (await ok('POST', '/v1/accounts', { kind: 'company', eth: walletC.address })).account
  s.agent = (await ok('POST', '/v1/accounts', { kind: 'service' })).account
  const a = await ok('GET', `/v1/accounts/${s.consumer}`)
  assert.equal(a.allowed, true)
  assert.equal(a.held_by_gateway, false)
  assert.equal((await ok('GET', `/v1/accounts/${s.agent}`)).held_by_gateway, true)
  assert.equal((await api('POST', '/v1/accounts', { kind: 'company', eth: 'nope' })).body.code, 'BAD_ETH_ADDRESS')
})

test('Energy: matched meter readings create AVER for the producer and debt for the consumer', async () => {
  await ok('POST', '/v1/energy/producers', { account: s.producer, meter: meterP.address, capacity_w: 10000, licence: 'licence:ref-1' })
  await ok('POST', '/v1/energy/consumers', { account: s.consumer, producer: s.producer, meter: meterC.address })
  const p = await ok('POST', '/v1/energy/readings', { kind: 'production', account: s.producer, hour: String(H), amount: kWh(5),
                                                       signature: await meterSign(meterP, 'production', s.producer, H, kWh(5)) })
  assert.equal(p.status, 'final')
  assert.deepEqual(p.events.map((e) => e.name), ['Produced'])
  const c = await ok('POST', '/v1/energy/readings', { kind: 'consumption', account: s.consumer, hour: String(H), amount: kWh(3),
                                                       signature: await meterSign(meterC, 'consumption', s.consumer, H, kWh(3)) })
  assert.deepEqual(c.events.map((e) => e.name).sort(), ['Delivered', 'Mint'])
  assert.equal((await ok('GET', `/v1/accounts/${s.producer}`)).balance, kWh(3))
  assert.equal((await ok('GET', `/v1/accounts/${s.consumer}`)).consumer.debt, kWh(3))
  const chain = await ok('GET', '/v1/chain')
  assert.equal(chain.supply, kWh(3))
  assert.equal(chain.invariant_ok, true)
  // The tx endpoint gives the same outcome later.
  assert.equal((await ok('GET', `/v1/tx/${c.hash}`)).status, 'final')
})

test('A reading not signed by the account\'s own meter is refused before it reaches the chain', async () => {
  const r = await api('POST', '/v1/energy/readings', { kind: 'consumption', account: s.consumer, hour: String(H + 1n), amount: kWh(1),
                                                       signature: await meterSign(meterP, 'consumption', s.consumer, H + 1n, kWh(1)) })
  assert.equal(r.status, 422)
  assert.equal(r.body.code, 'BAD_METER_SIGNATURE')
  const again = await api('POST', '/v1/energy/readings', { kind: 'production', account: s.producer, hour: String(H), amount: kWh(5),
                                                           signature: await meterSign(meterP, 'production', s.producer, H, kWh(5)) })
  assert.equal(again.body.code, 'ALREADY_REPORTED')                // refused by the contract
})

test('A company pays with its own wallet: prepare, sign the text, final', async () => {
  const prep = await ok('POST', '/v1/operations', { action: 'transfer', from: s.producer, to: s.consumer, amount: kWh(2.5), ref: 'goods-1' })
  assert.equal(prep.status, 'awaiting_signature')
  assert.match(prep.message, /^Averato AVER\nTransaction: [0-9a-f]{64}\nNetwork: aver$/)
  const done = await ok('POST', `/v1/operations/${prep.op}/signature`, { signature: await walletP.signMessage(prep.message) })
  assert.equal(done.status, 'final')
  assert.ok(done.outcome.events.some((e) => e.name === 'Transfer'))
  assert.equal((await ok('GET', `/v1/accounts/${s.consumer}`)).balance, kWh(2.5))
})

test('Another wallet\'s signature moves nothing; a cancelled operation neither', async () => {
  const prep = await ok('POST', '/v1/operations', { action: 'transfer', from: s.producer, to: s.consumer, amount: kWh(0.1), ref: 'x' })
  const r = await ok('POST', `/v1/operations/${prep.op}/signature`, { signature: await Wallet.createRandom().signMessage(prep.message) })
  assert.equal(r.status, 'failed')
  const prep2 = await ok('POST', '/v1/operations', { action: 'transfer', from: s.producer, to: s.consumer, amount: kWh(0.1), ref: 'y' })
  assert.equal((await ok('POST', `/v1/operations/${prep2.op}/cancel`)).status, 'cancelled')
  assert.equal((await ok('GET', `/v1/accounts/${s.consumer}`)).balance, kWh(2.5))
})

test('The consumer settles with its wallet: debt and supply fall together; over its debt is refused', async () => {
  const over = await api('POST', '/v1/operations', { action: 'settle', from: s.consumer, amount: kWh(3), ref: 's0' })
  assert.equal(over.status, 422)                                     // it holds only 2.5 AVER
  const prep = await ok('POST', '/v1/operations', { action: 'settle', from: s.consumer, amount: kWh(2.5), ref: 'settle-1' })
  const done = await ok('POST', `/v1/operations/${prep.op}/signature`, { signature: await walletC.signMessage(prep.message) })
  assert.equal(done.status, 'final')
  assert.equal((await ok('GET', `/v1/accounts/${s.consumer}`)).consumer.debt, kWh(0.5))
  const chain = await ok('GET', '/v1/chain')
  assert.equal(chain.supply, kWh(0.5))
  assert.equal(chain.settled, kWh(2.5))
  assert.equal(chain.invariant_ok, true)
})

test('An agent (service account) pays within the limits its company signed', async () => {
  await ok('POST', `/v1/accounts/${s.agent}/link`, { owner: s.producer })
  const lim = await ok('POST', '/v1/operations', { action: 'set_limits', from: s.producer, account: s.agent, per_tx: kWh(0.2), per_day: kWh(0.3), per_period: kWh(1) })
  assert.equal((await ok('POST', `/v1/operations/${lim.op}/signature`, { signature: await walletP.signMessage(lim.message) })).status, 'final')
  const fund = await ok('POST', '/v1/operations', { action: 'transfer', from: s.producer, to: s.agent, amount: kWh(0.5), ref: 'fund' })
  await ok('POST', `/v1/operations/${fund.op}/signature`, { signature: await walletP.signMessage(fund.message) })
  const pay = await ok('POST', '/v1/operations', { action: 'transfer', from: s.agent, to: s.consumer, amount: kWh(0.2), ref: 'agent-1' })
  assert.equal(pay.status, 'submitted')                              // signed at once: the gateway holds the agent's key
  assert.equal(pay.outcome.status, 'final')
  const over = await api('POST', '/v1/operations', { action: 'transfer', from: s.agent, to: s.consumer, amount: kWh(0.25), ref: 'agent-2' })
  assert.equal(over.body.code, 'OVER_LIMIT_PER_TRANSFER')
})

test('Selling back through the escrow: held, declined and returned; held, confirmed and released', async () => {
  const sign = async (prep, wallet) => ok('POST', `/v1/operations/${prep.op}/signature`, { signature: await wallet.signMessage(prep.message) })
  const sell = async (ref, amount) =>
    sign(await ok('POST', '/v1/operations', { action: 'sell', from: s.consumer, to: s.producer, amount, ref }), walletC)
  const bal = async (a) => BigInt((await ok('GET', `/v1/accounts/${a}`)).balance)
  const c0 = await bal(s.consumer), p0 = await bal(s.producer)
  assert.equal((await sell('order-1', kWh(0.1))).status, 'final')
  assert.equal((await ok('GET', '/v1/escrow/sales/order-1')).state, 'held')
  assert.equal(await bal(s.consumer), c0 - BigInt(kWh(0.1)))
  // The deadline has not passed: nobody but the producer or the admin returns it.
  assert.equal((await api('POST', '/v1/escrow/refund-expired', { ref: 'order-1' })).body.code, 'NOT_YET')
  // The producer declines (its own wallet): back to the seller.
  const dec = await ok('POST', '/v1/operations', { action: 'escrow_refund', from: s.producer, ref: 'order-1' })
  assert.equal((await sign(dec, walletP)).status, 'final')
  assert.equal(await bal(s.consumer), c0)
  // Sold again; the seller confirms the euros arrived: released to the producer.
  await sell('order-2', kWh(0.1))
  const rel = await ok('POST', '/v1/operations', { action: 'escrow_release', from: s.consumer, ref: 'order-2' })
  assert.ok((await sign(rel, walletC)).outcome.events.some((e) => e.contract === 'AverEscrow' && e.name === 'Released'))
  assert.equal(await bal(s.producer), p0 + BigInt(kWh(0.1)))
  assert.equal((await ok('GET', '/v1/escrow/sales/order-2')).state, 'released')
})
