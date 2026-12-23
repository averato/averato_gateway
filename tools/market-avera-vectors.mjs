// Vectors for the market steps of a deal in the Agent Ring (market formats v0.4, ring "AVERa"): the six steps as
// prepared contract calls to the pinned market_escrow_at and agent_token, with the exact bytes to sign and a signature
// by a TEST-ONLY key, plus the misroutes an agent must refuse. AverToken and AgentToken share function ids, so a pay
// to the wrong ring differs only by the contract's address.
//   node tools/market-avera-vectors.mjs > ../../averato_pq/vectors/market-avera-v1.json
import fs from 'node:fs'
import crypto from 'node:crypto'
import nacl from 'tweetnacl'
import { CompilerHttp, buildTx, Tag, encode, decode, Encoding, hash as blake2b, verify } from '@aeternity/aepp-sdk'
import { AciContractCallEncoder } from '@aeternity/aepp-calldata'
import { contractSource } from '../src/contracts.mjs'

const compiler = new CompilerHttp(process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080')
const src = (n) => contractSource(n)
const NETWORK = 'ae_dev'
const kp = (label) => nacl.sign.keyPair.fromSeed(crypto.createHash('sha256').update(`apm market tx fixture|${label}`).digest())
const ak = (k) => encode(k.publicKey, Encoding.AccountAddress)
const AGENT = kp('agent chain key'), SELLER = kp('seller')
const ct = (label) => encode(crypto.createHash('sha256').update(label).digest(), Encoding.ContractAddress)
const MARKET = ct('test MarketEscrow'), TOKEN = ct('test AverToken'), MARKET_AT = ct('test MarketEscrow AVERa'), TOKEN_AT = ct('test AgentToken')
const REF = '0123456789abcdef0123456789abcdef'
const ENC = { MarketEscrow: new AciContractCallEncoder(await compiler.generateAciBySourceCode(src('MarketEscrow'))),
              AgentToken: new AciContractCallEncoder(await compiler.generateAciBySourceCode(src('AgentToken'))) }

function call(contract, name, fn, args, nonce) {
  const callData = ENC[name].encodeCall(name, fn, args)
  const tx = buildTx({ tag: Tag.ContractCallTx, callerId: ak(AGENT), contractId: contract, nonce, abiVersion: 3, amount: 0n,
                       gasLimit: 50000n, gasPrice: 1000000000n, fee: 200000000000000n, callData })
  const bytes = Buffer.concat([Buffer.from(NETWORK), Buffer.from(blake2b(decode(tx)))])
  const sig = nacl.sign.detached(bytes, AGENT.secretKey)
  if (!verify(bytes, sig, ak(AGENT))) throw new Error('self-check')
  return { tx, sign_bytes: bytes.toString('hex'), signature: Buffer.from(sig).toString('hex') }
}
const deal = { ref: REF, price: '7500000', fee: '0', lock_ms: '1209600000' }
const asked = (step, extra = {}) => ({ step, ref: REF, ring: 'AVERa', ...extra })
console.log(JSON.stringify({
  format: 'averato-market-avera-vectors/1',
  warning: 'TEST-ONLY keys (SHA-256 of "apm market tx fixture|<label>"). Never use them.',
  network_id: NETWORK, agent_account: ak(AGENT), seller_account: ak(SELLER),
  pinned: { market_escrow: MARKET, aver_token: TOKEN, market_escrow_at: MARKET_AT, agent_token: TOKEN_AT }, deal,
  sign: [
    { asked: asked('open', { seller_account: ak(SELLER), relay_account: null, price: deal.price, fee: '0', lock_ms: deal.lock_ms }),
      ...call(MARKET_AT, 'MarketEscrow', 'open', [REF, ak(SELLER), undefined, 7500000n, 0n, 1209600000n], 1) },
    { asked: asked('pay', { amount: deal.price }), ...call(TOKEN_AT, 'AgentToken', 'transfer_call', [MARKET_AT, 7500000n, REF], 2) },
    { asked: asked('approve', { outcome: 'release' }), ...call(MARKET_AT, 'MarketEscrow', 'approve', [REF, 'release'], 3) },
    { asked: asked('dispute'), ...call(MARKET_AT, 'MarketEscrow', 'dispute', [REF], 4) },
    { asked: asked('settle'), ...call(MARKET_AT, 'MarketEscrow', 'settle', [REF], 5) },
    { asked: asked('cancel'), ...call(MARKET_AT, 'MarketEscrow', 'cancel', [REF], 6) },
  ],
  refuse: [
    { why: 'an AVERa deal paid with AverToken (same function id, the AVER ring)', asked: asked('pay', { amount: deal.price }),
      ...call(TOKEN, 'AgentToken', 'transfer_call', [MARKET_AT, 7500000n, REF], 2) },
    { why: 'AVERa paid into the AVER escrow', asked: asked('pay', { amount: deal.price }),
      ...call(TOKEN_AT, 'AgentToken', 'transfer_call', [MARKET, 7500000n, REF], 2) },
    { why: 'an AVERa deal opened in the AVER escrow', asked: asked('open', { seller_account: ak(SELLER), relay_account: null, price: deal.price, fee: '0', lock_ms: deal.lock_ms }),
      ...call(MARKET, 'MarketEscrow', 'open', [REF, ak(SELLER), undefined, 7500000n, 0n, 1209600000n], 1) },
    { why: 'an AVER deal (no ring) approved in the AVERa escrow', asked: { step: 'approve', ref: REF, outcome: 'release' },
      ...call(MARKET_AT, 'MarketEscrow', 'approve', [REF, 'release'], 3) },
  ],
}, null, 1))
