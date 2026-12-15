import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { LIMITS, Refusal, emailSend, findDeadline, inventoryLookup, invoiceCreate, newDesk, rfqCreate } from '../plugins/sales-desk/domain.ts'

/** Wednesday 16 December 2026, noon UTC. */
const NOW = new Date('2026-12-16T12:00:00Z')
const refused = (fn: () => unknown, code: string, words?: RegExp) =>
  assert.throws(fn, (e: unknown) => e instanceof Refusal && e.code === code && (!words || words.test(e.message)), code)

test('the desk starts with seed stock, no drafts and no counters used', () => {
  const desk = newDesk()
  assert.ok(desk.inventory.length >= 12)
  assert.deepEqual(desk.counters, { invoice: 0, mail: 0, rfq: 0 })
  assert.equal(desk.invoices.length + desk.outbox.length + desk.rfqs.length, 0)
  assert.ok(desk.inventory.some((i) => i.stock === 0), 'one item is out of stock, so the refusal can be shown')
  assert.equal(new Set(desk.inventory.map((i) => i.sku)).size, desk.inventory.length, 'SKUs are unique')
})

test('inventory.lookup: every word must match, best matches first, in euros with stock', () => {
  const desk = newDesk()
  const r = inventoryLookup(desk, { query: 'usb-c cable' })
  assert.deepEqual(r.items.map((i) => i.sku), ['CAB-USBC-1M', 'CAB-USBC-2M'])
  assert.deepEqual(r.items[0], { sku: 'CAB-USBC-1M', name: 'USB-C cable 1 m', stock: 240, in_stock: true, price: 6.9, currency: 'EUR' })
  assert.equal(r.total_matches, 2)
  // an exact SKU is the first answer; case and accents do not matter
  assert.equal(inventoryLookup(desk, { query: 'cab-usbc-2m' }).items[0]!.sku, 'CAB-USBC-2M')
  assert.equal(inventoryLookup(desk, { query: 'MONITÖR 27' }).items[0]!.sku, 'MON-27-4K', 'an accent does not matter')
  assert.equal(inventoryLookup(desk, { query: 'monitr 27' }).items.length, 0, 'a misspelling finds nothing, and says so')
  assert.equal(inventoryLookup(desk, { query: 'headsets' }).items[0]!.sku, 'HSET-UC', 'a plural finds the singular')
  assert.equal(inventoryLookup(desk, { query: 'monitor 27' }).items[0]!.sku, 'MON-27-4K')
  assert.equal(inventoryLookup(desk, { query: 'Docking' }).items[0]!.sku, 'DOCK-USBC-9')
})

test('inventory.lookup: a number is a whole word (2 is not in 27), limits and the in-stock filter work, nothing found says so', () => {
  const desk = newDesk()
  assert.equal(inventoryLookup(desk, { query: 'monitor 2' }).items.length, 0)
  assert.equal(inventoryLookup(desk, { query: 'cable', limit: 2 }).items.length, 2)
  assert.match(inventoryLookup(desk, { query: 'cable', limit: 2 }).message ?? '', /Showing the first 2 of 4/)
  assert.equal(inventoryLookup(desk, { query: 'mouse' }).items[0]!.in_stock, false)
  assert.equal(inventoryLookup(desk, { query: 'mouse', in_stock_only: true }).items.length, 0)
  assert.match(inventoryLookup(desk, { query: 'unicorn' }).message ?? '', /Nothing in the catalogue matches "unicorn"/)
  assert.equal(inventoryLookup(desk, { query: 'cable', limit: 9999 }).items.length, 4, 'the limit is capped, not refused')
  refused(() => inventoryLookup(desk, { query: '   ' }), 'empty_query', /at least one word/)
  refused(() => inventoryLookup(desk, { query: '%%%' }), 'empty_query')
})

test('invoice.create: a draft with exact totals (net lines, 21 % VAT on the sum), nothing taken from stock', () => {
  const desk = newDesk()
  const before = desk.inventory.map((i) => i.stock)
  const r = invoiceCreate(desk, { customer: ' Acme  s.r.o. ', lines: [{ sku: 'CAB-USBC-1M', quantity: 2 }, { sku: 'mon-27-4k', quantity: 1 }] }, NOW, { box: 'b1', person: 'p1' })
  assert.equal(r.invoice_id, 'INV-D-0001')
  assert.equal(r.status, 'draft')
  assert.equal(r.customer, 'Acme s.r.o.')
  assert.deepEqual(r.lines.map((l) => [l.sku, l.quantity, l.unit_price, l.line_total]), [['CAB-USBC-1M', 2, 6.9, 13.8], ['MON-27-4K', 1, 319, 319]])
  assert.equal(r.subtotal, 332.8)
  assert.equal(r.tax_rate, 0.21)
  assert.equal(r.tax, 69.89)
  assert.equal(r.total, 402.69)
  assert.equal(r.currency, 'EUR')
  assert.match(r.note, /draft.*nothing has been sent/is)
  assert.deepEqual(desk.inventory.map((i) => i.stock), before, 'a draft reserves nothing')
  assert.deepEqual(desk.invoices[0]!.caller, { box: 'b1', person: 'p1' }, 'who asked is kept with the draft')
  assert.equal(invoiceCreate(desk, { customer: 'B', lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] }, NOW).invoice_id, 'INV-D-0002')
})

test('invoice.create refuses in words: unknown SKU, not enough stock, out of stock, bad quantity, no lines, no customer', () => {
  const desk = newDesk()
  const lines = (sku: string, quantity: number) => [{ sku, quantity }]
  refused(() => invoiceCreate(desk, { customer: 'A', lines: lines('NOPE-1', 1) }, NOW), 'unknown_sku', /NOPE-1.*inventory\.lookup/)
  refused(() => invoiceCreate(desk, { customer: 'A', lines: lines('MON-27-4K', 15) }, NOW), 'insufficient_stock', /Only 14 of Monitor 27 inch 4K \(MON-27-4K\).*15 were asked for.*14 or fewer/)
  refused(() => invoiceCreate(desk, { customer: 'A', lines: lines('MSE-WL-ERG', 1) }, NOW), 'insufficient_stock', /out of stock/)
  refused(() => invoiceCreate(desk, { customer: 'A', lines: lines('CAB-USBC-1M', 0) }, NOW), 'bad_quantity')
  refused(() => invoiceCreate(desk, { customer: 'A', lines: lines('CAB-USBC-1M', 1.5) }, NOW), 'bad_quantity')
  refused(() => invoiceCreate(desk, { customer: 'A', lines: lines('CAB-USBC-1M', 10_001) }, NOW), 'bad_quantity')
  refused(() => invoiceCreate(desk, { customer: 'A', lines: [] }, NOW), 'no_lines')
  refused(() => invoiceCreate(desk, { customer: '  ', lines: lines('CAB-USBC-1M', 1) }, NOW), 'no_customer')
  assert.equal(desk.invoices.length, 0, 'a refusal leaves nothing behind')
  assert.equal(desk.counters.invoice, 0, 'and does not use a number')
})

test('invoice.create: the same SKU twice is one line, and the sum is checked against the stock', () => {
  const desk = newDesk()
  const r = invoiceCreate(desk, { customer: 'A', lines: [{ sku: 'MON-27-4K', quantity: 8 }, { sku: 'MON-27-4K', quantity: 4 }] }, NOW)
  assert.deepEqual(r.lines.map((l) => [l.sku, l.quantity]), [['MON-27-4K', 12]])
  refused(() => invoiceCreate(desk, { customer: 'A', lines: [{ sku: 'MON-27-4K', quantity: 8 }, { sku: 'MON-27-4K', quantity: 8 }] }, NOW), 'insufficient_stock', /Only 14/)
})

test('invoice.create: an idempotency key makes a retry return the same draft, and a different invoice under the same key is refused', () => {
  const desk = newDesk()
  const input = { customer: 'Acme', lines: [{ sku: 'CAB-USBC-1M', quantity: 3 }], idempotency_key: 'call-7f3a-1' }
  const first = invoiceCreate(desk, input, NOW)
  const again = invoiceCreate(desk, { ...input, lines: [{ sku: 'cab-usbc-1m', quantity: 3 }] }, NOW)
  assert.equal(first.replayed, false)
  assert.equal(again.replayed, true)
  assert.equal(again.invoice_id, first.invoice_id)
  assert.equal(desk.invoices.length, 1)
  assert.equal(desk.counters.invoice, 1)
  refused(() => invoiceCreate(desk, { ...input, lines: [{ sku: 'CAB-USBC-1M', quantity: 4 }] }, NOW), 'idempotency_conflict', /already used for a different invoice \(INV-D-0001\)/)
})

test('a desk that is full says so instead of growing', () => {
  const desk = newDesk()
  desk.invoices = Array.from({ length: LIMITS.invoices }, (_, i) => ({ id: `x${i}` }) as never)
  refused(() => invoiceCreate(desk, { customer: 'A', lines: [{ sku: 'CAB-USBC-1M', quantity: 1 }] }, NOW), 'desk_full', /clear some/)
  desk.outbox = Array.from({ length: LIMITS.outbox }, (_, i) => ({ id: `m${i}` }) as never)
  refused(() => emailSend(desk, { to: 'a@example.com', subject: 's', body: 'b' }, NOW), 'desk_full')
})

test('email.send: queues a DRAFT in the outbox, and the desk has no way to send it', () => {
  const desk = newDesk()
  const r = emailSend(desk, { to: ' Jana.Novak@Example.co.uk ', subject: '  Your   quote ', body: 'Hello,\n\nthe quote is attached.' }, NOW, { box: 'b1' })
  assert.deepEqual(r, { outbox_id: 'MAIL-D-0001', status: 'draft', to: 'Jana.Novak@Example.co.uk', subject: 'Your quote', note: r.note })
  assert.match(r.note, /draft.*Nothing is sent/is)
  assert.equal(desk.outbox.length, 1)
  assert.equal(desk.outbox[0]!.body, 'Hello,\n\nthe quote is attached.')
  // the code that makes drafts has no network, no mail library and no process in it: it cannot send what it queues
  for (const file of ['domain.ts', 'seed.ts']) {
    const source = readFileSync(new URL(`../plugins/sales-desk/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /node:(net|http|https|tls|dgram|child_process|dns)|fetch\(|nodemailer|sendmail|smtp/i, file)
  }
})

test('email.send refuses what is not one plain address, a one-line subject and a body', () => {
  const desk = newDesk()
  const ok = { subject: 's', body: 'b' }
  for (const to of ['', 'nobody', 'a@b', 'a@@b.cz', 'a b@example.com', 'a@example.com, b@example.com', '<a@example.com>', 'a@example.com\nBcc: x@y.cz', 'a@-bad.cz', 'x'.repeat(300) + '@example.com'])
    refused(() => emailSend(desk, { to, ...ok }, NOW), 'bad_address')
  refused(() => emailSend(desk, { to: 'a@example.com', subject: 'Hi\nBcc: x@y.cz', body: 'b' }, NOW), 'bad_subject')
  refused(() => emailSend(desk, { to: 'a@example.com', subject: '   ', body: 'b' }, NOW), 'no_subject')
  refused(() => emailSend(desk, { to: 'a@example.com', subject: 's', body: '  \n ' }, NOW), 'no_body')
  assert.equal(desk.outbox.length, 0)
  assert.equal(desk.counters.mail, 0)
})

test('rfq.create: items, quantities and a deadline from free text, matched to the catalogue where it is clear', () => {
  const desk = newDesk()
  const r = rfqCreate(desk, { customer: 'Acme', text: 'Hi, we need 20 x USB-C cable 1 m, 5 monitor 27 inch 4K and 10 headsets by 2026-12-22. Thanks!' }, NOW, { box: 'b1' })
  assert.equal(r.rfq_id, 'RFQ-0001')
  assert.equal(r.deadline, '2026-12-22')
  assert.equal(r.deadline_text, 'by 2026-12-22')
  assert.deepEqual(r.items.map((i) => [i.quantity, i.matched_sku, i.in_stock]), [[20, 'CAB-USBC-1M', true], [5, 'MON-27-4K', true], [10, 'HSET-UC', true]])
  assert.equal(r.items[0]!.unit_price, 6.9)
  assert.equal(r.items[0]!.quantity_assumed, false)
  assert.deepEqual(r.unparsed, [])
  assert.match(r.summary, /Request for quotation from Acme: 3 items \(35 units\), wanted by 2026-12-22; 3 of 3 found in the catalogue\./)
  assert.equal(desk.rfqs.length, 1)
})

test('rfq.create: lines, units words, quantities that are missing, items that are not ours, and an item asked for more than is in stock', () => {
  const desk = newDesk()
  const r = rfqCreate(desk, { customer: 'Beta', text: 'Please quote:\n50 pcs HDMI cable 2 m\ntwo docking station\nlaptop stand\n3 industrial widgets\n200 x toner cartridge black for HP LaserJet' }, NOW)
  assert.deepEqual(r.items.map((i) => [i.line, i.quantity, i.quantity_assumed, i.matched_sku, i.in_stock]), [
    [1, 50, false, 'CAB-HDMI-2M', true],
    [2, 2, false, 'DOCK-USBC-9', true],
    [3, 1, true, 'STD-LAP-AL', true],
    [4, 3, false, null, null],
    [5, 200, false, 'TON-BLK-HP', false],
  ])
  assert.equal(r.deadline, null)
  assert.match(r.summary, /no deadline given; 4 of 5 found in the catalogue/)
})

test('rfq.create: what cannot be read is listed, not guessed', () => {
  const desk = newDesk()
  const r = rfqCreate(desk, { customer: 'Gamma', text: 'the thing we talked about last week on the phone\n10 webcam\nwe need it all soon' }, NOW)
  assert.deepEqual(r.items.map((i) => [i.matched_sku, i.quantity]), [['CAM-FHD', 10]])
  assert.deepEqual(r.unparsed, ['the thing we talked about last week on the phone', 'we need it all soon'])
  assert.match(r.summary, /2 parts of the text could not be read as an item/)
  // a text with nothing readable makes no record, and says what to ask
  const before = desk.counters.rfq
  refused(() => rfqCreate(desk, { customer: 'Gamma', text: 'the thing we talked about last week on the phone' }, NOW), 'no_items', /could not read an item.*the thing we talked about.*Ask the customer which items they want and how many/s)
  refused(() => rfqCreate(desk, { customer: 'Gamma', text: 'thanks' }, NOW), 'no_items', /could not read any item/)
  assert.equal(desk.counters.rfq, before)
  assert.equal(desk.rfqs.length, 1)
  refused(() => rfqCreate(desk, { customer: 'G', text: '   ' }, NOW), 'no_text')
  refused(() => rfqCreate(desk, { customer: ' ', text: '10 webcam' }, NOW), 'no_customer')
})

test('deadlines are read from the clock of the call: a weekday, a date without a year, a span, an impossible date', () => {
  const at = (text: string) => findDeadline(text, NOW)?.date ?? null
  // today is Wednesday 2026-12-16
  assert.equal(at('by Friday'), '2026-12-18')
  assert.equal(at('before Wednesday'), '2026-12-23', 'the same weekday means next week')
  assert.equal(at('by tomorrow'), '2026-12-17')
  assert.equal(at('by 20 December'), '2026-12-20')
  assert.equal(at('until December 24th'), '2026-12-24')
  assert.equal(at('by 5 January'), '2027-01-05', 'a date that has passed this year is next year')
  assert.equal(at('by 5 January 2028'), '2028-01-05')
  assert.equal(at('deadline: 31.12.2026'), '2026-12-31')
  assert.equal(at('within 2 weeks'), '2026-12-30')
  assert.equal(at('in 10 days'), '2026-12-26')
  assert.equal(at('by the end of the month'), '2026-12-31')
  assert.equal(at('by the end of the week'), '2026-12-18')
  assert.equal(at('ASAP'), null)
  assert.equal(findDeadline('by 2026-02-30', NOW)?.date, null, 'a date that does not exist is not a date')
  assert.equal(findDeadline('by 2026-02-30', NOW)?.phrase, 'by 2026-02-30')
  assert.equal(findDeadline('20 pcs cable by Friday please', NOW)?.rest, '20 pcs cable please')
  assert.equal(findDeadline('10 headsets by Friday. Thanks!', NOW)?.rest, '10 headsets. Thanks!')
})
