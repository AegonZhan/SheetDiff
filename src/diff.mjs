import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const pairs = Object.freeze({budget: 'xlsx', inventory: 'csv', poisoned: 'csv'})
export const MAX = 5 * 1024 * 1024
export const FRAME = 14 * 1024 * 1024
const engine = fileURLToPath(new URL('../engine/diff_sheets.py', import.meta.url))

export function problem(status, code) {
  return Object.assign(new Error(code), { status })
}

export async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw problem(413, 'PayloadTooLarge')
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw problem(413, 'PayloadTooLarge')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function readJson(req, limit = 16384) {
  const raw = await readBody(req, limit)
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw problem(400, 'InvalidJSON')
  }
}

function validate(value) {
  if (typeof value !== 'string' || !value || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value))
    throw problem(400, 'InvalidBase64')
  if (value.length > Math.ceil(MAX / 3) * 4) throw problem(413, 'PayloadTooLarge')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > MAX) throw problem(413, 'PayloadTooLarge')
  if (bytes.toString('base64') !== value) throw problem(400, 'InvalidBase64')
  return value
}

export async function source(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem(400, 'ExpectedObject')
  const { pair_name, key_column, format, before_base64, after_base64 } = input
  if ('key_column' in input && (typeof key_column !== 'string' || key_column.length > 128 ||
      !key_column.trim() || !key_column.isWellFormed() || /[\x00-\x1f]/.test(key_column)))
    throw problem(400, 'InvalidKeyColumn')
  const sample = 'pair_name' in input
  const allowed = sample ? ['pair_name','key_column'] : ['format','before_base64','after_base64','key_column']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw problem(400, 'UnexpectedField')
  if (sample) {
    if (typeof pair_name !== 'string' || !Object.hasOwn(pairs, pair_name)) throw problem(400, 'UnknownPair')
    const format = pairs[pair_name]
    const load = async v => validate(await readFile(new URL('../samples/' + pair_name + '_v' + v + '.' + format, import.meta.url), 'base64'))
    return { format, key_column, before_base64: await load(1), after_base64: await load(2) }
  }
  if (!['xlsx','csv'].includes(format)) throw problem(400, 'ExpectedPairOrFormat')
  return { format, key_column, before_base64: validate(before_base64), after_base64: validate(after_base64) }
}

export function compare(pair, summary, signal = new AbortController().signal, script = engine) {
  if (signal.aborted) return Promise.reject(problem(499, 'Cancelled'))
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON_BIN || 'python', [
      '-I', '-B', '-X', 'utf8', script, summary ? '--summary' : '--full'
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const chunks = []
    let size = 0
    let failure
    function stop(reason) {
      if (failure) return
      failure = reason
      child.kill('SIGKILL')
    }
    const cancel = () => stop(problem(499, 'Cancelled'))
    const timer = setTimeout(() => stop(problem(504, 'DiffTimeout')), 10000)
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', () => { failure ??= problem(503, 'EngineUnavailable') })
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > 256 * 1024) stop(problem(413, 'OutputTooLarge'))
      else chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (failure) return reject(failure)
      if (code === 3) return reject(problem(413, 'OutputTooLarge'))
      try {
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
        if (code !== 0 || data.data_only !== true || data.error) throw new Error()
        resolve(data)
      } catch {
        reject(problem(422, 'InvalidWorkbookOrKey'))
      }
    })
    child.stdin.on('error', () => {}) // A rejected file may close the pipe early.
    child.stdin.end(JSON.stringify(pair))
    if (signal.aborted) cancel()
  })
}
