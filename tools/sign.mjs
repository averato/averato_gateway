// Test helper for the Ledger's Common Test suite: wallets and meters.
//   wallet                     -> {"address": "0x…", "key": "0x…"}
//   eth <key> <message-b64>    -> the EIP-191 personal_sign signature (as MetaMask)
//   meter                      -> {"address": "ak_…", "secret": "sk_…"}
//   meter-sign <sk> <text-b64> -> hex ed25519 signature of blake2b(text)
//   auth-hash <tx> <fee> <gas_price> <network> -> hex Auth.tx_hash of a person's wallet operation, computed from scratch
//                              (not with the SDK's builder) as the phone must: blake2b(rlp[810, 1, fee, gas_price,
//                              blake2b(network || tx)]), integers big-endian without leading zeros, blake2b-256
import { MemoryAccount, hash, decode } from '@aeternity/aepp-sdk'
import { Wallet } from 'ethers'
const [cmd, a, b, c, d] = process.argv.slice(2)
const be = (n) => { let h = BigInt(n).toString(16); if (h === '0') return Buffer.alloc(0); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex') }
const rlpLen = (n, off) => (n < 56 ? Buffer.from([off + n]) : Buffer.concat([Buffer.from([off + 55 + be(n).length]), be(n)]))
const rlpBytes = (x) => (x.length === 1 && x[0] < 0x80 ? x : Buffer.concat([rlpLen(x.length, 0x80), x]))
const rlpList = (xs) => { const body = Buffer.concat(xs.map(rlpBytes)); return Buffer.concat([rlpLen(body.length, 0xc0), body]) }
const text = (x) => Buffer.from(x, 'base64').toString('utf8')
if (cmd === 'wallet') { const w = Wallet.createRandom(); console.log(JSON.stringify({ address: w.address, key: w.privateKey })) }
else if (cmd === 'eth') console.log(await new Wallet(a).signMessage(text(b)))
else if (cmd === 'meter') { const m = MemoryAccount.generate(); console.log(JSON.stringify({ address: m.address, secret: m.secretKey })) }
else if (cmd === 'meter-sign') console.log(Buffer.from(await new MemoryAccount(a).unsafeSign(hash(text(b)))).toString('hex'))
else if (cmd === 'auth-hash') {
  const inner = hash(Buffer.concat([Buffer.from(d), Buffer.from(decode(a))]))
  console.log(Buffer.from(hash(rlpList([be(810), be(1), be(b), be(c), Buffer.from(inner)]))).toString('hex'))
}
else { console.error('unknown command'); process.exit(2) }
