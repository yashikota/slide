import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const cli = fileURLToPath(new URL('node_modules/@slidev/cli/bin/slidev.mjs', root))
const prefix = (process.argv[2] ?? '/').replace(/^\/+|\/+$/g, '')
const base = prefix ? `/${prefix}/` : '/'

for (const [name, entry] of [['kota', 'example.md'], ['biim', 'examples/biim.md']]) {
  const output = fileURLToPath(new URL(`dist/${name}`, root))
  execFileSync(process.execPath, [
    cli, 'build', entry, '--base', `${base}${name}/`, '--out', output, '--router-mode', 'hash',
  ], { cwd: root, stdio: 'inherit' })
}

copyFileSync(new URL('examples/index.html', root), new URL('dist/index.html', root))
