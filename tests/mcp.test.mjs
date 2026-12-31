import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';

test('real stdio lifecycle, protocol errors and tool boundaries', { timeout: 30000 }, async t => {
  const child = spawn(process.execPath, ['mcp/server.mjs'], { cwd: new URL('../', import.meta.url), windowsHide: true });
  t.after(() => child.kill());
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', c => { stderr += c; });
  let id = 0;
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  async function packet() {
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    const reply = JSON.parse(line.value);
    assert.equal(reply.jsonrpc, '2.0');
    return reply;
  }
  async function rpc(method, params, code) {
    send({ method, params, id: ++id });
    const reply = await packet();
    assert.equal(reply.id, id);
    assert.equal(reply.error?.code, code);
    return reply.result;
  }
  async function tool(name, args, fail = false) {
    const result = await rpc('tools/call', { name, arguments: args });
    assert.equal(result.isError, fail, result.content[0].text.slice(0, 200));
    assert.equal(result.content[0].type, 'text');
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.equal(result.structuredContent.data_only, true);
    return result.structuredContent;
  }
  child.stdin.write('{\n');
  assert.equal((await packet()).error.code, -32700);
  child.stdin.write('x'.repeat(14 * 1024 * 1024 + 1) + '\n');
  assert.equal((await packet()).error.code, -32600);
  await rpc('tools/list', {}, -32002);
  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.protocolVersion, '2025-03-26');
  assert.deepEqual(init.capabilities, { tools: {} });
  assert.equal(init.serverInfo.name, 'sheetdiff');
  send({ method: 'notifications/initialized' });
  send({ method: 'ignored/notification' });
  assert.deepEqual(await rpc('ping'), {});
  const { tools } = await rpc('tools/list');
  function checkDescriptions(schema, path) {
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      const label = path + '.' + key;
      assert.equal(typeof property.description, 'string', label);
      assert.ok(property.description.trim(), label);
      checkDescriptions(property, label);
    }
    if (schema.items) checkDescriptions(schema.items, path + '[]');
  }
  for (const tool of tools) checkDescriptions(tool.inputSchema, tool.name);
  assert.deepEqual(tools.map(t => t.name), ['sheetdiff_summary', 'sheetdiff_compare']);
  assert.ok(tools.every(t => t.inputSchema.type === 'object'));
  assert.ok(tools.every(t => !('oneOf' in t.inputSchema) && !('anyOf' in t.inputSchema) && !('allOf' in t.inputSchema)));
  assert.equal(tools[0].annotations.openWorldHint, false);
  assert.deepEqual(tools[1].annotations, {
    readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
  });
  assert.equal(tools[0].annotations?.readOnlyHint, true);
  assert.equal(tools[1].inputSchema.properties.owner_consent.additionalProperties, false);
  assert.equal(tools[1].inputSchema.properties.owner_consent.properties.scope.type, 'string');
  await rpc('unknown', {}, -32601);
  await rpc('tools/call', { name: 'unknown', arguments: {} }, -32602);
  const [a, b] = tools.map(t => t.name);

  assert.ok(tools.every(t => t.inputSchema.additionalProperties === false));
  const pair = { pair_name: 'budget' };
  const preview = await tool(a,pair);
  assert.equal(preview.counts.formula_hardcoded,1);
  assert.equal(preview.changes,undefined);
  const load = i => readFileSync(new URL('../samples/poisoned_v'+i+'.csv',import.meta.url)).toString('base64');
  const upload = {before_base64:load(1),after_base64:load(2),format:'csv',key_column:'ID'};
  assert.equal((await tool(a,upload)).counts.injection_signals,2);
  assert.deepEqual((await tool(a, {})).counts, preview.counts);
  assert.deepEqual(await tool(b, {}), {
    status: 'authorization_required', accepted: ['access_receipt', 'owner_consent'], data_only: true,
  });
  for (const args of [{format:'csv'},{...pair,...upload},{pair_name:'../budget'},{...pair,key_column:[]},
    {...upload,format:'xls'},{...upload,before_base64:'!!!'},{...pair,owner_consent:{}}]) await tool(a,args,true);
  const owner_consent = {owner_id:'test',scope:'public-data-cleaning',max_tasks_per_day:1,
    expires_at:new Date(Date.now()+60000).toISOString()};
  await tool(b,pair,true);
  await tool(b,{...pair,owner_consent,access_receipt:'fake'},true);
  await tool(b,{...pair,owner_consent:{...owner_consent,scope:['public-data-cleaning']}},true);
  const {createAuth} = await import('../src/auth.mjs');
  const {solveWork} = await import('../web/protocol.js');
  const http = createAuth();
  const foreign = http.submit(solveWork(http.challenge(JSON.stringify(owner_consent))));
  await tool(b,{...pair,access_receipt:foreign.receipt},true);
  const full = await tool(b,{...pair,owner_consent});
  const {access_receipt} = full;
  assert.equal(http.valid(access_receipt),false);
  assert.equal(full.evidence_sha256,preview.evidence_sha256);
  assert.ok((await tool(b,{...upload,access_receipt})).csv.includes("'=CMD"));
  await tool(b,{...pair,access_receipt});
  await tool(b,{...pair,access_receipt},true);
  child.stdin.end();
  assert.equal((await exit)[0],0,stderr);
});
