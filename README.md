# averato_gateway

The bridge between the **Averato Ledger** and **Averato Chain** (an æternity hyperchain). The Ledger keeps the
accounts and journals; the gateway holds the system's chain keys and turns the Ledger's operations into contract
calls. It submits them, follows them to finality, and answers the Ledger's reads from the chain: balances,
deployments, purses, escrows, votes.

It is part of the Averato payment system (github.com/averato): **averato_ledger** calls it, and **averato_contracts**
holds the contracts it calls.

- **Internal only.** It listens on the platform's private network. Every call except `/health` needs the bearer token
  the Ledger holds.
- **Amounts** are decimal strings of µAVER (1 AVER = 1 kWh).
- **Errors** are RFC 9457 problem details. A contract's refusal carries its own code (for example `OVER_DEBT`).
- **People's signatures** are checked here (ethers, EIP-191) before a transaction that moves their money is sent. The
  gateway never holds a person's key.

## Running it

```sh
npm ci
npm test                          # unit tests (auth, finality, votes, x402)
AVER_GATEWAY_HOME=/path/to/keys AVER_GATEWAY_TOKEN=… AVER_NODE_URL=http://127.0.0.1:3013 npm start
```

- `src/deploy.mjs` deploys the contracts into `AVER_GATEWAY_HOME` (mode 0700). It writes `deployment.json`,
  `system-keys.json` and later `keystore.json`, which never leave that folder.
- `tools/` holds the one-off steps: deploying or replacing a contract with its balances carried over, multisig admin
  acts, key rotation, and test-vector generators.

## Layout

| Path | What |
|---|---|
| `src/server.mjs` | the HTTP API for the Ledger |
| `src/chain.mjs` | contract calls: tokens, escrows, purses, BulkPay, energy, agents, recovery |
| `src/finality.mjs` | following transactions to finality (the hyperchain's epochs) |
| `src/reads.mjs`, `src/votes.mjs` | read models and ring votes |
| `test/` | unit tests (Node's test runner) |
| `tools/` | deployment, replacement, multisig and vector tools |

Licence: Apache-2.0 (LICENSE, NOTICE). Security: SECURITY.md (no external audit yet). Contributing: CONTRIBUTING.md.
Third-party licences: THIRD_PARTY_LICENSES.md. Contact: contact@averato.com.
