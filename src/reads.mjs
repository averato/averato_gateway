// Fast contract reads. A read (a non-stateful entrypoint called without a
// signer) is a dry-run from the SDK's placeholder account, which does not
// exist on our chains. To build the dry-run the SDK first asks the node for
// that account's nonce, gets "not found", and its retry policy repeats the
// request 3 times over 800 ms before falling back to nonce 1. So every read
// cost ~0.82 s while the node answers in a few ms (measured 13 Dec 2026, on
// the test devnet and on live). Giving such reads `nonce: 1` builds the same
// dry-run without the lookup. Writes, and reads given a signer, are untouched.

export function fastReads(c) {
  for (const f of c._aci.at(-1)?.contract?.functions ?? []) {
    if (f.stateful || f.name === 'init' || typeof c[f.name] !== 'function') continue
    const call = c[f.name]
    const arity = f.arguments.length
    c[f.name] = (...args) => {
      const opt = args.length > arity ? args.pop() : {}
      return call(...args, opt.onAccount == null && opt.nonce == null ? { ...opt, nonce: 1 } : opt)
    }
  }
  return c
}
