// Vectors for the bridge-out step an own-key agent signs (FVLLMP eagent #128; AGENT_PEER_PROTOCOL §9.3):
// EnergyMint.bridge_out(holder, amount, ref) as a prepared contract call, the exact bytes to sign (network_id ||
// BLAKE2b-256(rlp tx)) and a signature by a TEST-ONLY key, plus transactions to refuse. `ref` is the Ledger's label
// for the operation (its id, a lowercase UUID): it moves nothing, and the agent checks only its shape.
//   node tools/bridge-out-vectors.mjs > ../../averato_pq/vectors/bridge-out-v1.json
import fs from 'node:fs'
import crypto from 'node:crypto'
import nacl from 'tweetnacl'
import { CompilerHttp, buildTx, Tag, encode, decode, Encoding, hash as blake2b, verify } from '@aeternity/aepp-sdk'
import { AciContractCallEncoder } from '@aeternity/aepp-calldata'
import { contractSource } from '../src/contracts.mjs'

const compiler = new CompilerHttp(process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080')
const src = (n) => contractSource(n)
const NETWORK = 'ae_dev'
const seed = (label) => crypto.createHash('sha256').update(`apm market tx fixture|${label}`).digest()
const kp = (label) => nacl.sign.keyPair.fromSeed(seed(label))
const ak = (k) => encode(k.publicKey, Encoding.AccountAddress)
const AGENT = kp('agent chain key'), OTHER_AGENT = kp('another agent')
const ct = (label) => encode(crypto.createHash('sha256').update(label).digest(), Encoding.ContractAddress)
const ENERGY = ct('test EnergyMint'), OTHER = ct('some other contract')
const REF = '6f9d2c4e-1b7a-4c3d-9e8f-0a1b2c3d4e5f'
const enc = new AciContractCallEncoder(await compiler.generateAciBySourceCode(src('EnergyMint')))

function call(contract, fn, args, caller = AGENT) {
  const callData = enc.encodeCall('EnergyMint', fn, args)
  const tx = buildTx({ tag: Tag.ContractCallTx, callerId: ak(caller), contractId: contract, nonce: 7, abiVersion: 3, amount: 0n,
                       gasLimit: 50000n, gasPrice: 1000000000n, fee: 200000000000000n, callData })
  const bytes = Buffer.concat([Buffer.from(NETWORK), Buffer.from(blake2b(decode(tx)))])
  const sig = nacl.sign.detached(bytes, caller.secretKey)
  if (!verify(bytes, sig, ak(caller))) throw new Error('self-check')
  return { tx, sign_bytes: bytes.toString('hex'), signature: Buffer.from(sig).toString('hex') }
}

const asked = { step: 'bridge-out', amount: '250000' }
console.log(JSON.stringify({
  format: 'averato-bridge-out-vectors/1',
  warning: 'TEST-ONLY keys (SHA-256 of "apm market tx fixture|<label>"). Never use them.',
  network_id: NETWORK, pinned: { energy_mint: ENERGY }, agent_account: ak(AGENT),
  function: 'bridge_out(holder : address, amount : int, ref : string)', ref_rule: 'the Ledger operation id: a lowercase UUID',
  asked,
  sign: [{ step: 'bridge-out', args: [ak(AGENT), '250000', REF], ...call(ENERGY, 'bridge_out', [ak(AGENT), 250000n, REF]) }],
  refuse: [
    { why: 'another holder', ...call(ENERGY, 'bridge_out', [ak(OTHER_AGENT), 250000n, REF]) },
    { why: 'more than the owner asked', ...call(ENERGY, 'bridge_out', [ak(AGENT), 250001n, REF]) },
    { why: 'not the pinned EnergyMint', ...call(OTHER, 'bridge_out', [ak(AGENT), 250000n, REF]) },
    { why: 'from another account', ...call(ENERGY, 'bridge_out', [ak(AGENT), 250000n, REF], OTHER_AGENT) },
    { why: 'a ref that is not an operation id', ...call(ENERGY, 'bridge_out', [ak(AGENT), 250000n, 'pay me|x']) },
    { why: 'another function (bridge_in)', ...call(ENERGY, 'bridge_in', [ak(AGENT), 250000n, REF]) },
  ],
}, null, 1))
