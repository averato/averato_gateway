// The gateway as the x402 facilitator for AVERa (FVLLMP, 17 Dec 2026), over HTTP against the development node: no
// token needed; /verify dry-runs the agent's signed authorization on chain, /settle pays it once.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AeSdk, Node, CompilerHttp, Contract, MemoryAccount } from '@aeternity/aepp-sdk'
import { deployEnergy } from '../src/deploy.mjs'
import { start, config } from '../src/server.mjs'
import { contractSource } from '../src/contracts.mjs'

const NODE = process.env.AVER_NODE_URL || 'http://127.0.0.1:3013'
const devKeys = JSON.parse(fs.readFileSync(process.env.AVER_DEVNET_KEYS || new URL('../../chain-tests/.devnet/keys.json', import.meta.url)))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aver-x402-'))
let g, at, net, admin, registrar, principal
const base = 'http://127.0.0.1:8148'
const agent = MemoryAccount.generate(), seller = MemoryAccount.generate()

const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' },
                                                        body: JSON.stringify(body) })).json()
const jcs = (o) => `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(o[k])}`).join(',')}}`
const signed = async (a, who = agent) => Buffer.from(await who.unsafeSign(
  crypto.createHash('sha256').update(Buffer.concat([Buffer.from('averato-x402-v1:'), Buffer.from(jcs(a))])).digest())).toString('base64url')

before(async () => {
  await deployEnergy({ nodeUrl: NODE, compilerUrl: (process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080'), funderKey: devKeys.admin.secretKey, out: dir,
                       adminMode: 'key', cycleHours: 24n, fund: 10n })
  const d = JSON.parse(fs.readFileSync(path.join(dir, 'deployment.json'))), k = JSON.parse(fs.readFileSync(path.join(dir, 'system-keys.json')))
  admin = new MemoryAccount(k.admin); registrar = new MemoryAccount(k.registrar); principal = new MemoryAccount(devKeys.alice.secretKey)
  const sdk = new AeSdk({ nodes: [{ name: 'n', instance: new Node(NODE) }], accounts: [admin, registrar, principal],
                          onCompiler: new CompilerHttp((process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080')) })
  at = await Contract.initialize({ ...sdk.getContext(), address: d.agent_token,
                                   sourceCode: contractSource('AgentToken.aes') })
  const as = (a) => ({ onAccount: a })
  await at.set_role('minter', admin.address, as(admin))              // the test mints directly, not through the bridge
  await at.register_agent(agent.address, principal.address, true, as(registrar))
  await at.set_limits(agent.address, 5_000_000n, 10_000_000n, 50_000_000n, as(principal))
  await at.allow_holder(seller.address, true, as(registrar))
  await at.mint(agent.address, 9_000_000n, 'test', as(admin))
  g = await start(config({ GATEWAY_TOKEN: 'test-token', GATEWAY_LISTEN: '127.0.0.1:8148', AVER_NODE_URL: NODE,
                           GATEWAY_DEPLOYMENT: path.join(dir, 'deployment.json'), GATEWAY_SYSTEM_KEYS: path.join(dir, 'system-keys.json'),
                           GATEWAY_KEYSTORE: path.join(dir, 'keystore.json'), GATEWAY_FINAL_DEPTH: '0' }))
})
after(async () => { await g?.close(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 100) })

test('x402 for AVERa: supported, verified and settled once, without the gateway token; mismatches and forgeries refused', async () => {
  const sup = await (await fetch(base + '/x402/supported')).json()
  net = sup.kinds[0].network
  assert.equal(net, 'averato:dev')
  assert.equal(sup.asset, 'AVERa')
  const req = { scheme: 'exact', network: net, asset: 'AVERa', amount: '3000000', payTo: seller.address, maxTimeoutSeconds: 300 }
  const top = await (await fetch(`${NODE}/v3/key-blocks/current`)).json()
  const a = { from: agent.address, to: seller.address, amount: '3000000', asset: 'AVERa', network: net,
              reference: 'https://shop/orders', validBefore: String(Math.floor(top.time / 1000) + 600),
              nonce: crypto.randomBytes(32).toString('hex') }
  const body = (auth, signature, r = req) => ({ x402Version: 2, paymentPayload: { x402Version: 2, payload: { authorization: auth, signature } },
                                                paymentRequirements: r })
  const sig = await signed(a)

  assert.deepEqual(await post('/x402/verify', body(a, sig)), { isValid: true, payer: agent.address })
  assert.equal((await post('/x402/verify', body(a, sig, { ...req, amount: '3000001' }))).invalidReason, 'requirement_mismatch')
  assert.equal((await post('/x402/verify', body(a, sig, { ...req, network: 'eip155:84532' }))).invalidReason, 'unsupported_requirement')
  assert.equal((await post('/x402/verify', body({ ...a, reference: 'other' }, sig))).invalidReason, 'bad_signature')
  assert.equal((await post('/x402/verify', body(a, await signed(a, seller)))).invalidReason, 'bad_signature')
  const big = { ...a, amount: '6000000', nonce: crypto.randomBytes(32).toString('hex') }
  assert.equal((await post('/x402/verify', body(big, await signed(big), { ...req, amount: '6000000' }))).invalidReason, 'over_limit_per_transfer')

  const s = await post('/x402/settle', body(a, sig))
  assert.equal(s.success, true, JSON.stringify(s))
  assert.match(s.transaction, /^th_/)
  assert.equal(s.payer, agent.address)
  assert.equal((await at.balance(seller.address)).decodedResult, 3_000_000n)
  const again = await post('/x402/settle', body(a, sig))
  assert.deepEqual([again.success, again.errorReason], [false, 'authorization_used'])
  assert.equal((await post('/x402/verify', body(a, sig))).invalidReason, 'authorization_used')
})

const api = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
                                    body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}

test('Market v0.4: an AVERa deal opens in the Agent Ring\'s escrow; every later step follows the chain, not the caller', async () => {
  const as = (a) => ({ onAccount: a })
  const buyer = (await api('POST', '/v1/accounts', { kind: 'service' })).body.account
  const sellerS = (await api('POST', '/v1/accounts', { kind: 'service' })).body.account
  await at.register_agent(buyer, principal.address, false, as(registrar))
  await at.set_limits(buyer, 5_000_000n, 10_000_000n, 50_000_000n, as(principal))
  await at.allow_holder(sellerS, true, as(registrar))
  await at.mint(buyer, 2_000_000n, 'test', as(admin))
  const ref = crypto.randomBytes(16).toString('hex')
  const op = (action, extra) => api('POST', '/v1/operations', { action, from: buyer, ref, ...extra })

  assert.equal((await op('market_open', { seller: sellerS, relay: null, price: '1500000', fee: '0', lock_ms: '600000', ring: 'XYZ' })).body.code, 'BAD_RING')
  assert.equal((await op('market_open', { seller: principal.address, relay: null, price: '1500000', fee: '0', lock_ms: '600000', ring: 'AVERa' })).body.code,
               'SELLER_CANNOT_HOLD_AVERA')                                                    // a person: would strand the price
  const o = await op('market_open', { seller: sellerS, relay: null, price: '1500000', fee: '0', lock_ms: '600000', ring: 'AVERa' })
  assert.equal(o.status, 200, JSON.stringify(o.body))
  const deal = await api('GET', `/v1/market/deals/${ref}`)
  assert.equal(deal.body.ring, 'AVERa')
  assert.equal((await op('market_pay', { amount: '1500000' })).status, 200)                    // AVERa into the AVERa escrow
  assert.equal((await at.balance(buyer)).decodedResult, 500_000n)
  assert.equal((await op('market_approve', { outcome: 'release', ring: 'AVER' })).body.code, 'RING_NOT_THE_DEALS')
  assert.equal((await op('market_approve', { outcome: 'release' })).status, 200)
  assert.equal((await api('POST', '/v1/operations', { action: 'market_approve', from: sellerS, ref, outcome: 'release' })).status, 200)
  assert.equal((await at.balance(sellerS)).decodedResult, 1_500_000n)
  assert.equal((await op('market_cancel', {})).status !== 200, true)                          // released: nothing to cancel
  assert.equal((await api('POST', '/v1/operations', { action: 'market_dispute', from: buyer, ref: crypto.randomBytes(16).toString('hex') })).body.code, 'NO_SUCH_DEAL')
  const c = await api('GET', '/v1/chain')
  assert.equal(typeof c.body.fee_sponsor.low, 'boolean')
})
