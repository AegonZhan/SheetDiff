import { spawnSync } from 'node:child_process'

const args = process.argv[2] === 'samples' ? ['engine/make_samples.py'] : ['-m','unittest','discover','-s','tests']
const run = spawnSync(process.env.PYTHON_BIN || 'python', ['-B','-X','utf8', ...args], { stdio: 'inherit' })
process.exitCode = run.status ?? 1
