// The multisig admin's operations in three steps, so that no machine ever holds more than one signer's key (D6:
// each key is held by one named person). The key-admin tools do everything in one go; on a chain whose admin is the
// MultisigAuth account (live Averato Chain) a tool instead
//   1. prepare: the operator (registrar key) deploys what needs no admin, and writes a PLAN: the admin account's
//      transactions, built in full and not sent, each with the hash its signers sign (Auth.tx_hash);
//   2. sign: each signer, on their own machine with only their own key, reviews the plan as it is decoded from the
//      transactions themselves (not from the plan's descriptions) and signs every hash:
//        AVER_NODE_URL=… node tools/multisig.mjs show <plan.json>
//        AVER_NODE_URL=… AVER_SIGNER_KEY_FILE=<file with sk_…> node tools/multisig.mjs sign <plan.json> > <name>.sigs.json
//   0. keygen: each signer makes their key on their own machine: node tools/multisig.mjs keygen <key file>
//      (prints only the public address);
//   3. submit: the operator collects the signature files and the tool submits the transactions in order, each with
//      `threshold' valid signatures, then checks the outcome before writing deployment.json.
// A signer's node is only read (network id, gas price parameters); the hash binds the network, the transaction, its
// fee and gas price. MultisigAuth's nonce is not signed: submit takes the current one, so a plan does not go stale
// by waiting, and its transactions have no time-to-live. Submitting is resumable: what was included is recorded in
// <plan>.progress.json and not sent again.
import fs from 'node:fs'
import crypto from 'node:crypto'
import { AccountGeneralized, MemoryAccount, Contract, CompilerHttp, Node, buildAuthTxHash, buildTxAsync, buildTx, buildTxHash,
         unpackTx, Tag, decode, verify, MIN_GAS_PRICE } from '@aeternity/aepp-sdk'
import { contractSource } from '../src/contracts.mjs'

export const FEE = 10n ** 16n          // the meta transaction's fee, as the gateway's admin calls
export const GAS = 200000n             // each inner call's gas limit: fixed, since a plan's later calls cannot be dry-run
                                       // before the earlier ones are on chain
const src = (n) => contractSource(n)
const json = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? String(v) : v), 1)
// A call's arguments as stored in a plan: integers tagged, so they are not mistaken for strings when re-encoded.
const argsOut = (args) => JSON.parse(JSON.stringify(args, (_, v) => (typeof v === 'bigint' ? { int: String(v) } : v)))
const argsIn = (args) => JSON.parse(JSON.stringify(args), (_, v) => (v && typeof v === 'object' && !Array.isArray(v) &&
                                                                     Object.keys(v).length === 1 && typeof v.int === 'string' ? BigInt(v.int) : v))
const shown = (args) => JSON.stringify(args, (_, v) => (v && typeof v === 'object' && typeof v.int === 'string' ? Number(v.int) <= Number.MAX_SAFE_INTEGER ? Number(v.int) : v.int : v))

// A plan's id: what signers sign is bound to these exact transactions.
export const planId = (calls) => crypto.createHash('sha256').update(calls.map((c) => c.tx).join('\n')).digest('hex')

// The admin account's transaction for c[fn](...args), built and not sent.
export async function planCall(c, name, fn, args, ga, onNode, note) {
  let tx = null
  await c[fn](...args, {
    onAccount: new AccountGeneralized(ga), gasLimit: GAS,
    authData: async (t) => { tx = t; throw new Error('planned, not sent') },
  }).catch((e) => { if (tx == null) throw e })
  const hash = await buildAuthTxHash(tx, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode })
  return { contract: name, address: c.$options.address, fn, args: argsOut(args), note, tx,
           fee: String(FEE), gas_price: String(MIN_GAS_PRICE), auth_hash: Buffer.from(hash).toString('hex') }
}

export function writePlan(file, { network_id, ga, auth_contract, purpose, calls, state }) {
  const plan = { format: 'averato.multisig-plan/1', purpose, network_id, ga, auth_contract, created: new Date().toISOString(),
                 id: planId(calls), calls, state }
  fs.writeFileSync(file, json(plan) + '\n', { mode: 0o644 })
  return plan
}

// What a call does, checked against its transaction: the caller is the admin account, the contract is the one named,
// and the call data is exactly the plan's function and arguments encoded with the contract's own source (so what is
// shown is what is signed). The hash is computed here, not taken from the plan. Throws on any difference.
export async function decodeCall(plan, call, onCompiler, onNode) {
  const t = unpackTx(call.tx, Tag.ContractCallTx)
  if (t.callerId !== plan.ga) throw new Error(`call ${call.fn}: the caller is ${t.callerId}, not the admin account ${plan.ga}`)
  if (t.contractId !== call.address) throw new Error(`call ${call.fn}: the contract is ${t.contractId}, not ${call.address}`)
  const name = call.contract.replace(/At$/, '')
  const c = await Contract.initialize({ onCompiler, onNode, sourceCode: src(name), address: t.contractId })
  if (c._calldata.encode(name, call.fn, argsIn(call.args)) !== t.callData)
    throw new Error(`call ${call.fn}: the transaction's call data is not ${name}.${call.fn}${shown(call.args)}`)
  const hash = Buffer.from(await buildAuthTxHash(call.tx, { fee: BigInt(call.fee), gasPrice: BigInt(call.gas_price), onNode })).toString('hex')
  if (hash !== call.auth_hash) throw new Error(`call ${call.fn}: its hash is not the one in the plan`)
  return { contract: name, address: t.contractId, fn: call.fn, args: shown(call.args), hash }
}

async function open(plan) {
  const onNode = new Node(process.env.AVER_NODE_URL || 'http://127.0.0.1:3013')
  const onCompiler = new CompilerHttp(process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080')
  const { networkId } = await onNode.getStatus()
  if (networkId !== plan.network_id) throw new Error(`the node is on ${networkId}, the plan is for ${plan.network_id}`)
  if (planId(plan.calls) !== plan.id) throw new Error('the plan\'s id does not match its transactions')
  return { onNode, onCompiler }
}

// Collect the signatures for each call from signature files: only valid ones by the account's current keys count.
export async function signatures(plan, files, ms) {
  const keys = (await ms.keys()).decodedResult, threshold = Number((await ms.threshold()).decodedResult)
  const per = plan.calls.map(() => new Map())
  for (const f of files) {
    const s = JSON.parse(fs.readFileSync(f))
    if (s.plan !== plan.id) throw new Error(`${f} signs another plan (${s.plan})`)
    if (!keys.includes(s.signer)) throw new Error(`${f}: ${s.signer} is not one of the admin account's keys`)
    s.sigs.forEach((sig, i) => {
      const ok = verify(Buffer.from(plan.calls[i].auth_hash, 'hex'), Buffer.from(sig, 'hex'), s.signer)
      if (!ok) throw new Error(`${f}: signature ${i} (${plan.calls[i].fn}) is not valid`)
      per[i].set(s.signer, Buffer.from(sig, 'hex'))
    })
  }
  per.forEach((m, i) => { if (m.size < threshold) throw new Error(`call ${i} (${plan.calls[i].fn}): ${m.size} of ${threshold} signatures`) })
  return per.map((m) => [...m.entries()].slice(0, threshold))
}

// Submit the plan's calls in order (skipping those already included), each as a meta transaction of the admin
// account authorized with its signatures; stops at the first that fails.
export async function submit(planFile, sigFiles, { sdk, onNode, ensureFunded = async () => {} }) {
  const plan = JSON.parse(fs.readFileSync(planFile))
  if (planId(plan.calls) !== plan.id) throw new Error('the plan\'s id does not match its transactions')
  const progressFile = planFile.replace(/\.json$/, '') + '.progress.json'
  const progress = fs.existsSync(progressFile) ? JSON.parse(fs.readFileSync(progressFile)) : { plan: plan.id, included: [] }
  if (progress.plan !== plan.id) throw new Error(`${progressFile} is for another plan`)
  const ms = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MultisigAuth'), address: plan.auth_contract })
  const sigs = await signatures(plan, sigFiles, ms)
  for (let i = progress.included.length; i < plan.calls.length; i++) {
    const call = plan.calls[i]
    await ensureFunded(plan.ga)
    const n = (await ms.next_nonce()).decodedResult
    const authData = ms._calldata.encode('MultisigAuth', 'authorize', [n, sigs[i]])
    const meta = await buildTxAsync({ tag: Tag.GaMetaTx, tx: { tag: Tag.SignedTx, encodedTx: decode(call.tx), signatures: [] },
                                      gaId: plan.ga, authData, fee: BigInt(call.fee), gasPrice: BigInt(call.gas_price), onNode })
    const signed = buildTx({ tag: Tag.SignedTx, encodedTx: decode(meta), signatures: [] })
    const hash = buildTxHash(signed)
    await onNode.postTransaction({ tx: signed })
    let t
    for (let k = 0; k < 120; k++) {
      t = await onNode.getTransactionByHash(hash).catch(() => null)
      if (t && t.blockHeight > 0) break
      await new Promise((r) => setTimeout(r, 1000))
    }
    if (!(t && t.blockHeight > 0)) throw new Error(`call ${i} (${call.fn}): ${hash} not included in 2 minutes`)
    const info = await onNode.getTransactionInfoByHash(hash)
    const inner = info.gaInfo?.innerObject?.callInfo ?? info.callInfo
    if (info.gaInfo?.returnType !== 'ok' || inner?.returnType !== 'ok')
      throw new Error(`call ${i} (${call.fn}) failed: ${json(info).slice(0, 400)}`)
    progress.included.push({ i, fn: call.fn, hash, height: t.blockHeight })
    fs.writeFileSync(progressFile, json(progress) + '\n', { mode: 0o644 })
    console.log(`${i + 1}/${plan.calls.length} ${call.contract}.${call.fn}: ${hash}`)
  }
  return plan
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv[2] === 'keygen') {
  // A signer's key, made on the signer's own machine: the secret goes only into <file> (mode 0600, never overwritten);
  // only the public address is printed, to give to whoever rotates the admin's keys.
  const file = process.argv[3] ?? (() => { throw new Error('usage: node tools/multisig.mjs keygen <key file>') })()
  if (fs.existsSync(file)) throw new Error(`${file} exists: not overwritten`)
  const k = MemoryAccount.generate()
  fs.writeFileSync(file, k.secretKey + '\n', { mode: 0o600, flag: 'wx' })
  console.log(`Signer key written to ${file} (keep it offline; back it up).\nPublic address: ${k.address}`)
  process.exit(0)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, planFile] = process.argv.slice(2)
  const plan = JSON.parse(fs.readFileSync(planFile ?? (() => { throw new Error('a plan file is needed') })()))
  const { onNode, onCompiler } = await open(plan)
  const calls = []
  for (const c of plan.calls) calls.push(await decodeCall(plan, c, onCompiler, onNode))
  if (cmd === 'show') {
    console.log(`Plan ${plan.id}\n${plan.purpose}\nNetwork ${plan.network_id}; admin account ${plan.ga}; ${calls.length} transactions:`)
    calls.forEach((d, i) => console.log(`${String(i + 1).padStart(3)}. ${d.contract}.${d.fn}${d.args.replace(/^\[|\]$/g, (m) => (m === '[' ? '(' : ')'))}  at ${d.address}` +
                                        (plan.calls[i].note ? `\n     ${plan.calls[i].note}` : '')))
  } else if (cmd === 'sign') {
    const key = fs.readFileSync(process.env.AVER_SIGNER_KEY_FILE ?? (() => { throw new Error('AVER_SIGNER_KEY_FILE is needed') })(), 'utf8').trim()
    const k = new MemoryAccount(key)
    const sigs = []
    for (const d of calls) sigs.push(Buffer.from(await k.unsafeSign(Buffer.from(d.hash, 'hex'))).toString('hex'))
    console.log(json({ format: 'averato.multisig-sigs/1', plan: plan.id, signer: k.address, signed_at: new Date().toISOString(), sigs }))
  } else throw new Error('commands: show <plan>, sign <plan>')
}
