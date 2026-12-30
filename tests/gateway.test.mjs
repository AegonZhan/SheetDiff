import { request } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { createAuth, fromBase64 } from '../src/auth.mjs';
import { createPayments } from '../src/x402.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { createServer } from '../src/server.mjs';
import { solveWork, sandboxSignature } from '../web/protocol.js';

const execFileAsync = promisify(execFile);
function makeConsent(owner_id, overrides = {}) {
  return JSON.stringify({
    owner_id,
    scope: 'public-data-cleaning',
    max_tasks_per_day: 10,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    ...overrides,
  });
}

async function withServer(fn) {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, server);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('discovery endpoints expose AI-native docs without host paths', async () => {
  await withServer(async base => {
    for (const p of ['/.well-known/agent-card.json', '/llms.txt', '/SKILL.md', '/pairs']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 200, `${p} expected 200`);
      const text = await res.text();
      assert.ok(!/\b[A-Za-z]:[\\/]/i.test(text), `${p} leaked local path`);
    }
  });
});

test('auth and sandbox expiry, quota, tamper and cross-process isolation', () => {
  let now = Date.now();
  const auth = createAuth(() => now);
  const consent = makeConsent('owner', { max_tasks_per_day: 1 });
  const job = auth.challenge(consent);
  assert.throws(() => auth.challenge(consent), /DailyQuota/);
  const { receipt } = auth.submit(solveWork(job));
  assert.equal(createAuth().valid(receipt), false);
  assert.equal(auth.valid(receipt + 'x'), false);
  const payments = createPayments(() => now);
  const offer = payments.required;
  const voucher = sandboxSignature(offer);
  assert.equal(createPayments().valid(voucher), false);
  assert.equal(payments.valid(voucher), true);
  const modified = fromBase64(voucher);
  modified.accepted.amount = '0';
  assert.equal(payments.valid(btoa(JSON.stringify(modified))), false);
  assert.equal(fromBase64(Buffer.from([34, 255, 34]).toString('base64')), undefined);
  now += 3600000;
  assert.equal(auth.spend(receipt), false);
  assert.equal(payments.redeem(voucher), false);
});

test('four pending uploads reserve slots before JSON buffering', async () => {
  await withServer(async (base, server) => {
    const url = base + '/v1/summary';
    const uploads = [];
    try {
      for (let i = 0; i < 4; i++) {
        const req = request(url, { method: 'POST', headers: { 'content-type': 'application/json' } });
        req.on('error', () => {});
        uploads.push(req);
        const received = once(server, 'request');
        req.write('{');
        await received;
      }
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'bad' });
      assert.equal(res.status, 503);
    } finally {
      for (const req of uploads) req.destroy();
    }
  });
});

const pair = {pair_name:'inventory'};
const post = (base,path,body=pair,headers={}) => fetch(base+'/v1/'+path,{
  method:'POST',headers:{'content-type':'application/json',...headers},
  body:Buffer.isBuffer(body) ? body : JSON.stringify(body)
});
const cli = (...args) => execFileAsync(process.execPath,['bin/sheetdiff-agent.mjs',...args]);

test('free summary omits details and bad input is rejected', () => withServer(async base => {
  const r = await (await post(base,'summary')).json();
  assert.equal(r.counts.format_only,1);
  assert.equal(r.csv,undefined);
  assert.equal(r.changes,undefined);
  assert.equal((await post(base,'summary',pair,{origin:'https://example.invalid'})).status,403);
  assert.equal((await post(base,'summary',pair,{'content-type':'text/plain'})).status,415);
  for (const bad of [null,[],{},Buffer.from([34,255,34]),{pair_name:['budget']},{...pair,extra:1},
      {...pair,key_column:null},{...pair,format:'csv'},{format:'csv',before_base64:'YQ==',after_base64:'YR=='}])
    assert.equal((await post(base,'summary',bad)).status,400);
  assert.equal((await post(base,'summary',{format:'csv',before_base64:'/w==',after_base64:'YQ=='})).status,422);
  assert.equal((await post(base,'summary',{format:'csv',before_base64:Buffer.alloc(5242881).toString('base64')})).status,413);
}));

test('one sandbox voucher survives invalid input then wins exactly one concurrent spend', () => withServer(async base => {
  const gate = await post(base,'diff');
  assert.equal(gate.status,402);
  const offer = fromBase64(gate.headers.get('payment-required'));
  const headers = {'payment-signature':sandboxSignature(offer)};
  assert.equal((await post(base,'diff',{...pair,key_column:'bogus'},headers)).status,422);
  const call = () => post(base,'diff',pair,headers);
  const results = await Promise.all([call(),call()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,402]);
  assert.ok(results.find(r=>r.ok).headers.has('payment-response'));
  assert.equal((await call()).status,402);
}));

test('aborting an active parse leaves the voucher available', () => withServer(async (base, server) => {
  const offer = await (await post(base,'diff')).json();
  const headers = {'payment-signature':sandboxSignature(offer)};
  const controller = new AbortController();
  const received = once(server,'request');
  const pending = fetch(base+'/v1/diff',{method:'POST',signal:controller.signal,
    headers:{...headers,'content-type':'application/json'},body:JSON.stringify({pair_name:'budget'})});
  const [req] = await received;
  if (!req.readableEnded) await once(req,'end');
  controller.abort();
  await assert.rejects(pending);
  assert.equal((await post(base,'diff',pair,headers)).status,200);
}));

test('auth rejects malformed calendar dates, scope and canary replay', () => {
  const auth = createAuth();
  for (const patch of [{expires_at:'2099-02-30T00:00:00Z'},{max_tasks_per_day:'1'},
      {owner_id:1},{scope:['public-data-cleaning']},{extra:true}])
    assert.throws(()=>auth.challenge(makeConsent('x',patch)), /OwnerConsentRequired/);
  const job = auth.challenge(makeConsent('x'));
  const solution = solveWork(job);
  solution.canary.name = 'Wrong';
  assert.throws(()=>auth.submit(solution),/CanaryFailed/);
  assert.throws(()=>auth.submit(solveWork(job)),/InvalidOrUsedChallenge/);
});

test('work credits are spent after successful parse, including a race for the last credit', () => withServer(async base => {
  const job = await (await post(base,'work/challenge',{}, {'x-owner-consent':makeConsent('test')})).json();
  const grant = await (await post(base,'work/submit',solveWork(job))).json();
  assert.equal(grant.credits,3);
  const headers = {'x-access-receipt':grant.receipt};
  const call = () => post(base,'diff',pair,headers);
  assert.equal((await post(base,'diff',{},headers)).status,400);
  assert.equal((await call()).status,200);
  assert.equal((await call()).status,200);
  assert.deepEqual((await Promise.all([call(),call()])).map(r=>r.status).sort(),[200,402]);
}));

test('10000 live nonces reject new redemptions without evicting the oldest', () => {
  let now = Date.now();
  const payments = createPayments(()=>now);
  const next = () => sandboxSignature(payments.required);
  const first = next();
  payments.redeem(first);
  for (let i=1;i<10000;i++) assert.ok(payments.redeem(next()));
  assert.throws(()=>payments.redeem(next()),/VoucherCapacity/);
  assert.equal(payments.valid(first),false);
  now += 300001;
  assert.ok(payments.redeem(next()));
});

test('CLI discover, local files and both rails', () => withServer(async base => {
  const run = async (...args) => JSON.parse((await cli(...args,'--url',base)).stdout);
  assert.equal((await run('discover')).name,'sheetdiff');
  assert.equal((await run('summary','samples/inventory_v1.csv','samples/inventory_v2.csv','--key','SKU')).counts.format_only,1);
  assert.ok((await run('diff-via-work','--pair','budget','--owner-id','test')).csv);
  assert.ok((await run('diff-via-x402-sandbox','--pair','poisoned')).changes);
}));

test('CLI rejects off-host, redirects, duplicate flags, oversize and stray arguments', async () => {
  const {createServer:mock} = await import('node:http');
  let hits=0;
  const redirect = mock((req,res)=>{ hits++; res.writeHead(302,{location:'/other'});res.end(); });
  redirect.listen(0,'127.0.0.1');
  await once(redirect,'listening');
  const base = 'http://127.0.0.1:'+redirect.address().port;
  const dir = mkdtempSync(join(tmpdir(),'sheet-test-'));
  const path = join(dir,'oversize.csv');
  try {
    writeFileSync(path,Buffer.alloc(5242881));
    await assert.rejects(cli('summary',path,path), e=>e.code===1 && /5 MiB/.test(e.stderr));
    for (const args of [[],['discover','foo'],['discover','--url','https://example.invalid'],
      ['discover','--url',base],['discover','--url',base,'--url',base],['summary','--pair','bad'],
      ['diff-via-work','--pair','budget'],['summary','--key',' ','--pair','budget']])
      await assert.rejects(cli(...args), e=>e.code===1 && !e.stdout && !e.stderr.includes(process.cwd()));
    assert.equal(hits,1);
  } finally {redirect.close();unlinkSync(path);rmdirSync(dir)}
});

test('engine stops on cancellation and refuses oversized report', async () => {
  const {compare,source} = await import('../src/diff.mjs');
  const input = await source(pair);
  const controller = new AbortController();
  const task = compare(input,true,controller.signal);
  controller.abort();
  await assert.rejects(task,/Cancelled/);
  const data = v => Buffer.from('ID,x\n'+Array.from({length:2000},(_,i)=>i+','+v).join('\n')).toString('base64');
  await assert.rejects(compare({format:'csv',before_base64:data(1),after_base64:data(2)},false),/OutputTooLarge/);
});

test('isolated worker is killed on stdout overflow or the ten-second deadline', {timeout:16000}, async () => {
  const {compare} = await import('../src/diff.mjs');
  const script = fileURLToPath(new URL('worker.py',import.meta.url));
  await assert.rejects(compare({flood:true},false,undefined,script),{status:413});
  const start = Date.now();
  await assert.rejects(compare({},false,undefined,script),{status:504});
  assert.ok(Date.now()-start >= 9900);
});

test('receipt outlives the challenge but never the owner consent', () => {
  let now = Date.now();
  const auth = createAuth(() => now);
  const expires_at = new Date(now + 180000).toISOString();
  const header = makeConsent('short', { expires_at });
  const grant = auth.submit(solveWork(auth.challenge(header)));
  assert.equal(grant.expires_at, expires_at);
  now += 179999;
  assert.ok(auth.valid(grant.receipt));
  now++;
  assert.equal(auth.spend(grant.receipt), false);
});
