// Deploys the Agent Ring on a chain that already has the AVER contracts (averato_payment_rings docs/AGENT_RING.md):
// AgentToken (minted only by EnergyMint's bridge), linked to EnergyMint, and a MarketEscrow for deals in AT, allowed
// to hold AT. Existing agents are registered with their principals (own key or not) from a file:
//   AVER_AGENTS=<file.json>  [{"account": "ak_…", "principal": "ak_…", "own_key": false}, …]
// EnergyMint must already have the bridge (a contract from the Agent Ring on).
//
//   AVER_NODE_URL=… AVER_COMPILER_URL=… AVER_OUT=<dir with deployment.json> AVER_AGENTS=… node tools/deploy-agent-ring.mjs
//
// A key admin (a test chain) does it in one go. A multisig admin (live) in the steps of tools/multisig.mjs: everything
// but linking EnergyMint to AgentToken is done by the registrar, so the plan has one admin transaction:
//   AVER_STEP=prepare AVER_PLAN=<plan.json> …   deploys AgentToken and its MarketEscrow, registers the agents, plans the link
//   (each signer: node tools/multisig.mjs show|sign <plan.json>)
//   AVER_STEP=submit AVER_PLAN=<plan.json> AVER_SIGS=<a.sigs.json,b.sigs.json> …   links them, checks, writes deployment.json
import fs from 'node:fs'
import path from 'node:path'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { planCall, writePlan, submit } from './multisig.mjs'
import { contractSource } from '../src/contracts.mjs'

const e = process.env
const out = e.AVER_OUT ?? (() => { throw new Error('AVER_OUT is needed') })()
const DEPLOYMENT = path.join(out, 'deployment.json')
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT))
const keys = JSON.parse(fs.readFileSync(path.join(out, 'system-keys.json')))
const agents = e.AVER_AGENTS ? JSON.parse(fs.readFileSync(e.AVER_AGENTS)) : []
const src = (n) => contractSource(n)
const multisig = deployment.admin?.mode === 'multisig'
const step = multisig ? e.AVER_STEP : 'all'
if (!['all', 'prepare', 'submit'].includes(step)) throw new Error('AVER_STEP: prepare or submit')
// the x402 network name agents sign in their payment authorizations (e.g. averato:test-city)
const x402Network = e.AVER_X402_NETWORK ?? (() => { throw new Error('AVER_X402_NETWORK is needed, e.g. averato:test-city') })()
const needPlan = () => e.AVER_PLAN ?? (() => { throw new Error('AVER_PLAN is needed') })()
if (deployment.agent_token) throw new Error(`this chain already has an AgentToken: ${deployment.agent_token}`)

const node = new Node(e.AVER_NODE_URL || 'http://127.0.0.1:3013')
const registrar = new MemoryAccount(keys.registrar)
const admin = multisig ? null : new MemoryAccount(keys.admin)
const adminAddress = multisig ? deployment.admin.account : admin.address
const sdk = new AeSdk({ nodes: [{ name: 'n', instance: node }], accounts: [registrar, ...(admin ? [admin] : [])],
                        onCompiler: new CompilerHttp(e.AVER_COMPILER_URL || 'http://127.0.0.1:3080') })
const as = (a) => ({ onAccount: a })
const acct = (ct) => encode(decode(ct), Encoding.AccountAddress)

const energy = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('EnergyMint'), address: deployment.energy_mint })
await energy.bridge_totals().catch(() => { throw new Error('EnergyMint has no bridge yet: redeploy it first (redeploy-energy-mint.mjs)') })

let at, marketAt
if (step === 'submit') {
  const plan = JSON.parse(fs.readFileSync(needPlan()))
  if (plan.state?.tool !== 'deploy-agent-ring' || plan.state.energy_mint !== deployment.energy_mint)
    throw new Error('the plan is not an Agent Ring for this deployment\'s EnergyMint')
  at = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), address: plan.state.agent_token })
  marketAt = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MarketEscrow'), address: plan.state.market_escrow_at })
  const sponsor = keys.fee_sponsor ? new MemoryAccount(keys.fee_sponsor) : null
  await submit(needPlan(), (e.AVER_SIGS ?? '').split(',').filter(Boolean), {
    sdk, onNode: node,
    ensureFunded: async (a) => {
      if (sponsor && BigInt(await sdk.getBalance(a)) < 10n ** 18n) await sdk.spend(5n * 10n ** 18n, a, { onAccount: sponsor })
    } })
} else {
  at = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('AgentToken'), onAccount: registrar })
  await at.$deploy([adminAddress, acct(deployment.energy_mint), registrar.address, x402Network])
  marketAt = await Contract.initialize({ ...sdk.getContext(), sourceCode: src('MarketEscrow'), onAccount: registrar })
  const disputeMs = BigInt(deployment.market_dispute_ms ?? 60 * 24 * 3600 * 1000)
  await marketAt.$deploy([at.$options.address, disputeMs, BigInt(e.AVER_MARKET_MAX_LOCK_MS || 60 * 24 * 3600 * 1000)])
  await at.allow_holder(acct(marketAt.$options.address), true, as(registrar))
  for (const g of agents) await at.register_agent(g.account, g.principal, g.own_key === true, as(registrar))
  if (step === 'all') await energy.set_agent_token(at.$options.address, as(admin))
  else {
    const call = await planCall(energy, 'EnergyMint', 'set_agent_token', [at.$options.address], adminAddress, node,
                                'link EnergyMint to the new AgentToken (its bridge mints AT)')
    const p = writePlan(needPlan(), {
      network_id: deployment.network_id, ga: adminAddress, auth_contract: deployment.admin.auth_contract,
      purpose: `Agent Ring: link EnergyMint ${deployment.energy_mint} to AgentToken ${at.$options.address} ` +
               `(deployed with MarketEscrow for AT ${marketAt.$options.address}; ${agents.length} agents registered).`,
      calls: [call], state: { tool: 'deploy-agent-ring', energy_mint: deployment.energy_mint, agent_token: at.$options.address,
                              market_escrow_at: marketAt.$options.address } })
    console.log(`AgentToken ${at.$options.address} and MarketEscrow for AT ${marketAt.$options.address} deployed (not linked yet).`)
    console.log(`Plan ${p.id}: 1 admin transaction. Each signer: node tools/multisig.mjs show|sign <plan>; then AVER_STEP=submit.`)
    process.exit(0)
  }
}

if ((await at.roles()).decodedResult[1] !== acct(deployment.energy_mint)) throw new Error('AgentToken\'s minter is not EnergyMint')
// (EnergyMint's link is not readable from outside; set_agent_token's own outcome was checked: in one go, or by submit)
fs.writeFileSync(DEPLOYMENT, JSON.stringify({ ...deployment, agent_token: at.$options.address, market_escrow_at: marketAt.$options.address,
                                              agent_ring_deployed_at: new Date().toISOString() }, null, 1) + '\n', { mode: 0o644 })
console.log('AgentToken:', at.$options.address)
console.log('MarketEscrow for AT:', marketAt.$options.address)
console.log('Agents registered:', agents.length)
console.log('Restart the gateway and the Ledger to use them.')
