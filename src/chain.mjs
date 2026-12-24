// The gateway's view of Averato Chain (docs/AVERATO_LEDGER_SPEC.md §4.4, §5, §6):
// the contracts, the keys it holds, and three ways to act:
//  - service: a key the gateway holds (registrar, attester, service accounts);
//  - admin: Averato's admin, one key on a development node or the 2-of-3
//    multisig (MultisigAuth) on Averato Chain;
//  - company: a generalized account whose own wallet signs (CompanyAuth); the
//    gateway prepares the transaction, hands out the text to sign, and
//    submits once the signature arrives.
// Outcomes are read from the node by transaction hash (the SDK cannot report
// a generalized account's call result, but the node can: ga_info).
import fs from 'node:fs'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, AccountGeneralized, AccountBase, buildAuthTxHash, MIN_GAS_PRICE,
         encode, decode, Encoding, hash as blake2b, verify, buildTx, Tag } from '@aeternity/aepp-sdk'
import { getBytes, verifyMessage, hexlify } from 'ethers'
import { makeFinality } from './finality.mjs'
import { fastReads } from './reads.mjs'
import { root as voteRoot } from './votes.mjs'
import { contractSource } from './contracts.mjs'

const ANC = 10n ** 18n
const FEE = 10n ** 16n
export const readingText = (kind, account, hour, amount) => `AVER meter reading|${kind}|${account}|${hour}|${amount}|aver`

export class ChainError extends Error {
  constructor(code, detail, status = 422) { super(detail || code); this.code = code; this.status = status }
}

// "Invocation failed: \"OVER_DEBT\"" -> OVER_DEBT
function contractError(e) {
  const m = /Invocation failed: "([A-Z_]+)"/.exec(e?.message || '')
  return m ? new ChainError(m[1], `the contract refused: ${m[1]}`) : e
}

export async function openChain(cfg) {
  const read = (n) => contractSource(n)
  const sources = Object.fromEntries(['AverToken', 'EnergyMint', 'AveriToken', 'AverEscrow', 'MarketEscrow', 'CompanyAuth', 'MultisigAuth', 'AgentToken', 'SessionEscrow', 'VoteAnchor', 'OfflinePurse', 'BulkPay', 'PersonAuth', 'FirmAuth'].map((n) => [n, read(n)]))
  const deployment = JSON.parse(fs.readFileSync(cfg.deployment))
  const system = JSON.parse(fs.readFileSync(cfg.systemKeys))
  const keystore = new Keystore(cfg.keystore)
  const node = new Node(cfg.nodeUrl)
  const sdk = new AeSdk({ nodes: [{ name: 'aver', instance: node }], onCompiler: new CompilerHttp(cfg.compilerUrl) })
  // One key per role; `admin_signers' (the multisig's keys, a list) is read where it is used.
  const sys = Object.fromEntries(Object.entries(system).filter(([, k]) => typeof k === 'string').map(([n, k]) => [n, new MemoryAccount(k)]))
  for (const a of Object.values(sys)) sdk.addAccount(a)
  const contract = async (name, address) => fastReads(await Contract.initialize({ ...sdk.getContext(), sourceCode: sources[name], address, omitUnknown: true }))
  const token = await contract('AverToken', deployment.aver_token)
  const energy = await contract('EnergyMint', deployment.energy_mint)
  const averi = deployment.averi_token ? await contract('AveriToken', deployment.averi_token) : null
  const escrow = deployment.aver_escrow ? await contract('AverEscrow', deployment.aver_escrow) : null
  const market = deployment.market_escrow ? await contract('MarketEscrow', deployment.market_escrow) : null
  // The Agent Ring (docs: averato_payment_rings AGENT_RING.md): AT, and the marketplace's escrow for AT
  const at = deployment.agent_token ? await contract('AgentToken', deployment.agent_token) : null
  const marketAt = deployment.market_escrow_at ? await contract('MarketEscrow', deployment.market_escrow_at) : null
  // Metered compute sessions in AT (M-6; averato_payment_rings docs/METERED_SESSIONS.md)
  const sessions = deployment.session_escrow ? await contract('SessionEscrow', deployment.session_escrow) : null
  // The public trace of ring votes: one Merkle root per ring, proposal and version (VoteAnchor; nothing about a ballot)
  const voteAnchor = deployment.vote_anchor ? await contract('VoteAnchor', deployment.vote_anchor) : null
  // Offline payments: purses set aside online, notes redeemed once when the Ledger is back (OFFLINE_PAYMENTS.md)
  const purses = deployment.offline_purse ? await contract('OfflinePurse', deployment.offline_purse) : null
  const needPurses = () => { if (!purses) throw new ChainError('NO_OFFLINE_PURSE', 'no OfflinePurse in this deployment', 503); return purses }
  // Bulk payments and payroll (P-3): a payer's batch, funded with its exact total, paid out to every payee at once
  const bulk = deployment.bulk_pay ? await contract('BulkPay', deployment.bulk_pay) : null
  const needBulk = () => { if (!bulk) throw new ChainError('NO_BULK_PAY', 'no BulkPay in this deployment', 503); return bulk }
  const byAddress = { [deployment.aver_token]: token, [deployment.energy_mint]: energy }
  if (averi) byAddress[deployment.averi_token] = averi
  if (escrow) byAddress[deployment.aver_escrow] = escrow
  if (market) byAddress[deployment.market_escrow] = market
  if (at) byAddress[deployment.agent_token] = at
  if (marketAt) byAddress[deployment.market_escrow_at] = marketAt
  if (sessions) byAddress[deployment.session_escrow] = sessions
  if (purses) byAddress[deployment.offline_purse] = purses
  if (bulk) byAddress[deployment.bulk_pay] = bulk
  const nameOf = (c) => (c === token ? 'AverToken' : c === energy ? 'EnergyMint' : c === escrow ? 'AverEscrow' : c === at ? 'AgentToken'
                         : c === marketAt ? 'MarketEscrowAt' : c === sessions ? 'SessionEscrow' : c === purses ? 'OfflinePurse' : c === bulk ? 'BulkPay' : 'AveriToken')
  const finality = await makeFinality(sdk, node)
  const status = await node.getStatus()
  if (status.networkId !== deployment.network_id) throw new Error(`node is on ${status.networkId}, deployment is for ${deployment.network_id}`)

  const needEscrow = () => { if (!escrow) throw new ChainError('ESCROW_NOT_DEPLOYED', 'no AverEscrow in this deployment', 503); return escrow }
  const needMarket = () => { if (!market) throw new ChainError('MARKET_NOT_DEPLOYED', 'no MarketEscrow in this deployment', 503); return market }
  // A deal's ring (market formats v0.4): open names it (AVER when absent); every later step takes it from the chain,
  // the escrow that holds the deal, never from what a caller sends again (a ring that disagrees is refused).
  const RINGS = ['AVER', 'AVERa']
  async function marketRing(op) {
    if (op.ring != null && !RINGS.includes(op.ring)) throw new ChainError('BAD_RING', 'ring: AVER or AVERa', 400)
    let ring
    if (op.action === 'market_open') ring = op.ring ?? 'AVER'
    else {
      const has = async (c) => !!(c && (await c.deal(op.ref)).decodedResult)
      const [inAver, inAt] = await Promise.all([has(market), has(marketAt)])
      if (inAver && inAt && op.ring == null) throw new ChainError('RING_AMBIGUOUS', 'a deal with this ref is in both rings: name its ring', 409)
      ring = inAver && inAt ? op.ring : inAt ? 'AVERa' : inAver ? 'AVER' : null
      if (!ring) throw new ChainError('NO_SUCH_DEAL', 'no such deal', 404)
      if (op.ring != null && op.ring !== ring) throw new ChainError('RING_NOT_THE_DEALS', `the deal is in ${ring}`, 409)
    }
    if (ring === 'AVERa' && !marketAt) throw new ChainError('RING_NOT_SERVED_HERE', 'no Agent Ring market in this deployment', 400)
    // Only agents and allowed holders (providers, producers, contracts) may hold AVERa: a deal whose seller may not
    // would hold the buyer's AVERa with no way to release it, so it is never opened.
    if (ring === 'AVERa' && op.action === 'market_open' && !(await needAt().may_hold(op.seller)).decodedResult)
      throw new ChainError('SELLER_CANNOT_HOLD_AVERA', 'the seller may not hold AVERa (an agent, or an allowed provider or producer)', 400)
    return ring === 'AVERa' ? { ring, escrow: marketAt, escrowAddress: deployment.market_escrow_at, payToken: needAt() }
                            : { ring, escrow: needMarket(), escrowAddress: deployment.market_escrow, payToken: token }
  }
  const needAt = () => { if (!at) throw new ChainError('NO_AGENT_RING', 'no AgentToken in this deployment', 503); return at }
  const needSessions = () => { if (!sessions) throw new ChainError('NO_SESSIONS', 'no SessionEscrow in this deployment', 503); return sessions }

  // -- Reading outcomes ----------------------------------------------------

  function decodeLog(log = []) {
    const out = []
    for (const entry of log) {
      const c = byAddress[entry.address]
      if (!c) continue
      for (const ev of c.$decodeEvents([entry], { omitUnknown: true })) {
        if (ev) out.push({ contract: nameOf(c), name: ev.name, args: ev.args.map(plain) })
      }
    }
    return out
  }

  async function tx(hash) {
    let t
    try { t = await node.getTransactionByHash(hash) } catch { return { hash, status: 'unknown' } }
    if (t.blockHeight == null || t.blockHeight < 0) return { hash, status: 'pending' }
    const top = (await node.getCurrentKeyBlockHeight()).height
    const info = await node.getTransactionInfoByHash(hash).catch(() => ({}))
    const call = info.callInfo || info.gaInfo?.innerObject?.callInfo
    const ok = call ? call.returnType === 'ok' : (info.gaInfo ? info.gaInfo.returnType === 'ok' : true)
    const depth = top - t.blockHeight
    // Final (§4.4): in an epoch the validators finalized by vote, or deep enough.
    const fin = await finality.finalizedHeight()
    const by = fin != null && t.blockHeight <= fin ? 'epoch' : depth >= cfg.finalDepth ? 'depth' : null
    return { hash, status: !ok ? 'failed' : by ? 'final' : 'included', final_by: ok ? by : null, height: t.blockHeight,
             depth, events: call ? decodeLog(call.log) : [] }
  }

  async function waitIncluded(hash) {
    for (let i = 0; i < 90; i++) {
      const r = await tx(hash)
      if (r.status !== 'pending' && r.status !== 'unknown') return r
      await sleep(1000)
    }
    return { hash, status: 'pending' }
  }

  // -- Fees: every account keeps a little network coin, refilled by the fee
  // sponsor (the spec's paying_for wrapper comes later, §6.5).

  async function ensureFunded(address) {
    const bal = BigInt(await sdk.getBalance(address).catch(() => 0n))
    if (bal < cfg.minAnc * ANC) await sdk.spend(cfg.topupAnc * ANC, address, { onAccount: sys.fee_sponsor })
  }

  // -- Acting --------------------------------------------------------------

  // A development chain (the test city) mines only when a transaction arrives, so its newest block may be hours old,
  // and a time-locked step (settle after a lock, a release after notice) would be dry-run against that stale time and
  // refused NOT_YET. Before preparing an operation there, a block older than 20 s is followed by a fresh one (the fee
  // sponsor pays itself 1 aetto). A chain with epoch finality (live) mines every few seconds and never needs it.
  async function freshChainTime() {
    if (finality.hasElection()) return
    const kb = await node.getCurrentKeyBlock().catch(() => null)
    if (!kb || Date.now() - Number(kb.time) < 20000) return
    const r = await sdk.spend(1n, sys.fee_sponsor.address, { onAccount: sys.fee_sponsor }).catch(() => null)
    if (r?.hash) await waitIncluded(r.hash)
  }

  async function serviceCall(c, fn, args, signer) {
    await ensureFunded(signer.address)
    try {
      const r = await c[fn](...args, { onAccount: signer })
      return await waitIncluded(r.hash)
    } catch (e) { throw contractError(e) }
  }

  // A generalized account's call: authData returns the auth function's
  // arguments for the transaction hash (and the inner transaction, for whoever
  // signs to check it). Resolves with the outcome.
  async function gaCall(c, fn, args, gaAddress, authSource, authArgsFor) {
    await ensureFunded(gaAddress)
    let hash
    try {
      await c[fn](...args, {
        onAccount: new AccountGeneralized(gaAddress),
        authData: async (t) => {
          const h = await buildAuthTxHash(t, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
          return { sourceCode: authSource, args: await authArgsFor(h, t), fee: FEE, gasPrice: MIN_GAS_PRICE }
        },
      })
      throw new Error('expected the SDK to stop at the GA call result')
    } catch (e) {
      hash = /callInfo is not available for transaction (th_\w+)/.exec(e.message)?.[1]
      if (!hash) throw contractError(e)
    }
    return waitIncluded(hash)
  }

  // Routine registration (D6, option D): the operator key on this server, when the contract names it (EnergyMint
  // set_operator, by the admin multisig); otherwise the admin. The contract caps what the operator may do.
  let operatorChecked = null
  async function routineCall(c, fn, args) {
    if (sys.operator && operatorChecked === null) {
      const r = await energy.operator().then((x) => x.decodedResult).catch(() => null)
      operatorChecked = !!(r && r[0] === sys.operator.address)
    }
    if (operatorChecked) return serviceCall(c, fn, args, sys.operator)
    return adminCall(c, fn, args)
  }

  async function adminCall(c, fn, args) {
    const a = deployment.admin
    if (a.mode === 'key') return serviceCall(c, fn, args, sys.admin)
    const ms = await contract('MultisigAuth', a.auth_contract)
    const signers = (system.admin_signers || []).map((k) => new MemoryAccount(k))
    return gaCall(c, fn, args, a.account, sources.MultisigAuth, async (h) => {
      const n = (await ms.next_nonce()).decodedResult
      return [n, await Promise.all(signers.slice(0, 2).map(async (k) => [k.address, await k.unsafeSign(h)]))]
    })
  }

  // Company operations waiting for the wallet's signature (in memory: an
  // unsigned operation is simply lost on restart, and expires after 15 min).
  const pending = new Map()

  // Which authorization contract a wallet-controlled account has: PersonAuth or FirmAuth (since 20 Dec 2026), or the
  // original CompanyAuth (whose change_key anyone could call; accounts on it are moved). Asked of the contract itself.
  const authKinds = new Map()
  async function authOf(contractId) {
    if (!authKinds.has(contractId)) {
      let kind = 'company'
      try { await (await contract('FirmAuth', contractId)).threshold(); kind = 'firm' }
      catch { try { await (await contract('PersonAuth', contractId)).owner(); kind = 'person' } catch { /* CompanyAuth */ } }
      authKinds.set(contractId, kind)
    }
    const kind = authKinds.get(contractId)
    const name = { firm: 'FirmAuth', person: 'PersonAuth', company: 'CompanyAuth' }[kind]
    return { kind, name, c: await contract(name, contractId) }
  }
  async function authOfAccount(account) {
    const a = await node.getAccountByPubkey(account).catch(() => null)
    if (a?.kind !== 'generalized') throw new ChainError('NOT_A_WALLET_ACCOUNT', 'this account is not wallet-controlled', 400)
    return { contractId: a.contractId, ...(await authOf(a.contractId)) }
  }
  const eth0x = (b) => '0x' + Buffer.from(b).toString('hex')

  async function prepareCompany(account, c, fn, args) {
    const acct = await node.getAccountByPubkey(account).catch(() => null)
    if (acct?.kind !== 'generalized') throw new ChainError('NOT_A_COMPANY_ACCOUNT', 'this account is not wallet-controlled', 400)
    const A = await authOf(acct.contractId)
    const auth = A.c
    const op = { id: crypto.randomUUID(), account, status: 'preparing', created: Date.now(), kind: A.kind }
    if (A.kind === 'firm') {          // several members sign: collected one by one (sign), checked against the keys
      op.keys = (await auth.keys()).decodedResult.map(eth0x)
      op.needed = Number((await auth.threshold()).decodedResult)
      op.sigs = new Map()
    }
    let gotText
    const textReady = new Promise((r) => { gotText = r })
    const signature = new Promise((resolve, reject) => { op.provide = resolve; op.cancel = reject })
    signature.catch(() => {})
    op.timer = setTimeout(() => { if (op.status === 'awaiting_signature') { op.status = 'expired'; op.cancel(new Error('expired')) } }, cfg.signTimeoutMs)
    op.result = gaCall(c, fn, args, account, sources[A.name], async (h, t) => {
      const n = (await auth.next_nonce()).decodedResult
      op.message = (await auth.message_for(h)).decodedResult
      // What the text's hash is made of, so the phone reads the transaction itself rather than take a hash on our
      // word (messenger lib/txcheck.js): Auth.tx_hash = blake2b(rlp[810, 1, fee, gas_price, blake2b(network_id || tx)]).
      // network_id is the chain's own: CompanyAuth's text always says "Network: aver", also on a test chain.
      op.tx = t
      op.auth = { fee: String(FEE), gas_price: String(MIN_GAS_PRICE), network_id: status.networkId }
      op.status = 'awaiting_signature'
      gotText()
      const sig = await signature
      op.status = 'submitted'
      return [n, A.kind === 'firm' ? sig.map((s) => getBytes(s)) : getBytes(sig)]
    }).then((r) => { op.status = r.status; op.outcome = r; return r },
            (e) => {
              if (op.status !== 'expired' && op.status !== 'cancelled') {
                // A contract's own refusal keeps its code; anything else the chain
                // refused (e.g. a signature by another wallet: the transaction is
                // never included) is REFUSED_ON_CHAIN, the raw message only as detail.
                op.status = 'failed'
                op.error = e instanceof ChainError ? e.code : 'REFUSED_ON_CHAIN'
                op.detail = e instanceof ChainError ? undefined : String(e.message).slice(0, 300)
              }
              gotText()
            })
    pending.set(op.id, op)
    await Promise.race([textReady, sleep(30000)])
    if (op.status !== 'awaiting_signature') throw new ChainError(op.error || 'NOT_PREPARED', op.error ? `the contract refused: ${op.error}` : 'could not prepare the transaction')
    return op
  }

  // An account whose key its owner's agent holds, never this gateway (Messenger
  // protocol 2.3 §9.3): the transaction is prepared here; the agent checks it and
  // signs network_id || BLAKE2b-256(tx), as Aeternity does; the signature is attached.
  async function prepareOwn(account, c, fn, args) {
    const op = { id: crypto.randomUUID(), account, status: 'preparing', created: Date.now(), own: true }
    let gotText
    const textReady = new Promise((r) => { gotText = r })
    const signature = new Promise((resolve, reject) => { op.provide = resolve; op.cancel = reject })
    signature.catch(() => {})
    op.timer = setTimeout(() => { if (op.status === 'awaiting_signature') { op.status = 'expired'; op.cancel(new Error('expired')) } }, cfg.signTimeoutMs)
    class OwnKey extends AccountBase {
      constructor() { super(); this.address = account }
      async signTransaction(tx, { networkId, innerTx } = {}) {
        const bytes = Buffer.concat([Buffer.from(innerTx ? `${networkId}-inner_tx` : networkId), Buffer.from(blake2b(decode(tx)))])
        op.tx = tx
        op.sign_bytes = bytes.toString('hex')
        op.message = `Averato Ledger, ${networkId}: ${fn}(${args.map((a) => (typeof a === 'object' ? JSON.stringify(a, (k, v) => (typeof v === 'bigint' ? String(v) : v)) : String(a))).join(', ')}) from ${account}`
        op.status = 'awaiting_signature'
        gotText()
        const sig = Buffer.from(await signature, 'hex')
        if (!verify(bytes, sig, account)) throw new ChainError('BAD_SIGNATURE', 'not signed by this account\'s key', 400)
        op.status = 'submitted'
        return buildTx({ tag: Tag.SignedTx, encodedTx: decode(tx), signatures: [sig] })
      }
      async unsafeSign() { throw new Error('the key is the agent\'s') }
      async signMessage() { throw new Error('the key is the agent\'s') }
    }
    await ensureFunded(account)
    op.result = (async () => { const r = await c[fn](...args, { onAccount: new OwnKey() }); return waitIncluded(r.hash) })()
      .then((r) => { op.status = r.status; op.outcome = r; return r },
            (e) => {
              if (op.status !== 'expired' && op.status !== 'cancelled') {
                op.status = 'failed'
                op.error = e instanceof ChainError ? e.code : (contractError(e)?.code ?? 'REFUSED_ON_CHAIN')
                op.detail = String(e.message).slice(0, 300)
              }
              gotText()
            })
    pending.set(op.id, op)
    await Promise.race([textReady, sleep(30000)])
    if (op.status !== 'awaiting_signature') throw new ChainError(op.error || 'NOT_PREPARED', op.error ? `the contract refused: ${op.error}` : 'could not prepare the transaction')
    return op
  }

  // -- The operations the API offers ----------------------------------------

  const chain = {
    deployment, readingText,
    async status() {
      const s = await node.getStatus()
      const [minted, settled] = (await energy.totals()).decodedResult
      const supply = (await token.total_supply()).decodedResult
      return { network: s.networkId, height: s.topBlockHeight, contracts: { aver_token: deployment.aver_token, energy_mint: deployment.energy_mint,
                                                                       agent_token: deployment.agent_token ?? null,
                                                                       aver_escrow: deployment.aver_escrow ?? null,
                                                                       market_escrow: deployment.market_escrow ?? null,
                                                                       market_escrow_at: deployment.market_escrow_at ?? null,
                                                                       session_escrow: deployment.session_escrow ?? null,
                                                                       averi_token: deployment.averi_token ?? null },
               cycle_hours: deployment.cycle_hours ?? null, finalized_height: await finality.finalizedHeight(),
               epoch_finality: finality.hasElection(),
               supply: String(supply), minted: String(minted), settled: String(settled), invariant_ok: supply === minted - settled,
               // the account that pays new accounts' network fees: low means new accounts may soon fail to open
               fee_sponsor: await (async () => {
                 const b = BigInt(await sdk.getBalance(sys.fee_sponsor.address))
                 return { balance: String(b), low: b < cfg.sponsorFloorAnc * ANC }
               })() }
    },
    tx,
    // Which Ethereum address signed this text (EIP-191 personal_sign, as
    // MetaMask): for citizens signing in with their wallet.
    ethSigner({ message, signature }) {
      if (typeof message !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature || ''))
        throw new ChainError('BAD_SIGNATURE_FORMAT', 'message and a 65-byte hex signature are needed', 400)
      try { return { address: verifyMessage(message, signature) } }
      catch { throw new ChainError('BAD_SIGNATURE', 'not a valid signature', 400) }
    },
    // Just the top height: cheap, for watching that the chain advances.
    async height() { return { height: (await node.getStatus()).topBlockHeight } },

    // A company account controlled by its own Ethereum wallet (§6.1): the
    // base key attaches CompanyAuth and is then forgotten.
    // A person: PersonAuth (its own wallet; recovery through trusted contacts after cfg.recoveryDelayMs). A company:
    // FirmAuth with its first member's wallet, 1 of 1 (members are added by the account's own transaction).
    async createCompany(eth, auth = 'person') {
      if (!/^0x[0-9a-fA-F]{40}$/.test(eth || '')) throw new ChainError('BAD_ETH_ADDRESS', 'an Ethereum address is needed', 400)
      if (!['person', 'firm'].includes(auth)) throw new ChainError('BAD_AUTH', 'auth is person or firm', 400)
      const base = MemoryAccount.generate()
      await sdk.spend(cfg.topupAnc * ANC, base.address, { onAccount: sys.fee_sponsor })
      const [src, args] = auth === 'firm' ? [sources.FirmAuth, [[getBytes(eth)], 1n]]
                                          : [sources.PersonAuth, [getBytes(eth), BigInt(cfg.recoveryDelayMs ?? 3 * 24 * 3600000)]]
      await sdk.createGeneralizedAccount('authorize', args, { onAccount: base, sourceCode: src })
      const contractId = (await node.getAccountByPubkey(base.address)).contractId
      authKinds.set(contractId, auth)
      await serviceCall(token, 'allow', [base.address], sys.registrar)
      return { account: base.address, auth_contract: contractId, kind: 'company', auth }
    },
    // What controls a wallet account: for the Ledger's key watch, recovery and the firm's signers.
    async accountAuth(account) {
      const A = await authOfAccount(account)
      const r = { account, auth: A.kind, auth_contract: A.contractId }
      if (A.kind === 'firm') return { ...r, keys: (await A.c.keys()).decodedResult.map(eth0x), threshold: Number((await A.c.threshold()).decodedResult) }
      r.eth = eth0x((await A.c.eth_address()).decodedResult)
      if (A.kind === 'person') {
        const p = (await A.c.pending()).decodedResult
        Object.assign(r, { contacts: (await A.c.contacts()).decodedResult.map(eth0x), needed: Number((await A.c.needed()).decodedResult),
                           delay_ms: Number((await A.c.delay()).decodedResult),
                           pending: p ? { new_eth: eth0x(p.new_eth), ready_at: Number(p.ready_at), confirmed_by: p.confirmed_by.map(eth0x) } : null })
      }
      return r
    },
    // Recovery (PersonAuth): the text each trusted contact signs; started (anyone may) once enough have; finished
    // (anyone may) after the waiting period. Both paid by the registrar.
    async recoveryText(account, newEth) {
      const A = await authOfAccount(account)
      if (A.kind !== 'person') throw new ChainError('NO_RECOVERY', 'this account has no recovery through contacts', 400)
      return { text: (await A.c.recovery_message(getBytes(newEth))).decodedResult }
    },
    async recoveryStart({ account, new_eth, confirmations }) {
      const A = await authOfAccount(account)
      if (A.kind !== 'person') throw new ChainError('NO_RECOVERY', 'this account has no recovery through contacts', 400)
      if (!Array.isArray(confirmations) || confirmations.some((s) => !/^0x[0-9a-fA-F]{130}$/.test(s)))
        throw new ChainError('BAD_CONFIRMATIONS', 'confirmations: 65-byte hex signatures', 400)
      return serviceCall(A.c, 'start_recovery', [getBytes(new_eth), confirmations.map((s) => getBytes(s))], sys.registrar)
    },
    async recoveryFinish({ account }) {
      const A = await authOfAccount(account)
      return serviceCall(A.c, 'finish_recovery', [], sys.registrar)
    },
    // An investor who holds only AVERi: a key the gateway holds, never
    // allowed on AverToken (it can never hold AVER) and never funded (it
    // signs nothing; AVERi moves only by the issuer and the book keeper).
    async createInvestor() {
      const k = MemoryAccount.generate()
      keystore.put(k.address, k.secretKey)
      return { account: k.address, kind: 'investor' }
    },
    // A service account (agent, machine, pool): the gateway holds its key.
    // An own-key account (an agent's): its key signed `text` (the Ledger's challenge);
    // allowed on the token and funded for gas, like a service account, but no key here.
    async createOwn({ account, text, signature }) {
      if (!/^ak_\w+$/.test(account ?? '') || typeof text !== 'string' || !/^[0-9a-f]{128}$/.test(signature ?? ''))
        throw new ChainError('BAD_REQUEST', 'account, text and a 64-byte hex signature are needed', 400)
      let ok = false
      try { ok = verify(Buffer.from(text, 'utf8'), Buffer.from(signature, 'hex'), account) } catch { ok = false }
      if (!ok) throw new ChainError('BAD_SIGNATURE', 'the text is not signed by this account\'s key', 400)
      await ensureFunded(account)
      await serviceCall(token, 'allow', [account], sys.registrar)
      return { account, kind: 'own' }
    },
    async createService() {
      const k = MemoryAccount.generate()
      keystore.put(k.address, k.secretKey)
      await ensureFunded(k.address)
      await serviceCall(token, 'allow', [k.address], sys.registrar)
      return { account: k.address, kind: 'service' }
    },
    // The deployment's contract addresses: no chain call.
    contracts: () => ({ network_id: deployment.network_id, cycle_hours: deployment.cycle_hours ?? null,
                        aver_token: deployment.aver_token, energy_mint: deployment.energy_mint,
                        agent_token: deployment.agent_token ?? null, aver_escrow: deployment.aver_escrow ?? null,
                        market_escrow: deployment.market_escrow ?? null, market_escrow_at: deployment.market_escrow_at ?? null,
                        session_escrow: deployment.session_escrow ?? null, vote_anchor: deployment.vote_anchor ?? null,
                        offline_purse: deployment.offline_purse ?? null, bulk_pay: deployment.bulk_pay ?? null,
                        averi_token: deployment.averi_token ?? null }),
    // A consumer's record and its three flags, read together (the Producer desk's list of consumers).
    // A consumer's standing instruction (P-2): its cap per 30 days, what is left of it now, and whether its essential
    // line may be used. Older contracts have none: null.
    async autosettleOf(a) {
      const [m, room, line] = await Promise.all([token.autosettle_of(a).then((x) => x.decodedResult ?? null).catch(() => undefined),
                                                 token.autosettle_room(a).then((x) => x.decodedResult).catch(() => null),
                                                 energy.autosettle_uses_line(a).then((x) => x.decodedResult).catch(() => null)])
      if (m === undefined) return { account: a, supported: false }
      return { account: a, supported: true, max_per_period: m ? String(m.max_per_period) : '0', room: String(room ?? 0n),
               uses_line: line === true }
    },
    // Settle a consumer's due bill within what it allowed (anyone may; the registrar pays the network fee). The chain
    // refuses NOTHING_DUE or NOTHING_ALLOWED when there is nothing to do.
    autosettle: ({ account, ref }) => serviceCall(energy, 'autosettle', [account, String(ref || '')], sys.registrar),
    // A funded batch paid out to every payee (anyone may; the registrar pays the network fee), and a batch as the chain holds it.
    bulkPayout: ({ payer, id }) => serviceCall(needBulk(), 'pay', [payer, String(id)], sys.registrar),
    async bulkOf(payer, id) {
      const b = (await needBulk().batch(payer, id)).decodedResult
      if (!b) throw new ChainError('NO_BATCH', 'no such batch', 404)
      return { payer, id, state: b.state, total: String(b.total), items: b.items.map(([a, x]) => ({ account: a, amount: String(x) })) }
    },
    async consumerFlags(a) {
      const [k, b, r, h, l, o] = await Promise.all([energy.consumer(a), energy.blocked(a), energy.restricted(a), energy.household(a),
                                                    energy.line(a).then((x) => x.decodedResult ?? null).catch(() => null),
                                                    energy.overdue_of(a).then((x) => String(x.decodedResult)).catch(() => null)])
      // overdue: what it owes from earlier cycles, by the contract's own rule (null: an older contract without overdue_of)
      return { account: a, consumer: plain(k.decodedResult ?? null), blocked: b.decodedResult, restricted: r.decodedResult,
               household: h.decodedResult, line: plain(l), overdue: o }     // line: { kind, limit, drawn } or null (older contracts: none)
    },
    // The Agent Ring, light reads: an agent's record (one call); a principal's ceiling and what it has bridged in (two, together).
    async ringAgent(a) { return { account: a, agent: plain((await needAt().agent(a)).decodedResult ?? null) } },
    async ringPrincipal(a) {
      needAt()
      const [c, b] = await Promise.all([energy.ceiling(a), energy.bridged(a)])
      return { account: a, ceiling: String(c.decodedResult), bridged: String(b.decodedResult) }
    },
    async balances(a) {
      const [b, k, t] = await Promise.all([token.balance(a), energy.consumer(a), at ? at.balance(a) : null])
      return { account: a, balance: String(b.decodedResult), consumer: plain(k.decodedResult ?? null),
               at: t ? String(t.decodedResult) : null }
    },
    async account(a) {
      const opt = (r) => r.decodedResult ?? null
      // the consumer read once; for a consumer, its three flags read together
      // the consumer and the credit line read together (older contracts have no credit lines)
      const [consumerR, lineR] = await Promise.all([energy.consumer(a), energy.line(a).catch(() => null)])
      const consumer = opt(consumerR)
      const zero = { decodedResult: 0n }
      const ring = at
        ? await Promise.all([at.balance(a), at.agent(a), energy.ceiling(a).catch(() => zero), energy.bridged(a).catch(() => zero)])
            .then(([b, g, c, br]) => ({ at: String(b.decodedResult), agent: plain(g.decodedResult ?? null),
                                        ceiling: String(c.decodedResult), bridged: String(br.decodedResult) }))
        : { at: null, agent: null, ceiling: null, bridged: null }
      const [blocked, restricted, household] = consumer
        ? (await Promise.all([energy.blocked(a), energy.restricted(a), energy.household(a)])).map((r) => r.decodedResult)
        : [null, null, null]
      return {
        account: a,
        balance: String((await token.balance(a)).decodedResult),
        allowed: (await token.allowed(a)).decodedResult,
        limits: plain(opt(await token.limits_of(a))),
        producer: plain(opt(await energy.producer(a))),
        consumer: plain(consumer),
        // C8: a household is never blocked (its supply is not stopped); restricted = no new credit and no bridging
        blocked, restricted, household,
        // the Agent Ring: AT held, and as a principal its ceiling and what it has bridged in (null without AgentToken)
        ...ring,
        // an interest-free credit line, if any: { kind, limit, drawn } (older contracts have none)
        line: plain(lineR ? opt(lineR) : null),
        held_by_gateway: keystore.has(a),
      }
    },
    link: (a, owner) => serviceCall(token, 'link', [a, owner], sys.registrar),
    disallow: (a) => serviceCall(token, 'disallow', [a], sys.registrar),
    setProducer: ({ account, meter, capacity_w, licence, active = true }) =>
      adminCall(energy, 'set_producer', [account, meter, BigInt(capacity_w), licence, active]),
    // The Agent Ring (registrar): an agent and its principal; a provider or contract that may hold AT.
    registerAgent: ({ account, principal, own_key = false }) => serviceCall(needAt(), 'register_agent', [account, principal, own_key === true], sys.registrar),
    allowAtHolder: ({ account, allowed = true }) => serviceCall(needAt(), 'allow_holder', [account, allowed !== false], sys.registrar),
    // Open an interest-free credit line or change its limit (the operator up to its cap, or the admin).
    setLine: ({ account, kind, limit }) => routineCall(energy, 'set_line', [account, kind, BigInt(limit)]),
    async setConsumer({ account, producer, meter, active = true, household }) {
      const r = await routineCall(energy, 'set_consumer', [account, producer, meter, active])
      if (household !== undefined) await routineCall(energy, 'set_household', [account, household === true])
      return r
    },

    // A meter's signed hourly reading. Checked here first, so a bad reading
    // costs nothing on the chain; the contract checks it again.
    async reading({ kind, account, hour, amount, signature }) {
      if (kind !== 'production' && kind !== 'consumption') throw new ChainError('BAD_KIND', 'kind is production or consumption', 400)
      const rec = kind === 'production' ? (await energy.producer(account)).decodedResult : (await energy.consumer(account)).decodedResult
      if (!rec) throw new ChainError(kind === 'production' ? 'UNKNOWN_PRODUCER' : 'UNKNOWN_CONSUMER')
      const sig = toBytes(signature, 64)
      if (!verify(blake2b(readingText(kind, account, hour, amount)), sig, rec.meter))
        throw new ChainError('BAD_METER_SIGNATURE', 'the reading is not signed by this account\'s meter')
      const fn = kind === 'production' ? 'report_production' : 'report_consumption'
      return serviceCall(energy, fn, [account, BigInt(hour), BigInt(amount), sig], sys.attester)
    },

    // -- The escrow for selling back (D18) ------------------------------------
    escrow: {
      async sale(ref) {
        const s = (await needEscrow().sale(ref)).decodedResult
        return s ? plain(s) : null
      },
      // Anyone may return AVER once the deadline has passed; the gateway does it with a system key.
      refundExpired(ref) { return serviceCall(needEscrow(), 'refund', [ref], sys.registrar) },
      // A dispute: the admin (2 of 3) decides.
      resolve({ ref, to }) {
        if (to !== 'producer' && to !== 'seller') throw new ChainError('BAD_RESOLUTION', 'to is producer or seller', 400)
        return adminCall(needEscrow(), to === 'producer' ? 'release' : 'refund', [ref])
      },
    },

    // -- AVERi (§7b): never mixed with AVER; separate contract and keys ------
    averi: {
      need() { if (!averi) throw new ChainError('AVERI_NOT_DEPLOYED', 'no AveriToken in this deployment', 503) },
      async status() {
        chain.averi.need()
        const [issued, retired] = (await averi.totals()).decodedResult
        const supply = (await averi.total_supply()).decodedResult
        return { averi_token: deployment.averi_token, supply: String(supply), issued: String(issued), retired: String(retired),
                 invariant_ok: supply === issued - retired }
      },
      async holding(investor, project) {
        chain.averi.need()
        return { investor, project, balance: String((await averi.balance(investor, project)).decodedResult),
                 allowed: (await averi.allowed(investor)).decodedResult, outstanding: String((await averi.outstanding(project)).decodedResult) }
      },
      setProject({ project, company, active = true }) { chain.averi.need(); return adminCall(averi, 'set_project', [project, company, active]) },
      allow(account) { chain.averi.need(); return serviceCall(averi, 'allow', [account], sys.registrar) },
      issue({ investor, project, amount, ref }) {
        chain.averi.need(); return serviceCall(averi, 'issue', [investor, project, BigInt(amount), ref || ''], sys.averi_issuer)
      },
      retire({ investor, project, amount, reason, ref }) {
        chain.averi.need(); return serviceCall(averi, 'retire', [investor, project, BigInt(amount), reason, ref || ''], sys.book_keeper)
      },
    },

    // An operation from an account: signed at once if the gateway holds its
    // key, else prepared for the company's wallet.
    async operation(op) {
      await freshChainTime()
      const mk = op.action?.startsWith('market_') ? await marketRing(op) : null
      // The account's own changes to what controls it (signed like any of its transactions).
      const own = ['recovery_contacts', 'recovery_cancel', 'key_change', 'firm_keys'].includes(op.action) ? await authOfAccount(op.from) : null
      const bytes20 = (x) => { if (!/^0x[0-9a-fA-F]{40}$/.test(x || '')) throw new ChainError('BAD_ETH_ADDRESS', 'Ethereum addresses are needed', 400); return getBytes(x) }
      const call = {
        recovery_contacts: () => [own.c, 'set_contacts', [(op.contacts || []).map(bytes20), BigInt(op.needed ?? 0)]],
        recovery_cancel: () => [own.c, 'cancel_recovery', []],
        key_change: () => [own.c, 'change_key', [bytes20(op.new_eth)]],
        firm_keys: () => [own.c, 'set_keys', [(op.keys || []).map(bytes20), BigInt(op.threshold ?? 1)]],
        transfer: () => [token, 'transfer', [op.to, BigInt(op.amount), op.ref || '']],
        settle: () => [energy, 'settle', [BigInt(op.amount), op.ref || '']],
        // Automatic settlement (P-2): the holder's standing instruction (its own transaction), and a household's choice
        // to let the rest come from its essential line (its own transaction too)
        autosettle_set: () => [token, 'set_autosettle', [BigInt(op.max_per_period)]],
        autosettle_line: () => [energy, 'set_autosettle_line', [op.use === true || op.use === 'true']],
        // Interest-free credit (TR-033 to TR-035): a household's settlement partly from its essential line (C4: it
        // signs the split), a firm's draw, and a repayment.
        settle_with_credit: () => [energy, 'settle_with_credit', [BigInt(op.from_balance), BigInt(op.from_credit), op.ref || '']],
        credit_draw: () => [energy, 'draw', [BigInt(op.amount), op.ref || '']],
        credit_repay: () => [energy, 'repay', [BigInt(op.amount), op.ref || '']],
        // The Agent Ring: a principal's ceiling, topping up its agent, AT brought back (by the holder or the
        // principal), AT payments and an agent's limits in AT.
        set_ceiling: () => [energy, 'set_ceiling', [BigInt(op.ceiling)]],
        bridge_in: () => [energy, 'bridge_in', [op.agent, BigInt(op.amount), op.ref || '']],
        bridge_out: () => [energy, 'bridge_out', [op.holder, BigInt(op.amount), op.ref || '']],
        at_transfer: () => [needAt(), 'transfer', [op.to, BigInt(op.amount), op.ref || '']],
        at_limits: () => [needAt(), 'set_limits', [op.account, BigInt(op.per_tx), BigInt(op.per_day), BigInt(op.per_period)]],
        set_limits: () => [token, 'set_limits', [op.account, BigInt(op.per_tx), BigInt(op.per_day), BigInt(op.per_period)]],
        // Selling back (D18): the seller's deposit into the escrow; its release (seller); its refund (producer declines).
        sell: () => [token, 'deposit_escrow', [op.to, BigInt(op.amount), op.ref || '']],
        escrow_release: () => [needEscrow(), 'release', [op.ref]],
        escrow_refund: () => [needEscrow(), 'refund', [op.ref]],
        // The marketplace (MarketEscrow, no admin): each step signed by the party's own wallet.
        // (mk: the deal's ring, its escrow and the token it is paid in)
        market_open: () => [mk.escrow, 'open', [op.ref, op.seller, op.relay ? { Some: [op.relay] } : { None: [] }, BigInt(op.price), BigInt(op.fee || 0), BigInt(op.lock_ms)]],
        market_pay: () => [mk.payToken, 'transfer_call', [mk.escrowAddress, BigInt(op.amount), op.ref]],
        market_approve: () => [mk.escrow, 'approve', [op.ref, op.outcome]],
        market_dispute: () => [mk.escrow, 'dispute', [op.ref]],
        market_settle: () => [mk.escrow, 'settle', [op.ref]],
        market_cancel: () => [mk.escrow, 'cancel', [op.ref]],
        // Metered compute sessions in AT (SessionEscrow, no admin): the agent opens and pays, the provider closes with
        // the agent's voucher, the agent reclaims abandoned ones (several at once) or cancels one never paid in.
        session_open: () => [needSessions(), 'open', [op.ref, op.provider, BigInt(op.max), BigInt(op.duration_ms), BigInt(op.grace_ms), BigInt(op.max_unvouchered || 0)]],
        session_pay: () => [needAt(), 'transfer_call', [deployment.session_escrow, BigInt(op.amount), op.ref]],
        session_close: () => [needSessions(), 'close', [op.ref, BigInt(op.total), Buffer.from(op.voucher, 'hex')]],
        session_reclaim: () => [needSessions(), 'reclaim', [op.refs]],
        session_cancel: () => [needSessions(), 'cancel', [op.ref]],
        // Offline payments (OfflinePurse, no admin): the owner opens its purse naming its wallet, sets AVER aside,
        // asks for it back and takes it after the notice; each its own signed transaction.
        purse_open: () => [needPurses(), 'open', [getBytes(op.eth)]],
        // Bulk payments (P-3): the payer prepares its batch, then funds it with exactly the total (its own transactions)
        bulk_prepare: () => [needBulk(), 'prepare', [op.id, (op.items || []).map((x) => [x.account, BigInt(x.amount)])]],
        bulk_fund: () => [token, 'transfer_call', [deployment.bulk_pay, BigInt(op.amount), op.id]],
        bulk_cancel: () => [needBulk(), 'cancel', [op.id]],
        purse_fund: () => [token, 'transfer_call', [deployment.offline_purse, BigInt(op.amount), op.ref || 'offline-purse']],
        purse_release_request: () => [needPurses(), 'release_request', [BigInt(op.amount)]],
        purse_release: () => [needPurses(), 'release', []],
      }[op.action]
      if (!call) throw new ChainError('BAD_ACTION', 'action is transfer, settle, settle_with_credit, credit_draw, credit_repay, set_limits, sell, escrow_release, escrow_refund or market_*', 400)
      const [c, fn, args] = call()
      const key = keystore.get(op.from)
      if (key) return { status: 'submitted', outcome: await serviceCall(c, fn, args, new MemoryAccount(key)) }
      const acct = await node.getAccountByPubkey(op.from).catch(() => null)
      if (acct?.kind === 'generalized') {
        const p = await prepareCompany(op.from, c, fn, args)
        // the wallet signs the text; the transaction and what the text's hash is made of let the phone check it first
        return { status: 'awaiting_signature', op: p.id, message: p.message, tx: p.tx, auth: p.auth, ...(p.needed ? { needed: p.needed, signers: p.keys } : {}) }
      }
      // An agent's own key: the exact bytes it signs, and the transaction it checks first.
      const p = await prepareOwn(op.from, c, fn, args)
      return { status: 'awaiting_signature', op: p.id, message: p.message, sign_bytes: p.sign_bytes, tx: p.tx }
    },
    // A ring's closed vote: the root of its ballot record (votes.mjs), anchored once on the chain by the registrar when
    // the deployment has a VoteAnchor. The ballots themselves never leave the Ledger.
    async sealVote({ ring, proposal, version, ballots }) {
      if (!Array.isArray(ballots) || ballots.some((t) => typeof t !== 'string')) throw new ChainError('BAD_BALLOTS', 'ballots: the ballot texts', 400)
      const r = voteRoot(ballots)
      if (!r || !voteAnchor) return { root: r, anchored: false }
      const outcome = await serviceCall(voteAnchor, 'anchor', [ring, proposal, BigInt(version), Buffer.from(r, 'hex')], sys.registrar)
      return { root: r, anchored: true, outcome }
    },
    async voteAnchorOf({ ring, proposal, version }) {
      if (!voteAnchor) throw new ChainError('NO_VOTE_ANCHOR', 'no VoteAnchor in this deployment', 503)
      const a = (await voteAnchor.root(ring, proposal, BigInt(version))).decodedResult
      if (!a) throw new ChainError('NOT_ANCHORED', 'no root for this vote', 404)
      return { ring, proposal, version: Number(version), root: Buffer.from(a.root).toString('hex'), at: Number(a.at) }
    },
    // x402 for AVERa (FVLLMP, 17 Dec 2026): this gateway is the facilitator. The agent signs an authorization it can
    // read; the chain checks it (AgentToken.transfer_with_authorization): the signature, the nonce once, the expiry,
    // the agent's registration and limits. /verify dry-runs it; /settle submits it (any account may; the registrar
    // pays the network fee). A settle whose answer is lost is settlement_unknown, never retried.
    x402: (() => {
      let network = null
      const net = async () => network ??= (await needAt().network()).decodedResult
      const reason = (e) => (e instanceof ChainError ? e.code : 'unexpected').toLowerCase()
      const parse = async (b) => {
        const req = b?.paymentRequirements ?? {}, pay = b?.paymentPayload ?? {}
        const { authorization: a, signature } = pay.payload ?? {}
        const n = await net()
        const fail = (r) => ({ error: r, payer: a?.from ?? null })
        if (!a || typeof signature !== 'string') return fail('invalid_payload')
        if (req.scheme !== 'exact' || req.network !== n || req.asset !== 'AVERa') return fail('unsupported_requirement')
        if (a.network !== n || a.asset !== 'AVERa' || a.to !== req.payTo || a.amount !== String(req.amount)) return fail('requirement_mismatch')
        if (!/^[0-9]+$/.test(a.amount ?? '') || !/^[0-9]+$/.test(a.validBefore ?? '')) return fail('invalid_payload')
        const sig = Buffer.from(signature, 'base64url')
        if (sig.length !== 64) return fail('invalid_signature')
        return { a, args: [a.from, a.to, BigInt(a.amount), a.reference ?? '', BigInt(a.validBefore), a.nonce, sig] }
      }
      return {
        async supported() {
          return { kinds: [{ x402Version: 2, scheme: 'exact', network: await net() }], extensions: [], signers: {},
                   asset: 'AVERa', decimals: 6 }
        },
        async verify(b) {
          const p = await parse(b)
          if (p.error) return { isValid: false, invalidReason: p.error, payer: p.payer }
          try {
            await needAt().transfer_with_authorization(...p.args, { callStatic: true, onAccount: sys.registrar })
            return { isValid: true, payer: p.a.from }
          } catch (e) { return { isValid: false, invalidReason: reason(contractError(e)), payer: p.a.from } }
        },
        async settle(b) {
          const p = await parse(b)
          const n = await net()
          if (p.error) return { success: false, errorReason: p.error, transaction: '', network: n, payer: p.payer }
          try {
            const r = await serviceCall(needAt(), 'transfer_with_authorization', p.args, sys.registrar)
            if (r.status === 'pending') return { success: false, errorReason: 'settlement_pending', transaction: r.hash, network: n, payer: p.a.from }
            return { success: true, transaction: r.hash, network: n, payer: p.a.from }
          } catch (e) {
            if (e instanceof ChainError) return { success: false, errorReason: reason(e), transaction: '', network: n, payer: p.a.from }
            return { success: false, errorReason: 'settlement_unknown', transaction: '', network: n, payer: p.a.from }
          }
        },
      }
    })(),
    // An offline purse, with a statement the owner's phone carries offline: signed by the registrar's key, dated, so a
    // payee can judge a note and how old the figure is. It says what is needed to judge a note, and nothing more.
    async purseOf(owner) {
      const p = (await needPurses().purse(owner)).decodedResult
      if (!p) throw new ChainError('NO_PURSE', 'no offline purse for this account', 404)
      // as_of_height: the chain's top when signed, which anyone can check against the chain later; as_of_ms is the
      // platform's clock, for a person to read, not to rely on
      const asOf = Date.now()
      const height = (await node.getStatus()).topBlockHeight
      const statement = `AVER purse|${deployment.offline_purse}|${owner}|${p.balance}|${height}|${asOf}|${deployment.network_id}`
      // purse: the contract (ct_) and the form a note names it in (ak_, the same key)
      // eth: the wallet whose notes this purse pays (set when it was opened). A recovery moves the account's key but
      // not this, so a phone compares it with its own wallet before signing notes.
      const eth = typeof p.eth === 'string' ? (p.eth.startsWith('0x') ? p.eth : `0x${p.eth}`).toLowerCase() : hexlify(p.eth).toLowerCase()
      return { owner, purse: deployment.offline_purse, purse_account: encode(decode(deployment.offline_purse), Encoding.AccountAddress),
               eth, balance: String(p.balance), release_at: Number(p.release_at) || null, release_amount: String(p.release_amount),
               notice_ms: Number((await purses.notice_ms()).decodedResult),
               certificate: { statement, as_of_height: height, as_of_ms: asOf, signer: sys.registrar.address, signature: Buffer.from(await sys.registrar.unsafeSign(blake2b(statement))).toString('hex') } }
    },
    // A payment note, redeemed: anyone may submit it; the platform pays the network fee (no fee to anyone).
    async redeemNote({ owner, device, seq, payee, amount, issued_at, signature }) {
      if (!/^(0x)?[0-9a-fA-F]{130}$/.test(signature || '')) throw new ChainError('BAD_SIGNATURE', 'signature: the wallet\'s 65 bytes, hex', 400)
      const whole = (v) => (typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^[0-9]+$/.test(v))
      for (const [k, v] of Object.entries({ seq, amount, issued_at }))
        if (!whole(v)) throw new ChainError('BAD_NOTE', `${k} must be a whole number in decimal${k === 'issued_at' ? ' (milliseconds since 1970, as signed)' : ''}`, 400)
      return serviceCall(needPurses(), 'redeem', [owner, String(device), BigInt(seq), payee, BigInt(amount), BigInt(issued_at),
                                                   getBytes(signature.startsWith('0x') ? signature : `0x${signature}`)], sys.registrar)
    },
    async isRedeemed({ owner, device, seq, notes }) {
      // Several of one owner's notes at once ({owner, notes: [{device, seq}]}, up to 200), as the chain holds them, so
      // a phone can drop the ones already redeemed (by anyone, through us or straight on the chain) from its list.
      if (Array.isArray(notes)) {
        if (notes.length > 200) throw new ChainError('TOO_MANY_NOTES', 'at most 200 notes per call', 400)
        const ok = (n) => n && typeof n.device === 'string' && n.device.length > 0 && n.device.length <= 64 && Number.isSafeInteger(Number(n.seq)) && Number(n.seq) >= 1
        if (!notes.every(ok)) throw new ChainError('BAD_NOTE', 'each note is {device, seq}: device 1–64 characters, seq a whole number from 1', 400)
        const redeemed = [], outstanding = []
        for (let i = 0; i < notes.length; i += 20) {
          const part = notes.slice(i, i + 20)
          const r = await Promise.all(part.map((n) => needPurses().is_redeemed(owner, n.device, BigInt(n.seq))))
          part.forEach((n, j) => (r[j].decodedResult ? redeemed : outstanding).push({ device: n.device, seq: Number(n.seq) }))
        }
        return { owner, redeemed, outstanding }
      }
      return { owner, device, seq: Number(seq), redeemed: (await needPurses().is_redeemed(owner, String(device), BigInt(seq))).decodedResult }
    },
    // A metered session, as the chain holds it.
    async session(ref) {
      const s = (await needSessions().session(ref)).decodedResult
      if (!s) throw new ChainError('NO_SUCH_SESSION', 'no such session', 404)
      return { ref, agent: s.agent, provider: s.provider, max: String(s.max), until: Number(s.until), grace: Number(s.grace),
               max_unvouchered: String(s.max_unvouchered), total: String(s.total), state: s.state }
    },
    // A voucher for an agent whose key this gateway holds: its signature over the session's running total. An
    // own-key agent signs its vouchers itself and never asks here.
    async sessionVoucher({ account, ref, total }) {
      const key = keystore.get(account)
      if (!key) throw new ChainError('NOT_HELD_HERE', 'this agent signs its own vouchers', 409)
      const text = (await needSessions().voucher_text(ref, BigInt(total))).decodedResult
      return { ref, total: String(total), text, voucher: Buffer.from(await new MemoryAccount(key).unsafeSign(blake2b(text))).toString('hex') }
    },
    // A marketplace deal, as the chain holds it.
    async marketDeal(ref) {
      const at = marketAt ? (await marketAt.deal(ref)).decodedResult : null
      const d = at ?? (await needMarket().deal(ref)).decodedResult
      if (!d) throw new ChainError('NO_SUCH_DEAL', 'no such deal', 404)
      const ring = at ? 'AVERa' : 'AVER'
      // option(address): the SDK gives the address itself (or undefined); older forms { Some: [a] }.
      const relay = typeof d.relay === 'string' ? d.relay : (d.relay?.Some?.[0] ?? null)
      return { ref, ring, buyer: d.buyer, seller: d.seller, relay, price: String(d.price), fee: String(d.fee), state: d.state, paid: d.paid, bonded: d.bonded,
               lock_until: Number(d.lock_until) || null, disputed: d.disputed, dispute_until: Number(d.dispute_until) || null,
               release_by: Array.from(d.release_by?.keys?.() ?? Object.keys(d.release_by ?? {})), refund_by: Array.from(d.refund_by?.keys?.() ?? Object.keys(d.refund_by ?? {})) }
    },
    async sign(id, signature) {
      const op = pending.get(id)
      if (!op || op.status !== 'awaiting_signature') throw new ChainError('NO_SUCH_OPERATION', 'no operation is waiting for this signature', 404)
      if (op.own ? !/^[0-9a-f]{128}$/.test(signature || '') : !/^0x[0-9a-fA-F]{130}$/.test(signature || ''))
        throw new ChainError('BAD_SIGNATURE_FORMAT', op.own ? 'a 64-byte hex Ed25519 signature is needed' : 'a 65-byte hex signature is needed', 400)
      if (op.kind === 'firm') {          // one member's signature; submitted once enough members have signed
        let who
        try { who = verifyMessage(op.message, signature).toLowerCase() } catch { who = null }
        if (!who || !op.keys.includes(who)) throw new ChainError('NOT_A_SIGNER', 'this wallet is not one of the account\'s signers', 403)
        op.sigs.set(who, signature)
        if (op.sigs.size < op.needed) return { op: id, status: 'awaiting_signature', signatures: op.sigs.size, needed: op.needed }
        clearTimeout(op.timer)
        op.provide([...op.sigs.values()])
      } else {
        clearTimeout(op.timer)
        op.provide(signature)
      }
      await op.result
      return chain.opStatus(id)
    },
    cancel(id) {
      const op = pending.get(id)
      if (op?.status === 'awaiting_signature') { clearTimeout(op.timer); op.status = 'cancelled'; op.cancel(new Error('cancelled')) }
      return chain.opStatus(id)
    },
    opStatus(id) {
      const op = pending.get(id)
      if (!op) throw new ChainError('NO_SUCH_OPERATION', 'unknown operation', 404)
      return { op: id, status: op.status, error: op.error, detail: op.detail, outcome: op.outcome }
    },
  }
  return chain
}

// Keys of service accounts, mode 600; never logged, never returned.
class Keystore {
  constructor(path) { this.path = path; this.keys = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path)) : {} }
  put(a, k) { this.keys[a] = k; fs.writeFileSync(this.path, JSON.stringify(this.keys), { mode: 0o600 }) }
  get(a) { return this.keys[a] }
  has(a) { return a in this.keys }
}

function toBytes(v, n) {
  const b = typeof v === 'string' && v.startsWith('sg_') ? decode(v) : Buffer.from(String(v).replace(/^0x/, ''), 'hex')
  if (b.length !== n) throw new ChainError('BAD_SIGNATURE_FORMAT', `a ${n}-byte signature is needed`, 400)
  return b
}
function plain(v) {
  if (typeof v === 'bigint') return String(v)
  if (Array.isArray(v)) return v.map(plain)
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
  return v
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export { encode, decode, Encoding }
