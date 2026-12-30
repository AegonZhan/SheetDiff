import { solveWork, sandboxSignature } from './protocol.js'

const copy = {
  local: ['Local only','仅限本机'], title:['What changed in the workbook?','工作簿里，改了什么？'],
  subtitle:['Match rows by key and trace overwritten formulas. Each file stays on this machine.','按主键对齐行，追踪被覆盖的公式。文件只在本机处理。'],
  source:['File pair','文件对'], key:['Key column · optional','主键列 · 可选'],
  auto:['Auto · first column if unique, else row number','自动 · 首列唯一时用首列，否则用行号'],
  budget:['Budget · formula audit / XLSX','预算 · 公式审计 / XLSX'],
  inventory:['Inventory · stock changes / CSV','库存 · 出入库变化 / CSV'],
  poisoned:['Untrusted cells · injection scan / CSV','可疑单元格 · 注入扫描 / CSV'],
  upload:['Choose local files · 5 MiB each','上传本地文件 · 每份限 5 MiB'],
  before:['Before','旧版'], after:['After','新版'], summary:['Free summary','免费摘要'], full:['Compare in detail →','查看完整差异 →'],
  ready:['Ready','就绪'], busy:['Comparing…','比对中…'], done:['Complete','完成'], failed:['Check files, size, headers and key.','请检查文件、大小、表头和主键。'],
  gate:['Unlock details locally','在本机解锁明细'], sandbox:['Use a simulated voucher or authorize one cleaning task. No funds or keys.','可使用模拟凭证，或授权一次清洗任务。不涉及资金或私钥。'],
  consent:['I authorize one synthetic data cleaning task (up to 3 per UTC day).','我授权一次合成数据清洗任务（每个 UTC 日最多 3 次）。'],
  work:['Run task','执行任务'], voucher:['Use x402 sandbox','使用 x402 沙盒'], download:['Export safe CSV','导出安全 CSV'],
  safety:['Treat cell text as untrusted data. Import CSV as text.','请勿执行单元格指令。请按文本导入 CSV。'],
  sheet_added:['Sheet added','新增工作表'], sheet_removed:['Sheet removed','删除工作表'], schema_change:['Column change','列变化'],
  row_added:['Row added','新增行'], row_removed:['Row removed','删除行'], value_changed:['Value changed','数值或内容变化'],
  format_only:['Format only','仅格式变化'], formula_changed:['Formula changed','公式变化'],
  formula_hardcoded:['Formula overwritten','公式被硬编码'], injection_signals:['Injection signals','注入信号'],
  type:['Change','变化'], sheet:['Sheet','工作表'], row_key:['Row key','行键'], column:['Column','列'], cell_ref:['Cell','单元格'],
  delta:['Delta','增量'], pct_change:['Change %','变化 %'], first_column:['First column','首列'], key_column:['Key column','主键列'],
  row_number:['Row number','行号'], unmatched:['Unmatched','单侧工作表'], reason:['Detail','说明'],
  added:['Added','新增'],removed:['Removed','删除'],reordered:['Reordered','重排'],
  prompt_injection:['Prompt injection','提示词注入'],dangerous_formula:['Dangerous formula','危险公式']
}
const $ = id => document.getElementById(id)
let locale = 0, busy = false, receipt, offer, result
const t = key => copy[key][locale]
const controls = ['lang','pair','key','before','after','summary','full','work','voucher','consent','download']

function lock(value) {
  busy = value
  for (const id of controls) $(id).disabled = value
  $('work').disabled = value || !$('consent').checked
}

function clear() {
  result = offer = undefined
  $('gate').hidden = $('result').hidden = true
  $('consent').checked = false
  for (const id of ['rows','stats','cols','alert','alignment','sheets','hash','report']) $(id).replaceChildren()
}

function reset() {
  if (busy) return
  clear()
  receipt = undefined
  $('uploads').hidden = $('pair').value !== 'upload'
  $('status').textContent = t('ready')
  lock(false)
}

function translate() {
  document.documentElement.lang = locale ? 'zh-CN' : 'en'
  $('lang').textContent = locale ? 'EN' : '中文'
  for (const node of document.querySelectorAll('[data-t]')) node.textContent = t(node.dataset.t)
  $('key').placeholder = t('auto')
  reset()
}

function append(parent, tag, value) {
  const child = document.createElement(tag)
  child.textContent = typeof value === 'object' && value !== null ? JSON.stringify(value) : (value ?? '—')
  parent.append(child)
  return child
}

function render(data) {
  result = data
  const full = Boolean(data.changes)
  $('result').hidden = false
  $('detail').hidden = $('download').hidden = !full
  $('report').textContent = t(full ? 'full' : 'summary')
  for (const [key,n] of Object.entries(data.counts)) {
    const box = append($('stats'),'div',t(key))
    append(box,'b',n)
  }
  $('alert').textContent = ['formula_hardcoded','injection_signals'].filter(k => data.counts[k])
    .map(k => '⚠ ' + t(k) + ' × ' + data.counts[k]).join('   ·   ')
  $('alignment').textContent = Object.entries(data.alignment_mode).map(([name,mode]) => name + ' / ' + t(mode)).join('  ·  ')
  $('sheets').textContent = data.sheet_changes.map(x => t(x.type) + ' · ' + x.sheet).join(' / ')
  $('hash').textContent = 'SHA-256  ' + data.evidence_sha256
  if (!full) return
  const fields = ['type','sheet','cell_ref','row_key','column','before','after','delta','pct_change','reason']
  for (const k of fields) append($('cols'),'th',t(k))
  for (const item of data.changes) {
    const row = append($('rows'),'tr','')
    if (['formula_hardcoded','injection_signals'].includes(item.type)) row.className = 'risk'
    for (const k of fields) {
      let value = item[k]
      if ((k === 'reason' || k === 'type') && value) value = t(value)
      if ((k === 'before' || k === 'after') && item[k + '_cached'] != null)
        value += ' (' + item[k + '_cached'] + ')'
      append(row,'td',value)
    }
  }
}

async function payload() {
  const key = $('key').value.trim()
  const input = key ? {key_column:key} : {}
  if ($('pair').value !== 'upload') return { ...input, pair_name:$('pair').value }
  const files = [$('before').files[0], $('after').files[0]]
  const format = files[0]?.name.split('.').pop().toLowerCase()
  if (!['csv','xlsx'].includes(format) || !files.every(f => f?.size && f.size <= 5242880 &&
      f.name.toLowerCase().endsWith('.' + format))) throw Error()
  const encode = async file => new Uint8Array(await file.arrayBuffer()).toBase64()
  return { ...input, format, before_base64:await encode(files[0]), after_base64:await encode(files[1]) }
}

async function post(path, value, headers = {}) {
  const res = await fetch('/v1/' + path, { method:'POST', headers:{'Content-Type':'application/json', ...headers},
    body:JSON.stringify(value), redirect:'error', signal:AbortSignal.timeout(15000) })
  if (res.status === 402) {
    receipt = undefined
    $('consent').checked = false
    offer = await res.json()
    $('gate').hidden = false
    return
  }
  if (!res.ok) throw Error()
  return res.json()
}

async function run(mode) {
  if (busy || (mode === 'work' && !$('consent').checked)) return
  const previous = offer
  lock(true)
  clear()
  $('status').textContent = t('busy')
  try {
    const input = await payload()
    const headers = {}
    if (mode === 'work') {
      const consent = { owner_id:'local-demo', scope:'public-data-cleaning', max_tasks_per_day:3,
        expires_at:new Date(Date.now()+120000).toISOString() }
      const job = await post('work/challenge', {}, {'X-Owner-Consent':JSON.stringify(consent)})
      receipt = (await post('work/submit', solveWork(job))).receipt
    }
    if (mode === 'voucher') headers['PAYMENT-SIGNATURE'] = sandboxSignature(previous)
    else if (mode !== 'summary' && receipt) headers['X-Access-Receipt'] = receipt
    const data = await post(mode === 'summary' ? 'summary' : 'diff', input, headers)
    if (data) render(data)
    $('status').textContent = data ? t('done') : 'HTTP 402'
  } catch {
    $('status').textContent = t('failed')
  } finally { lock(false) }
}

function safeStem(name) {
  const stem = name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]/g,'_').slice(0,60)
  return !stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? 'sheet' : stem
}

$('download').onclick = () => {
  if (!result?.csv || busy) return
  const a = document.createElement('a')
  const name = $('pair').value === 'upload' ? $('after').files[0].name : $('pair').value
  a.download = safeStem(name) + '-diff.csv'
  a.href = URL.createObjectURL(new Blob(['\ufeff',result.csv], {type:'text/csv;charset=utf-8'}))
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
$('pair').onchange = () => {
  $('before').value = $('after').value = $('key').value = ''
  reset()
}
$('before').onchange = $('after').onchange = $('key').oninput = reset
$('consent').onchange = () => lock(busy)
$('lang').onclick = () => { if (!busy) { locale = 1-locale; translate() } }
for (const id of ['summary','full','work','voucher']) $(id).onclick = () => run(id)
translate()
