// aver-gateway: Averato Chain for the Averato Ledger service (spec §4.4, §5,
// §6, §10). Internal only: listens on the platform's network, every call but
// /health needs the bearer token the Ledger holds. Amounts are decimal
// strings of µAVER (= µkWh). Errors are RFC 9457 problem details; a
// contract's refusal carries its code (e.g. OVER_DEBT).
import http from 'node:http'
import { openChain } from './chain.mjs'

export function config(env = process.env) {
  const need = (k) => { if (!env[k]) throw new Error(`${k} is not set`); return env[k] }
  return {
    listen: env.GATEWAY_LISTEN || '127.0.0.1:8140',
    token: need('GATEWAY_TOKEN'),
    nodeUrl: env.AVER_NODE_URL || 'http://127.0.0.1:21013',
    compilerUrl: env.AVER_COMPILER_URL || 'http://127.0.0.1:3080',
    deployment: need('GATEWAY_DEPLOYMENT'),       // addresses: aver_token, energy_mint, admin
    systemKeys: need('GATEWAY_SYSTEM_KEYS'),      // registrar, attester, fee_sponsor (+ admin or admin_signers)
    keystore: need('GATEWAY_KEYSTORE'),           // service accounts' keys, written by the gateway
    finalDepth: Number(env.GATEWAY_FINAL_DEPTH ?? 30),
    minAnc: BigInt(env.GATEWAY_MIN_ANC ?? 1),
    topupAnc: BigInt(env.GATEWAY_TOPUP_ANC ?? 5),
    sponsorFloorAnc: BigInt(env.GATEWAY_SPONSOR_FLOOR_ANC ?? 50),   // /v1/chain says fee_sponsor.low below this
    signTimeoutMs: Number(env.GATEWAY_SIGN_TIMEOUT_MS ?? 15 * 60000),
    recoveryDelayMs: Number(env.GATEWAY_RECOVERY_DELAY_MS ?? 3 * 24 * 3600000),   // PersonAuth's waiting period (owner, 20 Dec 2026)
  }
}

export async function start(cfg) {
  const chain = await openChain(cfg)
  const routes = [
    ['GET', /^\/health$/, async () => ({ ok: true })],
    ['GET', /^\/v1\/chain$/, () => chain.status()],
    ['GET', /^\/v1\/height$/, () => chain.height()],
    ['POST', /^\/v1\/eth-signer$/, (m, b) => chain.ethSigner(b)],
    ['GET', /^\/v1\/tx\/(th_\w+)$/, (m) => chain.tx(m[1])],
    ['POST', /^\/v1\/accounts$/, (m, b) => (b.kind === 'company' ? chain.createCompany(b.eth, b.auth) : b.kind === 'service' ? chain.createService()
                                          : b.kind === 'investor' ? chain.createInvestor()
                                          : b.kind === 'own' ? chain.createOwn(b)
                                          : Promise.reject(Object.assign(new Error('kind is company or service'), { status: 400, code: 'BAD_KIND' })))],
    ['GET', /^\/v1\/accounts\/(ak_\w+)$/, (m) => chain.account(m[1])],
    // Only what reconciliation compares: the balance and the consumer's debt.
    ['GET', /^\/v1\/accounts\/(ak_\w+)\/balances$/, (m) => chain.balances(m[1])],
    // What controls a wallet account (PersonAuth, FirmAuth, CompanyAuth), and recovery through trusted contacts.
    ['GET', /^\/v1\/accounts\/(ak_\w+)\/auth$/, (m) => chain.accountAuth(m[1])],
    ['GET', /^\/v1\/accounts\/(ak_\w+)\/recovery-text\/(0x[0-9a-fA-F]{40})$/, (m) => chain.recoveryText(m[1], m[2])],
    ['POST', /^\/v1\/recovery\/start$/, (m, b) => chain.recoveryStart(b)],
    ['POST', /^\/v1\/recovery\/finish$/, (m, b) => chain.recoveryFinish(b)],
    ['POST', /^\/v1\/accounts\/(ak_\w+)\/link$/, (m, b) => chain.link(m[1], b.owner)],
    ['POST', /^\/v1\/accounts\/(ak_\w+)\/disallow$/, (m) => chain.disallow(m[1])],
    ['POST', /^\/v1\/energy\/producers$/, (m, b) => chain.setProducer(b)],
    ['POST', /^\/v1\/energy\/consumers$/, (m, b) => chain.setConsumer(b)],
    ['GET', /^\/v1\/energy\/autosettle\/(ak_\w+)$/, (m) => chain.autosettleOf(m[1])],
    ['POST', /^\/v1\/energy\/autosettle$/, (m, b) => chain.autosettle(b)],
    ['POST', /^\/v1\/credit\/lines$/, (m, b) => chain.setLine(b)],
    ['POST', /^\/v1\/agent-ring\/agents$/, (m, b) => chain.registerAgent(b)],
    ['GET', /^\/v1\/chain\/contracts$/, () => chain.contracts()],
    ['GET', /^\/v1\/energy\/consumers\/(ak_\w+)$/, (m) => chain.consumerFlags(m[1])],
    ['GET', /^\/v1\/agent-ring\/agents\/(ak_\w+)$/, (m) => chain.ringAgent(m[1])],
    ['GET', /^\/v1\/agent-ring\/principals\/(ak_\w+)$/, (m) => chain.ringPrincipal(m[1])],
    ['POST', /^\/v1\/agent-ring\/holders$/, (m, b) => chain.allowAtHolder(b)],
    ['POST', /^\/v1\/energy\/readings$/, (m, b) => chain.reading(b)],
    ['POST', /^\/v1\/operations$/, (m, b) => chain.operation(b)],
    ['GET', /^\/v1\/escrow\/sales\/([\w.|:-]+)$/, (m) => chain.escrow.sale(m[1])],
    ['GET', /^\/v1\/market\/deals\/([0-9a-f]{32})$/, (m) => chain.marketDeal(m[1])],
    ['GET', /^\/v1\/sessions\/([0-9a-f]{32})$/, (m) => chain.session(m[1])],
    ['POST', /^\/v1\/sessions\/voucher$/, (m, b) => chain.sessionVoucher(b)],
    ['POST', /^\/v1\/votes\/seal$/, (m, b) => chain.sealVote(b)],
    ['GET', /^\/x402\/supported$/, () => chain.x402.supported()],
    ['POST', /^\/x402\/verify$/, (m, b) => chain.x402.verify(b)],
    ['POST', /^\/x402\/settle$/, (m, b) => chain.x402.settle(b)],
    ['GET', /^\/v1\/offline\/purses\/(ak_\w+)$/, (m) => chain.purseOf(m[1])],
    ['POST', /^\/v1\/bulk\/pay$/, (m, b) => chain.bulkPayout(b)],
    ['GET', /^\/v1\/bulk\/(ak_\w+)\/([\w-]{1,64})$/, (m) => chain.bulkOf(m[1], m[2])],
    ['POST', /^\/v1\/offline\/redeem$/, (m, b) => chain.redeemNote(b)],
    ['POST', /^\/v1\/offline\/redeemed$/, (m, b) => chain.isRedeemed(b)],
    ['POST', /^\/v1\/votes\/anchor$/, (m, b) => chain.voteAnchorOf(b)],
    ['POST', /^\/v1\/escrow\/refund-expired$/, (m, b) => chain.escrow.refundExpired(b.ref)],
    ['POST', /^\/v1\/escrow\/resolve$/, (m, b) => chain.escrow.resolve(b)],
    ['GET', /^\/v1\/averi$/, () => chain.averi.status()],
    ['GET', /^\/v1\/averi\/holdings\/(ak_\w+)\/([\w.-]+)$/, (m) => chain.averi.holding(m[1], m[2])],
    ['POST', /^\/v1\/averi\/projects$/, (m, b) => chain.averi.setProject(b)],
    ['POST', /^\/v1\/averi\/investors$/, (m, b) => chain.averi.allow(b.account)],
    ['POST', /^\/v1\/averi\/issue$/, (m, b) => chain.averi.issue(b)],
    ['POST', /^\/v1\/averi\/retire$/, (m, b) => chain.averi.retire(b)],
    ['GET', /^\/v1\/operations\/([\w-]+)$/, (m) => chain.opStatus(m[1])],
    ['POST', /^\/v1\/operations\/([\w-]+)\/signature$/, (m, b) => chain.sign(m[1], b.signature)],
    ['POST', /^\/v1\/operations\/([\w-]+)\/cancel$/, (m) => chain.cancel(m[1])],
  ]
  const server = http.createServer(async (req, res) => {
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type })
      res.end(JSON.stringify(body, (k, v) => (typeof v === 'bigint' ? String(v) : v)))
    }
    try {
      const url = new URL(req.url, 'http://gateway')
      const route = routes.find(([meth, re]) => meth === req.method && re.test(url.pathname))
      if (!route) return send(404, problem(404, 'NOT_FOUND', 'no such endpoint'), 'application/problem+json')
      // /x402/*: the AVERa facilitator, called by sellers' eagents without our token; a payment settles only with the
      // paying agent's own signature, checked on chain
      if (url.pathname !== '/health' && !url.pathname.startsWith('/x402/') && req.headers.authorization !== `Bearer ${cfg.token}`)
        return send(401, problem(401, 'UNAUTHORIZED', 'the gateway token is needed'), 'application/problem+json')
      const body = req.method === 'POST' ? await readJson(req) : {}
      send(200, await route[2](url.pathname.match(route[1]), body))
    } catch (e) {
      const status = e.status || 500
      if (status >= 500) console.error('gateway error:', e)
      send(status, problem(status, e.code || 'INTERNAL', status >= 500 ? 'internal error' : e.message), 'application/problem+json')
    }
  })
  const [host, port] = cfg.listen.split(':')
  await new Promise((r) => server.listen(Number(port), host, r))
  return { server, chain, close: () => new Promise((r) => server.close(r)) }
}

const problem = (status, code, detail) => ({ type: `https://averato.com/problems/ledger/${code.toLowerCase()}`, title: code, status, code, detail })
const readJson = (req) => new Promise((resolve, reject) => {
  let b = ''
  req.on('data', (c) => { b += c; if (b.length > 100_000) { req.destroy(); reject(Object.assign(new Error('too large'), { status: 413, code: 'TOO_LARGE' })) } })
  req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}) } catch { reject(Object.assign(new Error('not JSON'), { status: 400, code: 'BAD_JSON' })) } })
})

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = config()
  const g = await start(cfg)
  const s = await g.chain.status()
  console.log(`aver-gateway on ${cfg.listen}: network ${s.network}, height ${s.height}, supply ${s.supply} µAVER`)
}
