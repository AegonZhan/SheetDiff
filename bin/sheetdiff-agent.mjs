#!/usr/bin/env node
import { open } from 'node:fs/promises'
import { extname } from 'node:path'
import { parseArgs } from 'node:util'
import { MAX, pairs } from '../src/diff.mjs'
import { solveWork, sandboxSignature } from '../web/protocol.js'

function check(ok, message = 'Invalid arguments') {
  if (!ok) throw new Error(message)
}

async function load(path) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    check(info.isFile() && info.size > 0 && info.size <= MAX, 'File must be 1 byte to 5 MiB')
    const data = Buffer.alloc(info.size + 1)
    let n = 0
    while (n < data.length) {
      const { bytesRead } = await file.read(data, n, data.length - n)
      if (!bytesRead) break
      n += bytesRead
    }
    check(n === info.size)
    return data.subarray(0,n).toString('base64')
  } finally { await file.close() }
}

async function main() {
  const { positionals: [mode, ...files], values, tokens } = parseArgs({
    options: { url: {type:'string'}, pair: {type:'string'}, key: {type:'string'}, 'owner-id': {type:'string'} },
    tokens: true, allowPositionals: true
  })
  check(tokens.filter(t => t.kind === 'option').length === Object.keys(values).length)
  const base = values.url ?? 'http://127.0.0.1:8789'
  check(/^http:\/\/(?:127\.0\.0\.1|localhost)(?::[1-9]\d{0,4})?$/.test(base) && Number(new URL(base).port) <= 65535)
  const work = mode === 'diff-via-work'
  check(['discover','summary','diff-via-x402-sandbox','diff-via-work'].includes(mode))
  check(work ? /^[A-Za-z0-9_.-]{1,80}$/.test(values['owner-id'] ?? '') : !('owner-id' in values))

  async function request(path, body, headers = {}, status = 200) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000)
    })
    check(response.status === status, 'HTTP ' + response.status)
    let size = 0
    const parts = []
    for await (const chunk of response.body) {
      size += chunk.length
      check(size <= 256 * 1024)
      parts.push(chunk)
    }
    return JSON.parse(new TextDecoder('utf8', {fatal:true}).decode(Buffer.concat(parts)))
  }
  if (mode === 'discover') {
    check(!files.length && Object.keys(values).every(k => k === 'url'))
    return request('/.well-known/agent-card.json')
  }
  const input = {}
  if ('key' in values) {
    check(values.key.trim() && values.key.length <= 128 && !/[\x00-\x1f]/.test(values.key))
    input.key_column = values.key
  }
  if ('pair' in values) {
    check(!files.length && Object.hasOwn(pairs, values.pair))
    input.pair_name = values.pair
  } else {
    check(files.length === 2)
    const [a,b] = files.map(f => extname(f).slice(1).toLowerCase())
    check(a === b && ['csv','xlsx'].includes(a))
    input.format = a
    input.before_base64 = await load(files[0])
    input.after_base64 = await load(files[1])
  }
  if (mode === 'summary') return request('/v1/summary', input)
  const path = '/v1/diff'
  const gate = await request(path, input, {}, 402)
  check(gate.mode === 'sandbox')
  if (!work) return request(path, input, { 'PAYMENT-SIGNATURE': sandboxSignature(gate) })
  const consent = { owner_id: values['owner-id'], scope:'public-data-cleaning',
    max_tasks_per_day: 3, expires_at: new Date(Date.now()+120000).toISOString() }
  const job = await request('/v1/work/challenge', {}, { 'X-Owner-Consent': JSON.stringify(consent) })
  const grant = await request('/v1/work/submit', solveWork(job))
  check(typeof grant.receipt === 'string')
  return request(path, input, { 'X-Access-Receipt': grant.receipt })
}

main().then(data => console.log(JSON.stringify(data))).catch(error => {
  console.error(/^(HTTP \d{3}|File must be 1 byte to 5 MiB)$/.test(error.message)
    ? error.message : 'Invalid arguments, file or local service unavailable')
  process.exitCode = 1
})
