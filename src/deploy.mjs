// Deploys the energy-backed AVER (spec v0.6, §5.2, §5.3) and writes what the
// gateway needs: $OUT/system-keys.json (mode 600) and $OUT/deployment.json.
//  - system keys: registrar, attester (the meter gateway), fee_sponsor, and
//    the admin: one key (`key' mode, development) or a 2-of-3 MultisigAuth
//    account (`multisig' mode, Averato Chain; placeholder keys until D6);
//  - AverToken with EnergyMint as its only minter;
//  - AveriToken, the investment token (§7b): its issuer and book keeper are
//    gateway-held keys acting on the Ledger's instructions (the book keeper
//    only when VClaw confirms an entry in the book of partners).
// Resumable: keys are made once, and a finished deployment is not repeated.
//
//   AVER_NODE_URL=… AVER_FUNDER_KEY=sk_… AVER_OUT=dir [AVER_ADMIN_MODE=key|multisig] \
//   [AVER_CYCLE_HOURS=720] [AVER_FUND=1000] node src/deploy.mjs
// AVER_FUND: network coin per system account (the fee sponsor gets 100 times
// that); keep it small on a development node, whose funds are finite.
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, AccountGeneralized, buildAuthTxHash, MIN_GAS_PRICE,
         encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { contractSource } from './contracts.mjs'

const ANC = 10n ** 18n
const FEE = 10n ** 16n

export async function deployEnergy({ nodeUrl, compilerUrl, funderKey, out, adminMode = 'key', cycleHours = 720n, fund = 1000n,
                                     holdMs = 7n * 24n * 3600n * 1000n,
                                     marketDisputeMs = 60n * 24n * 3600n * 1000n, marketMaxLockMs = 60n * 24n * 3600n * 1000n }) {
  fs.mkdirSync(out, { recursive: true, mode: 0o700 })
  const KEYS = path.join(out, 'system-keys.json'), DEPLOYMENT = path.join(out, 'deployment.json')
  if (fs.existsSync(DEPLOYMENT)) return JSON.parse(fs.readFileSync(DEPLOYMENT))
  const src = (n) => contractSource(n)
  const keys = fs.existsSync(KEYS) ? JSON.parse(fs.readFileSync(KEYS)) : {}
  const names = ['registrar', 'attester', 'fee_sponsor', 'averi_issuer', 'book_keeper', ...(adminMode === 'key' ? ['admin'] : ['admin_base'])]
  for (const n of names) keys[n] ??= MemoryAccount.generate().secretKey
  if (adminMode === 'multisig') keys.admin_signers ??= [1, 2, 3].map(() => MemoryAccount.generate().secretKey)
  fs.writeFileSync(KEYS, JSON.stringify(keys, null, 1), { mode: 0o600 })

  const funder = new MemoryAccount(funderKey)
  const acc = Object.fromEntries(names.map((n) => [n, new MemoryAccount(keys[n])]))
  const node = new Node(nodeUrl)
  const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [funder, ...Object.values(acc)],
                          onCompiler: new CompilerHttp(compilerUrl) })
  const status = await node.getStatus()
  for (const n of names) {
    const want = (n === 'fee_sponsor' ? fund * 100n : fund) * ANC
    if (BigInt(await sdk.getBalance(acc[n].address).catch(() => 0n)) < want / 2n) await sdk.spend(want, acc[n].address, { onAccount: funder })
  }

  // The admin.
  let admin
  if (adminMode === 'key') {
    admin = { mode: 'key', account: acc.admin.address }
  } else {
    const signers = keys.admin_signers.map((k) => new MemoryAccount(k))
    if ((await node.getAccountByPubkey(acc.admin_base.address)).kind !== 'generalized')
      await sdk.createGeneralizedAccount('authorize', [signers.map((s) => s.address), 2n], { onAccount: acc.admin_base, sourceCode: src('MultisigAuth') })
    admin = { mode: 'multisig', account: acc.admin_base.address, auth_contract: (await node.getAccountByPubkey(acc.admin_base.address)).contractId,
              threshold: 2, keys_are_placeholders: true }
  }

  // The contracts. The token starts with the admin as its minter and hands
  // the role to EnergyMint in the same deployment.
  const token = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverToken'), onAccount: acc.registrar })
  await token.$deploy([admin.account, admin.account, acc.registrar.address])
  const energy = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('EnergyMint'), onAccount: acc.registrar })
  await energy.$deploy([token.$options.address, admin.account, [acc.attester.address], BigInt(cycleHours)])
  const averi = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AveriToken'), onAccount: acc.registrar })
  await averi.$deploy([admin.account, acc.averi_issuer.address, acc.registrar.address, acc.book_keeper.address])
  // The escrow for selling AVER back (D18): the token's escrow, allowed to hold AVER.
  const escrow = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AverEscrow'), onAccount: acc.registrar })
  await escrow.$deploy([token.$options.address, admin.account, BigInt(holdMs)])
  await token.allow(encode(decode(escrow.$options.address), Encoding.AccountAddress), { onAccount: acc.registrar })
  // The marketplace's escrow (MarketEscrow): no admin at all; allowed to hold AVER.
  const market = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MarketEscrow'), onAccount: acc.registrar })
  await market.$deploy([token.$options.address, BigInt(marketDisputeMs), BigInt(marketMaxLockMs)])
  await token.allow(encode(decode(market.$options.address), Encoding.AccountAddress), { onAccount: acc.registrar })
  const minter = encode(decode(energy.$options.address), Encoding.AccountAddress)
  if (adminMode === 'key') {
    await token.set_role('minter', minter, { onAccount: acc.admin })
    await token.set_escrow(escrow.$options.address, { onAccount: acc.admin })
  } else {
    const ms = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MultisigAuth'), address: admin.auth_contract })
    const n = (await ms.next_nonce()).decodedResult
    const signers = keys.admin_signers.map((k) => new MemoryAccount(k))
    await token.set_role('minter', minter, {
      onAccount: new AccountGeneralized(admin.account),
      authData: async (t) => {
        const h = await buildAuthTxHash(t, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
        return { sourceCode: src('MultisigAuth'), args: [n, await Promise.all(signers.slice(0, 2).map(async (k) => [k.address, await k.unsafeSign(h)]))],
                 fee: FEE, gasPrice: MIN_GAS_PRICE }
      },
    }).catch(() => {})                     // the SDK cannot read a GA call's result; checked below
    const n2 = (await ms.next_nonce()).decodedResult
    await token.set_escrow(escrow.$options.address, {
      onAccount: new AccountGeneralized(admin.account),
      authData: async (t) => {
        const h = await buildAuthTxHash(t, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
        return { sourceCode: src('MultisigAuth'), args: [n2, await Promise.all(signers.slice(0, 2).map(async (k) => [k.address, await k.unsafeSign(h)]))],
                 fee: FEE, gasPrice: MIN_GAS_PRICE }
      },
    }).catch(() => {})
  }
  for (let i = 0; i < 60 && (await token.roles()).decodedResult[1] !== minter; i++) await new Promise((r) => setTimeout(r, 1000))
  if ((await token.roles()).decodedResult[1] !== minter) throw new Error('EnergyMint did not become the minter')
  for (let i = 0; i < 60 && !(await token.escrow()).decodedResult; i++) await new Promise((r) => setTimeout(r, 1000))
  if (!(await token.escrow()).decodedResult) throw new Error('the escrow was not set')

  // The Agent Ring (key admin only; a multisig chain gets it with its own tool): AT, minted only by EnergyMint's
  // bridge, and a MarketEscrow for deals in AT, allowed to hold AT.
  let ring = {}
  if (adminMode === 'key') {
    const at = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), onAccount: acc.registrar })
    await at.$deploy([admin.account, minter, acc.registrar.address, process.env.AVER_X402_NETWORK || 'averato:dev'])
    await energy.set_agent_token(at.$options.address, { onAccount: acc.admin })
    const marketAt = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MarketEscrow'), onAccount: acc.registrar })
    await marketAt.$deploy([at.$options.address, BigInt(marketDisputeMs), BigInt(marketMaxLockMs)])
    await at.allow_holder(encode(decode(marketAt.$options.address), Encoding.AccountAddress), true, { onAccount: acc.registrar })
    // metered compute sessions in AT (M-6): sessions of at most a day, a grace of at most 2 hours
    const se = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('SessionEscrow'), onAccount: acc.registrar })
    await se.$deploy([at.$options.address, status.networkId, 24n * 3600000n, 2n * 3600000n])
    await at.allow_holder(encode(decode(se.$options.address), Encoding.AccountAddress), true, { onAccount: acc.registrar })
    // the public trace of ring votes (VoteAnchor): only the registrar writes, once per ring, proposal and version
    const va = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('VoteAnchor'), onAccount: acc.registrar })
    await va.$deploy([acc.registrar.address])
    // offline payments: purses with a 3-day release notice (owner, 16 Dec 2026), allowed to hold AVER
    const op = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('OfflinePurse'), onAccount: acc.registrar })
    await op.$deploy([token.$options.address, status.networkId, 3n * 24n * 3600000n])
    await token.allow(encode(decode(op.$options.address), Encoding.AccountAddress), { onAccount: acc.registrar })
    // bulk payments and payroll (P-3): up to 100 payees a batch, allowed to hold AVER between funding and payout
    const bp = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('BulkPay'), onAccount: acc.registrar })
    await bp.$deploy([token.$options.address, 100n])
    await token.allow(encode(decode(bp.$options.address), Encoding.AccountAddress), { onAccount: acc.registrar })
    ring = { agent_token: at.$options.address, market_escrow_at: marketAt.$options.address, session_escrow: se.$options.address,
             vote_anchor: va.$options.address, offline_purse: op.$options.address, bulk_pay: bp.$options.address }
  }

  const deployment = { network_id: status.networkId, deployed_at: new Date().toISOString(), spec: '0.6',
                       aver_token: token.$options.address, energy_mint: energy.$options.address, averi_token: averi.$options.address,
                       aver_escrow: escrow.$options.address, escrow_hold_ms: Number(holdMs),
                       market_escrow: market.$options.address, market_dispute_ms: Number(marketDisputeMs),
                       cycle_hours: Number(cycleHours),
                       ...ring,
                       admin, registrar: acc.registrar.address, attester: acc.attester.address, fee_sponsor: acc.fee_sponsor.address }
  fs.writeFileSync(DEPLOYMENT, JSON.stringify(deployment, null, 1) + '\n', { mode: 0o644 })
  return deployment
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const e = process.env
  const d = await deployEnergy({ nodeUrl: e.AVER_NODE_URL || 'http://127.0.0.1:3013', compilerUrl: e.AVER_COMPILER_URL || 'http://127.0.0.1:3080',
                                 funderKey: e.AVER_FUNDER_KEY, out: e.AVER_OUT, adminMode: e.AVER_ADMIN_MODE || 'key',
                                 cycleHours: BigInt(e.AVER_CYCLE_HOURS || 720), fund: BigInt(e.AVER_FUND || 1000),
                                 holdMs: BigInt(e.AVER_ESCROW_HOLD_MS || 7 * 24 * 3600 * 1000),
                                 marketDisputeMs: BigInt(e.AVER_MARKET_DISPUTE_MS || 60 * 24 * 3600 * 1000),
                                 marketMaxLockMs: BigInt(e.AVER_MARKET_MAX_LOCK_MS || 60 * 24 * 3600 * 1000) })
  console.log('Deployed:', d.aver_token, d.energy_mint, 'admin', d.admin.mode)
}
