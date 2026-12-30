import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate } from 'node:timers/promises'

const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8')
const app = read('web/app.js')
test('offline CSP, text-only rendering and valid MCP configuration', () => {
  const html = read('web/index.html')
  assert.match(html,/default-src 'none'/)
  assert.doesNotMatch(html,/frame-ancestors|\sstyle\s*=|https?:\/\//i)
  assert.doesNotMatch(app,/innerHTML|insertAdjacentHTML|\.style\b/)
  for (const path of ['README.md','README.zh-CN.md','SKILL.md']) {
    const blocks = [...read(path).matchAll(/\x60{3}json\s+([\s\S]*?)\x60{3}/g)]
    assert.ok(blocks.length)
    for (const [,json] of blocks) {
      const config = JSON.parse(json)
      if (path !== 'SKILL.md') assert.deepEqual(config.mcpServers.sheetdiff,{command:'node',args:['mcp/server.mjs']})
    }
  }
})

test('lock input, expire consent and receipt on repeated 402, clear stale results', async () => {
  const nodes = new Map()
  const element = () => ({
    value:'', textContent:'', children:[],
    append(node) { this.children.push(node) },
    replaceChildren() {this.children=[];this.textContent=''}
  })
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id,element())
    return nodes.get(id)
  }
  $('pair').value='budget'
  const document = {documentElement:{},createElement:element,getElementById:$,querySelectorAll:()=>[]}
  const calls = []
  const fetch = async (path,init) => {
    if (path.endsWith('/challenge')) return Response.json({})
    if (path.endsWith('/submit')) return Response.json({receipt:'issued'})
    calls.push(init.headers)
    await setImmediate()
    if (path.endsWith('diff') && calls.length!==2) return Response.json({}, {status:402})
    return Response.json({counts:{formula_hardcoded:1},alignment_mode:{A:'first_column'},
      sheet_changes:[],changes:[{type:'formula_hardcoded',before:'<script>'}],csv:'x',evidence_sha256:'abcd'})
  }
  const context = {document,fetch,AbortSignal,solveWork:()=>({})}
  runInNewContext(app.replace(/^import .*\r?\n/,''),context)
  const start = $('full').onclick()
  for (const id of ['before','after','pair','key','lang','summary','full']) assert.equal($(id).disabled,true)
  await $('full').onclick()
  await start
  assert.equal(calls.length,1)
  assert.equal($('gate').hidden,false)
  $('consent').checked = true
  $('consent').onchange()
  await $('work').onclick()
  assert.equal(calls[1]['X-Access-Receipt'],'issued')
  assert.equal($('consent').checked,false)
  assert.equal($('result').hidden,false)
  assert.equal($('rows').children[0].className,'risk')
  assert.equal($('rows').children[0].children[5].textContent,'<script>')
  await $('full').onclick()
  assert.equal(calls[2]['X-Access-Receipt'],'issued')
  $('consent').checked=true
  await $('full').onclick()
  assert.equal(calls[3]['X-Access-Receipt'],undefined)
  assert.equal($('consent').checked,false)
  await $('summary').onclick()
  assert.equal($('gate').hidden,true)
  $('lang').onclick()
  assert.equal($('status').textContent,'就绪')
  assert.equal($('result').hidden,true)
  assert.equal($('rows').children.length,0)
  await $('summary').onclick()
  $('pair').value='upload'
  $('pair').onchange()
  assert.equal($('result').hidden,true)
  assert.equal($('uploads').hidden,false)
  assert.equal(context.safeStem('CON.csv'),'sheet')
  assert.match(context.safeStem('../bad:\u202ex.csv'),/^[a-z_]+$/)
})
