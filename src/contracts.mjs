// Where the gateway finds the Sophia sources of the contracts it compiles and calls (github.com/averato/averato_contracts):
//   AVER_CONTRACTS_DIR when set; else ./contracts inside the gateway (a checkout of averato_contracts' contracts/,
//   e.g. a git submodule); else ../contracts beside the gateway (the Averato monorepo and the gateway's image).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const candidates = [process.env.AVER_CONTRACTS_DIR, path.join(here, '..', 'contracts'), path.join(here, '..', '..', 'contracts')]
const dir = candidates.find((d) => d && fs.existsSync(path.join(d, 'AverToken.aes')))

export function contractsDir() {
  if (!dir) throw new Error('contract sources not found: set AVER_CONTRACTS_DIR to the contracts/ folder of averato_contracts')
  return dir
}
// A contract's source by name ("AverToken") or relative path ("vendor/HCElection.aes").
export function contractSource(name) {
  return fs.readFileSync(path.join(contractsDir(), name.endsWith('.aes') ? name : `${name}.aes`), 'utf8')
}
