// What controls wallet accounts (owner, 20 Dec 2026): people on PersonAuth (their wallet; recovery through trusted
// contacts), companies on FirmAuth (members' wallets, a threshold). Over HTTP, as the Ledger drives it; the waiting
// period is 0 here so a recovery can finish within the test.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Wallet } from 'ethers'
import { deployEnergy } from '../src/deploy.mjs'
import { start, config } from '../src/server.mjs'

const NODE = process.env.AVER_NODE_URL || 'http://127.0.0.1:3013'
const devKeys = JSON.parse(fs.readFileSync(process.env.AVER_DEVNET_KEYS || new URL('../../chain-tests/.devnet/keys.json', import.meta.url)))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aver-gateway-auth-'))
const TOKEN = 'test-token'
let g, base
const api = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}
const ok = async (method, p, body) => { const r = await api(method, p, body); assert.equal(r.status, 200, `${method} ${p}: ${JSON.stringify(r.body)}`); return r.body }
const sign = (prep, w) => w.signMessage(prep.message).then((signature) => api('POST', `/v1/operations/${prep.op}/signature`, { signature }))

before(async () => {
  await deployEnergy({ nodeUrl: NODE, compilerUrl: (process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080'), funderKey: devKeys.admin.secretKey, out: dir, adminMode: 'key', cycleHours: 24n, fund: 10n })
  g = await start(config({ GATEWAY_TOKEN: TOKEN, GATEWAY_LISTEN: '127.0.0.1:8151', AVER_NODE_URL: NODE, GATEWAY_RECOVERY_DELAY_MS: '0',
                           GATEWAY_DEPLOYMENT: path.join(dir, 'deployment.json'), GATEWAY_SYSTEM_KEYS: path.join(dir, 'system-keys.json'),
                           GATEWAY_KEYSTORE: path.join(dir, 'keystore.json'), GATEWAY_FINAL_DEPTH: '0' }))
  base = 'http://127.0.0.1:8151'
})
after(async () => { await g?.close(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 100) })

test('A person: PersonAuth; trusted contacts set by its own signature; 2 of 3 confirm; the account moves to the new wallet', async () => {
  const lost = Wallet.createRandom(), fresh = Wallet.createRandom(), contacts = [0, 1, 2].map(() => Wallet.createRandom())
  const { account, auth } = await ok('POST', '/v1/accounts', { kind: 'company', eth: lost.address })
  assert.equal(auth, 'person')
  let a = await ok('GET', `/v1/accounts/${account}/auth`)
  assert.deepEqual([a.auth, a.eth, a.needed, a.pending, a.delay_ms], ['person', lost.address.toLowerCase(), 0, null, 0])
  const set = await ok('POST', '/v1/operations', { action: 'recovery_contacts', from: account, contacts: contacts.map((w) => w.address), needed: 2 })
  assert.equal((await sign(set, lost)).body.status, 'final')
  a = await ok('GET', `/v1/accounts/${account}/auth`)
  assert.deepEqual([a.contacts, a.needed], [contacts.map((w) => w.address.toLowerCase()), 2])
  const { text } = await ok('GET', `/v1/accounts/${account}/recovery-text/${fresh.address}`)
  assert.match(text, /^Averato recovery\nAccount: ak_\w+\nNew wallet: 0x[0-9a-f]{40}\nRecovery: 1\nNetwork: aver$/)
  const conf = await Promise.all([contacts[0], contacts[2]].map((w) => w.signMessage(text)))
  assert.equal((await api('POST', '/v1/recovery/start', { account, new_eth: fresh.address, confirmations: conf.slice(0, 1) })).body.code, 'NOT_ENOUGH_CONFIRMATIONS')
  await ok('POST', '/v1/recovery/start', { account, new_eth: fresh.address, confirmations: conf })
  assert.equal((await ok('GET', `/v1/accounts/${account}/auth`)).pending.new_eth, fresh.address.toLowerCase())
  await ok('POST', '/v1/recovery/finish', { account })
  assert.equal((await ok('GET', `/v1/accounts/${account}/auth`)).eth, fresh.address.toLowerCase())
  // the lost wallet no longer signs for it; the new one does
  const other = Wallet.createRandom()
  assert.notEqual((await sign(await ok('POST', '/v1/operations', { action: 'key_change', from: account, new_eth: other.address }), lost)).body.status, 'final')
  assert.equal((await sign(await ok('POST', '/v1/operations', { action: 'key_change', from: account, new_eth: other.address }), fresh)).body.status, 'final')
  assert.equal((await ok('GET', `/v1/accounts/${account}/auth`)).eth, other.address.toLowerCase())
})

test('A company: FirmAuth; members added by its own signature; then 2 of 3 members sign, one at a time; others refused', async () => {
  const [a, b, c] = [0, 1, 2].map(() => Wallet.createRandom())
  const { account, auth } = await ok('POST', '/v1/accounts', { kind: 'company', eth: a.address, auth: 'firm' })
  assert.equal(auth, 'firm')
  const keys = await ok('POST', '/v1/operations', { action: 'firm_keys', from: account, keys: [a, b, c].map((w) => w.address), threshold: 2 })
  assert.equal(keys.needed, 1)
  assert.equal((await sign(keys, a)).body.status, 'final')
  assert.deepEqual(await ok('GET', `/v1/accounts/${account}/auth`), { account, auth: 'firm', auth_contract: (await ok('GET', `/v1/accounts/${account}/auth`)).auth_contract,
                                                                     keys: [a, b, c].map((w) => w.address.toLowerCase()), threshold: 2 })
  const again = await ok('POST', '/v1/operations', { action: 'firm_keys', from: account, keys: [a, b].map((w) => w.address), threshold: 1 })
  assert.equal(again.needed, 2)
  const first = await sign(again, a)
  assert.deepEqual([first.body.status, first.body.signatures, first.body.needed], ['awaiting_signature', 1, 2])
  assert.equal((await sign(again, Wallet.createRandom())).body.code, 'NOT_A_SIGNER')
  assert.equal((await sign(again, a)).body.status, 'awaiting_signature', 'the same member twice is still one')
  assert.equal((await sign(again, c)).body.status, 'final')
  assert.deepEqual((await ok('GET', `/v1/accounts/${account}/auth`)).keys, [a, b].map((w) => w.address.toLowerCase()))
})
