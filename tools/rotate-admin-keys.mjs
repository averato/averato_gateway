// Replaces the multisig admin's signer keys (MultisigAuth.set_keys, a transaction of the admin account itself, so it
// needs `threshold' signatures of the CURRENT keys), in the three steps of tools/multisig.mjs:
//   AVER_STEP=prepare AVER_PLAN=<plan.json> AVER_NEW_KEYS=ak_…,ak_…,ak_… [AVER_THRESHOLD=2] AVER_OUT=<dir> …
//   (the current signers: node tools/multisig.mjs show|sign <plan.json>)
//   AVER_STEP=submit AVER_PLAN=<plan.json> AVER_SIGS=<a.sigs.json,b.sigs.json> AVER_OUT=<dir> …
// After submit, deployment.json records the new keys and no longer says keys_are_placeholders; the placeholder keys
// in system-keys.json (admin_signers) are then useless and are removed from it.
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract } from '@aeternity/aepp-sdk'
import { planCall, writePlan, submit } from './multisig.mjs'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const need = (k) => e[k] ?? (() => { throw new Error(`${k} is needed`) })()
const out = need('AVER_OUT'), step = need('AVER_STEP')
const DEPLOYMENT = path.join(out, 'deployment.json'), KEYS = path.join(out, 'system-keys.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT)), keys = JSON.parse(fs.readFileSync(KEYS))
if (deployment.admin?.mode !== 'multisig') throw new Error('not a multisig admin')
const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const src = contractSource('MultisigAuth.aes')
const ms = await Contract.initialize({ ...sdk.getContext(), sourceCode: src, address: deployment.admin.auth_contract })
const read = async (p) => (await p).decodedResult

if (step === 'prepare') {
  const newKeys = need('AVER_NEW_KEYS').split(',').map((k) => k.trim())
  const threshold = BigInt(e.AVER_THRESHOLD || 2)
  if (newKeys.some((k) => !/^ak_[1-9A-HJ-NP-Za-km-z]{48,52}$/.test(k))) throw new Error('AVER_NEW_KEYS: ak_ addresses')
  if (new Set(newKeys).size !== newKeys.length || threshold < 1n || threshold > BigInt(newKeys.length)) throw new Error('keys or threshold')
  const call = await planCall(ms, 'MultisigAuth', 'set_keys', [newKeys, threshold], deployment.admin.account, node,
                              `the admin's signer keys become ${newKeys.join(', ')}, ${threshold} of ${newKeys.length}`)
  const p = writePlan(need('AVER_PLAN'), { network_id: deployment.network_id, ga: deployment.admin.account, auth_contract: deployment.admin.auth_contract,
    purpose: `Rotate the admin's keys from ${(await read(ms.keys())).join(', ')} to ${newKeys.join(', ')} (${threshold} of ${newKeys.length})`,
    calls: [call], state: { tool: 'rotate-admin-keys', keys: newKeys, threshold: String(threshold) } })
  console.log(`Plan ${p.id} in ${need('AVER_PLAN')}: one transaction; the CURRENT signers sign it.`)
  process.exit(0)
}
if (step !== 'submit') throw new Error('AVER_STEP: prepare or submit')
const plan = JSON.parse(fs.readFileSync(need('AVER_PLAN')))
if (plan.state?.tool !== 'rotate-admin-keys') throw new Error('not a key rotation plan')
const sponsor = keys.fee_sponsor ? new MemoryAccount(keys.fee_sponsor) : null
await submit(need('AVER_PLAN'), need('AVER_SIGS').split(','), { sdk, onNode: node,
  ensureFunded: async (a) => { if (sponsor && BigInt(await sdk.getBalance(a)) < 10n ** 18n) await sdk.spend(5n * 10n ** 18n, a, { onAccount: sponsor }) } })
const now = await read(ms.keys())
if (JSON.stringify([...now].sort()) !== JSON.stringify([...plan.state.keys].sort())) throw new Error('the keys did not change')
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, admin: { ...deployment.admin, keys: plan.state.keys, threshold: Number(plan.state.threshold),
  keys_are_placeholders: false, keys_rotated_at: new Date().toISOString() } }, null, 1) + '\n', { mode: 0o644 })
const { admin_signers, ...rest } = keys
fs.writeFileSync(KEYS, JSON.stringify(rest, null, 1) + '\n', { mode: 0o600 })
console.log('Admin keys now:', now.join(', '), `(${plan.state.threshold} of ${now.length}); placeholder signers removed from system-keys.json`)
