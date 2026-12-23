// Vectors for an agent that signs its own chain transactions (Messenger protocol 2.3
// §9.3): the six MarketEscrow steps as prepared Aeternity contract calls, with the
// exact bytes to sign (network_id || BLAKE2b-256(rlp tx)), a signature by a TEST-ONLY
// key, and the decoded fields the agent must check before signing. Plus transactions
// it must refuse. Needs the Sophia compiler (AVER_COMPILER_URL, default 127.0.0.1:3080).
//   node tools/market-tx-vectors.mjs > market-tx-vectors-v1.json
import fs from 'node:fs'
import crypto from 'node:crypto'
import nacl from 'tweetnacl'
import { CompilerHttp, buildTx, unpackTx, Tag, encode, decode, Encoding, hash as blake2b, verify } from '@aeternity/aepp-sdk'
import { AciContractCallEncoder } from '@aeternity/aepp-calldata'
import { contractSource } from '../src/contracts.mjs'

const compiler = new CompilerHttp(process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080')
const src = (n) => contractSource(n)
const aciOf = async (n) => compiler.generateAciBySourceCode(src(n))          // the compiler's list: namespaces, interfaces, the contract
const NETWORK = 'ae_dev'
const seed = (label) => crypto.createHash('sha256').update(`apm market tx fixture|${label}`).digest()
const kp = (label) => nacl.sign.keyPair.fromSeed(seed(label))
const ak = (k) => encode(k.publicKey, Encoding.AccountAddress)
const AGENT = kp('agent chain key'), SELLER = kp('seller'), RELAY = kp('relay')
// Fixed, made-up contract ids (32 bytes from SHA-256 of a label): the agent pins the real ones.
const ct = (label) => encode(crypto.createHash('sha256').update(label).digest(), Encoding.ContractAddress)
const MARKET = ct('test MarketEscrow'), TOKEN = ct('test AverToken'), OTHER = ct('some other contract')
const REF = '0123456789abcdef0123456789abcdef'

const aciMarket = await aciOf('MarketEscrow'), aciToken = await aciOf('AverToken')
const ENC = { MarketEscrow: new AciContractCallEncoder(aciMarket), AverToken: new AciContractCallEncoder(aciToken) }

function call(contract, name, fn, args, nonce) {
  const enc = ENC[name]
  const callData = enc.encodeCall(name, fn, args)
  const tx = buildTx({ tag: Tag.ContractCallTx, callerId: ak(AGENT), contractId: contract, nonce, abiVersion: 3, amount: 0n,
                       gasLimit: 50000n, gasPrice: 1000000000n, fee: 200000000000000n, callData })
  const bytes = Buffer.concat([Buffer.from(NETWORK), Buffer.from(blake2b(decode(tx)))])
  const sig = nacl.sign.detached(bytes, AGENT.secretKey)
  if (!verify(bytes, sig, ak(AGENT))) throw new Error('self-check')
  const u = unpackTx(tx, Tag.ContractCallTx)
  const back = enc.decodeCall(name, fn, u.callData)
  return { tx, sign_bytes: bytes.toString('hex'), signature: Buffer.from(sig).toString('hex'),
           signed_tx: buildTx({ tag: Tag.SignedTx, encodedTx: decode(tx), signatures: [sig] }),
           decoded: { caller: u.callerId, contract: u.contractId, nonce: u.nonce, amount: String(u.amount), fee: String(u.fee), gas_limit: u.gasLimit,
                      gas_price: String(u.gasPrice), abi_version: u.abiVersion, function: fn,
                      args: JSON.parse(JSON.stringify(back, (k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Map ? Object.fromEntries(v) : v))) } }
}

const steps = [
  { step: 'open', ...call(MARKET, 'MarketEscrow', 'open', [REF, ak(SELLER), ak(RELAY), 7500000n, 375000n, 1209600000n], 1) },
  { step: 'pay', ...call(TOKEN, 'AverToken', 'transfer_call', [MARKET, 7500000n, REF], 2) },
  { step: 'approve', ...call(MARKET, 'MarketEscrow', 'approve', [REF, 'release'], 3) },
  { step: 'dispute', ...call(MARKET, 'MarketEscrow', 'dispute', [REF], 4) },
  { step: 'settle', ...call(MARKET, 'MarketEscrow', 'settle', [REF], 5) },
  { step: 'cancel', ...call(MARKET, 'MarketEscrow', 'cancel', [REF], 6) },
]
const refuse = [
  { why: 'pays a contract other than the pinned MarketEscrow', asked: { step: 'pay', ref: REF, amount: '7500000' }, ...call(TOKEN, 'AverToken', 'transfer_call', [OTHER, 7500000n, REF], 2) },
  { why: 'a plain transfer to someone, not the step asked for', asked: { step: 'pay', ref: REF, amount: '7500000' }, ...call(TOKEN, 'AverToken', 'transfer', [ak(SELLER), 7500000n, REF], 2) },
  { why: 'approves refund where the agent asked to release', asked: { step: 'approve', ref: REF, outcome: 'release' }, ...call(MARKET, 'MarketEscrow', 'approve', [REF, 'refund'], 3) },
  { why: 'another deal\'s ref', asked: { step: 'dispute', ref: REF }, ...call(MARKET, 'MarketEscrow', 'dispute', ['ffffffffffffffffffffffffffffffff'], 4) },
  { why: 'pays more than the deal\'s price', asked: { step: 'pay', ref: REF, amount: '7500000' }, ...call(TOKEN, 'AverToken', 'transfer_call', [MARKET, 75000000n, REF], 2) },
]
// One whose sign_bytes are for another network: the agent recomputes them and refuses.
const wrongNet = { ...steps[2], why: 'sign_bytes for another network (ae_mainnet)', asked: { step: 'approve', ref: REF, outcome: 'release' } }
wrongNet.sign_bytes = Buffer.concat([Buffer.from('ae_mainnet'), Buffer.from(blake2b(decode(wrongNet.tx)))]).toString('hex')
refuse.push(wrongNet)

console.log(JSON.stringify({
  format: 'averato-market-tx-vectors/1', warning: 'TEST-ONLY keys from public seeds; made-up contract ids. Never use them.',
  network_id: NETWORK,
  sign_bytes_rule: 'UTF-8(network_id) || BLAKE2b-256(the RLP of the transaction, i.e. decode(tx_…))',
  keys_from_seeds: 'Ed25519 seed = SHA-256("apm market tx fixture|<label>"); labels: agent chain key, seller, relay',
  agent_account: ak(AGENT), seller_account: ak(SELLER), relay_account: ak(RELAY),
  pinned: { market_escrow: MARKET, aver_token: TOKEN },
  deal: { ref: REF, price: '7500000', fee: '375000', lock_ms: '1209600000' },
  checks: ['caller is the agent\'s own account', 'contract is the pinned MarketEscrow, or the pinned AverToken for pay', 'amount is 0',
           'the function is the step\'s; the arguments are the deal\'s (ref, accounts, price, fee, lock_ms, outcome)', 'sign_bytes recomputed from tx and the pinned network_id'],
  sign: steps, refuse,
}, null, 1))
