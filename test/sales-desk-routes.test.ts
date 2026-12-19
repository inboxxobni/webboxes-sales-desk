import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { newDesk } from '../plugins/sales-desk/domain.ts'
import { signCall } from '../plugins/sales-desk/call-signature.ts'
import { callChecksFromEnv, deskPage, salesDeskRoutes } from '../plugins/sales-desk/routes.ts'
import { fileStore, memoryStore } from '../plugins/sales-desk/store.ts'

const NOW = new Date('2026-12-16T12:00:00Z')
const BOX = '11111111-2222-4333-8444-555555555555'
const scratch = join(fileURLToPath(new URL('..', import.meta.url)), '.acrylblends', 'test')

function desk() {
  const store = memoryStore()
  const app = salesDeskRoutes(store, () => NOW)
  const call = async (name: string, input: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(`/operations/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof input === 'string' ? input : JSON.stringify(input) })

    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }

  return { store, app, call }
}

test('inventory.lookup answers 200 with items; the other three make drafts and keep who asked', async () => {
  const { store, call } = desk()
  const envelope = { 'webboxes-caller-box': BOX, 'webboxes-person': 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'webboxes-rule': 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' }

  assert.equal((await call('inventory.lookup', { query: 'monitor' })).body.items.length, 2)

  const invoice = await call('invoice.create', { customer: 'Acme', lines: [{ sku: 'MON-24-FHD', quantity: 2 }] }, envelope)
  assert.equal(invoice.status, 200)
  assert.equal(invoice.body.status, 'draft')
  assert.equal(invoice.body.total, 360.58)

  const mail = await call('email.send', { to: 'jana@example.com', subject: 'Quote', body: 'Hello' }, envelope)
  assert.equal(mail.body.status, 'draft')

  const rfq = await call('rfq.create', { customer: 'Acme', text: '4 x HDMI cable 2 m by Friday' }, envelope)
  assert.equal(rfq.body.items[0].matched_sku, 'CAB-HDMI-2M')

  const seen = store.read()
  for (const made of [seen.invoices[0]!, seen.outbox[0]!, seen.rfqs[0]!]) assert.deepEqual(made.caller, { box: BOX, person: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', rule: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' })
})

test('a refusal is 422 with a code and a sentence, a conflict is 409, and nothing is made', async () => {
  const { store, call } = desk()
  const unknown = await call('invoice.create', { customer: 'A', lines: [{ sku: 'NOPE', quantity: 1 }] })

  assert.equal(unknown.status, 422)
  assert.equal(unknown.body.error, 'unknown_sku')
  assert.match(unknown.body.message, /no item with the SKU NOPE.*inventory\.lookup/)

  const short = await call('invoice.create', { customer: 'A', lines: [{ sku: 'MON-27-4K', quantity: 99 }] })
  assert.match(short.body.message, /Only 14 of Monitor 27 inch 4K/)

  const first = await call('invoice.create', { customer: 'A', idempotency_key: 'key-12345678', lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] })
  const clash = await call('invoice.create', { customer: 'A', idempotency_key: 'key-12345678', lines: [{ sku: 'CAB-USBC-1M', quantity: 2 }] })

  assert.equal(first.status, 200)
  assert.equal(clash.status, 409)
  assert.equal(clash.body.error, 'idempotency_conflict')
  assert.equal((await call('email.send', { to: 'nobody', subject: 's', body: 'b' })).body.error, 'bad_address')
  assert.equal(store.read().invoices.length, 1)
  assert.equal(store.read().outbox.length, 0)
})

test('what is not a valid call is told in words: bad JSON 400, an unknown operation 404, a large body 413, and nothing ever answers with a stack', async () => {
  const { call, app } = desk()

  assert.equal((await call('inventory.lookup', '{not json')).status, 400)
  assert.equal((await call('inventory.lookup', '[1,2]')).status, 400)
  assert.equal((await call('inventory.lookup', '"text"')).status, 400)

  const unknown = await call('crm.deals.list', {})

  assert.equal(unknown.status, 404)
  assert.match(unknown.body.message, /offers inventory\.lookup, invoice\.create, email\.send and rfq\.create/)
  assert.equal((await call('inventory.lookup', JSON.stringify({ query: 'x'.repeat(70_000) }))).status, 413)
  // a line that is not an object and a quantity that is not a number are refused as a quantity, not a crash
  const odd = await call('invoice.create', { customer: 'A', lines: [null, { sku: 5, quantity: 'many' }] })

  assert.equal(odd.status, 422)
  assert.ok(typeof odd.body.message === 'string' && !/\bat \w|Error:/u.test(odd.body.message))
  assert.equal((await app.request('/operations/inventory.lookup', { method: 'GET' })).status, 404, 'an operation is a POST')
})

test('the desk page lists the drafts and escapes what callers wrote', async () => {
  const { store, call, app } = desk()

  await call('invoice.create', { customer: '<script>alert(1)</script> & "Co"', lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] })
  await call('email.send', { to: 'a@example.com', subject: '<img src=x onerror=1>', body: 'b' })

  const html = await (await app.request('/desk')).text()

  assert.match(html, /Draft invoices \(1\)/)
  assert.match(html, /Email drafts in the outbox \(1\)/)
  assert.doesNotMatch(html, /<script>alert|<img src=x/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;Co&quot;/)
  assert.match(deskPage(store.read()), /nothing yet/i)
})

test('the file store keeps what succeeded, keeps nothing of a refusal, and survives a restart', async () => {
  mkdirSync(scratch, { recursive: true })

  const dir = mkdtempSync(join(scratch, 'desk-'))
  const file = join(dir, 'sales-desk.json')

  try {
    const a = salesDeskRoutes(fileStore(file), () => NOW)
    const post = (app: typeof a, name: string, body: unknown) => app.request(`/operations/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

    assert.equal((await post(a, 'invoice.create', { customer: 'Acme', lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] })).status, 200)
    assert.equal((await post(a, 'invoice.create', { customer: 'Acme', lines: [{ sku: 'NOPE', quantity: 1 }] })).status, 422)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).invoices.length, 1)
    assert.ok(!existsSync(`${file}.tmp`), 'no half-written file is left')

    // a new process reading the same file: the draft is there, and the next number goes on from it
    const b = salesDeskRoutes(fileStore(file), () => NOW)
    const next = await (await post(b, 'invoice.create', { customer: 'Beta', lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] })).json()

    assert.equal((next as { invoice_id: string }).invoice_id, 'INV-D-0002')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a file that cannot be read is put aside, never overwritten, and a new desk starts', () => {
  mkdirSync(scratch, { recursive: true })

  const dir = mkdtempSync(join(scratch, 'desk-'))
  const file = join(dir, 'sales-desk.json')

  try {
    writeFileSync(file, '{this is not json')

    const store = fileStore(file, () => 123)

    assert.equal(store.read().inventory.length, newDesk().inventory.length)
    assert.deepEqual(readdirSync(dir), ['sales-desk.json.unreadable-123'])
    assert.equal(readFileSync(join(dir, 'sales-desk.json.unreadable-123'), 'utf8'), '{this is not json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('calls at the same moment each get their own number', async () => {
  const { store, call } = desk()
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => call('invoice.create', { customer: `C${i}`, lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] })))

  assert.deepEqual(results.map((r) => r.body.invoice_id).sort(), Array.from({ length: 12 }, (_, i) => `INV-D-${String(i + 1).padStart(4, '0')}`))
  assert.equal(store.read().invoices.length, 12)
})

test('the manifest declares exactly the operations the routes answer, with the paths the frame serves them at', async () => {
  const manifest = parse(readFileSync(new URL('../blend.yaml', import.meta.url), 'utf8')) as {
    spec: { rows: { id: string; name: string }[]; offers: { operations: { name: string; access: string; path: string; input: Record<string, any>; output: Record<string, any> }[] } }
  }
  const operations = manifest.spec.offers.operations
  const { call } = desk()

  assert.deepEqual(operations.map((o) => o.name), ['inventory.lookup', 'invoice.create', 'email.send', 'rfq.create'])
  assert.deepEqual(operations.map((o) => o.access), ['read', 'write', 'write', 'write'])
  assert.ok(manifest.spec.rows.some((r) => r.id === 'sales-desk' && r.name === 'sales-desk'), 'the plugin has its row')

  for (const o of operations) {
    // the frame serves the Blend's routes under /app: the plugin mounts /sales-desk, the route is /operations/<name>
    assert.equal(o.path, `/app/sales-desk/operations/${o.name}`)
    assert.equal(o.input.additionalProperties, false, `${o.name} refuses unknown inputs`)
    // an input that is only the required fields of the schema is not answered with a 404: the route exists
    const minimal: Record<string, unknown> = { query: 'cable', customer: 'A', to: 'a@example.com', subject: 's', body: 'b', text: '2 x cable', lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] }
    const input = Object.fromEntries((o.input.required as string[]).map((k) => [k, minimal[k]]))
    const answer = await call(o.name, input)

    assert.equal(answer.status, 200, `${o.name}: ${JSON.stringify(answer.body)}`)
    // and what comes back has every field the output schema requires
    for (const k of (o.output.required as string[]) ?? []) assert.ok(k in answer.body, `${o.name} answers ${k}`)
  }
})

test('with the box secret set, a call is accepted only when the platform signed it (spec 001 TD-013)', async () => {
  const secret = Buffer.from('0123456789abcdef0123456789abcdef')
  const checks = callChecksFromEnv({ WEBBOXES_WEBHOOK_SECRET: secret.toString('base64') })!
  const app = salesDeskRoutes(memoryStore(), () => NOW, checks)
  const path = '/operations/inventory.lookup'
  const body = JSON.stringify({ query: 'cable' })
  const signed = (over: Partial<Parameters<typeof signCall>[0]> = {}) =>
    signCall({ secret, callId: crypto.randomUUID(), timestamp: Math.floor(NOW.getTime() / 1000), method: 'POST', path, body, envelope: { org: 'org-1', callerBox: BOX }, ...over })
  const send = (headers: Record<string, string>, payload = body) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'webboxes-org': 'org-1', 'webboxes-caller-box': BOX, ...headers }, body: payload })

  assert.equal((await send(signed())).status, 200)
  assert.equal((await send({})).status, 401, 'no signature, and the compatibility flag is off')
  const replay = signed()
  assert.equal((await send(replay)).status, 200)
  assert.equal((await send(replay)).status, 401, 'the same call id again')
  assert.equal((await send(signed(), JSON.stringify({ query: 'other' }))).status, 401, 'a changed body')
  assert.equal((await send({ ...signed(), 'webboxes-org': 'org-2' })).status, 401, 'a changed envelope')
  assert.equal((await send(signed({ timestamp: Math.floor(NOW.getTime() / 1000) - 301 }))).status, 401, 'an old call')
  const refused = await send({})

  assert.deepEqual(await refused.json(), { error: 'unauthorized', message: 'This call is not signed by the platform.' })

  const lenient = salesDeskRoutes(memoryStore(), () => NOW, { ...checks, allowUnsigned: true })

  assert.equal((await lenient.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 200, 'the one-release flag accepts a call with no signature headers')
  assert.equal(callChecksFromEnv({}), undefined, 'no secret (a laptop): nothing to check')
})


const post = (app: ReturnType<typeof salesDeskRoutes>, path: string) => app.request(path, { method: 'POST' })
const draft = { id: 'm1', to: 'a@b.co', subject: 's', body: 'b', created_at: 'now' } as never

test('a person clears the drafts with box.edit and resets the stock with box.admin, the desk asking the platform for exactly those', async () => {
  const asked: string[] = []
  const store = memoryStore()
  const app = salesDeskRoutes(store, () => NOW, undefined, async (_request, permission) => (asked.push(permission), true))

  await store.change((d) => void d.outbox.push(draft))

  const cleared = await post(app, '/desk/outbox/clear')

  assert.equal(cleared.status, 200)
  assert.deepEqual(await cleared.json(), { cleared: 1 })
  assert.equal(store.read().outbox.length, 0)

  const reset = await post(app, '/desk/settings/reset-stock')

  assert.equal(reset.status, 200)
  assert.deepEqual(asked, ['box.edit', 'box.admin'])
})

test('both are refused, and nothing changes, when the platform says no (a watch member); the page stays readable', async () => {
  const store = memoryStore()
  const app = salesDeskRoutes(store, () => NOW, undefined, async () => false)

  await store.change((d) => void d.outbox.push(draft))

  for (const path of ['/desk/outbox/clear', '/desk/settings/reset-stock']) {
    const refused = await post(app, path)

    assert.equal(refused.status, 403)
    assert.equal(((await refused.json()) as { error: string }).error, 'forbidden')
  }

  assert.equal(store.read().outbox.length, 1)
  assert.equal((await app.request('/desk')).status, 200)
})
