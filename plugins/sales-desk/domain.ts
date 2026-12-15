import { CURRENCY, type Item, SEED_ITEMS, TAX_RATE } from './seed.ts'

/**
 * The sales desk's four operations, as pure functions over a `Desk` (its data) and a clock. No server, no file, no network: the plugin gives them a store and routes, and the tests give them a desk in memory.
 * Money is whole cents inside and a number of euros (two decimals) in every answer. Nothing here sends anything: an invoice and an email are DRAFTS a person reviews, and an RFQ is a record.
 */

/** A refusal the caller is told in words: a short code, a sentence, and the HTTP status the route answers with. */
export class Refusal extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 422) {
    super(message)
    this.code = code
    this.status = status
  }
}

export type Caller = { box?: string; person?: string; rule?: string }
export type InvoiceLine = { sku: string; name: string; quantity: number; unit_price_cents: number; line_total_cents: number }
export type Invoice = {
  id: string
  status: 'draft'
  created_at: string
  customer: string
  lines: InvoiceLine[]
  subtotal_cents: number
  tax_cents: number
  total_cents: number
  caller: Caller
  fingerprint: string
}
export type Mail = { id: string; status: 'draft'; created_at: string; to: string; subject: string; body: string; caller: Caller }
export type RfqItem = { line: number; description: string; quantity: number; quantity_assumed: boolean; matched_sku: string | null; matched_name: string | null; unit_price_cents: number | null; in_stock: boolean | null }
export type Rfq = { id: string; status: 'new'; created_at: string; customer: string; text: string; items: RfqItem[]; deadline: string | null; deadline_text: string | null; unparsed: string[]; summary: string; caller: Caller }
export type Desk = {
  version: 1
  counters: { invoice: number; mail: number; rfq: number }
  inventory: Item[]
  invoices: Invoice[]
  outbox: Mail[]
  rfqs: Rfq[]
  /** idempotency key -> the invoice it made */
  keys: Record<string, string>
}

/** How many drafts and records a desk keeps: a runaway caller cannot fill the disk. A person clears them. */
export const LIMITS = { invoices: 2000, outbox: 2000, rfqs: 2000, keys: 5000 }

export const newDesk = (): Desk => ({
  version: 1,
  counters: { invoice: 0, mail: 0, rfq: 0 },
  inventory: SEED_ITEMS.map((i) => ({ ...i, tags: [...i.tags] })),
  invoices: [],
  outbox: [],
  rfqs: [],
  keys: {},
})

const euros = (cents: number): number => Math.round(cents) / 100
const pad = (n: number): string => String(n).padStart(4, '0')
const fold = (text: string): string => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
const terms = (text: string): string[] => fold(text).split(/[^a-z0-9.+-]+/u).filter((t) => t.length > 0)

/** Whether every term of the query is in the item's SKU, name or tags (a term that is a number must match a whole word: "2" is not in "27"). */
function matches(item: Item, query: string[]): boolean {
  const words = new Set([...terms(item.sku), ...terms(item.name), ...item.tags.flatMap(terms)])
  const hay = fold(`${item.sku} ${item.name} ${item.tags.join(' ')}`)

  // a word also matches in the singular: "headsets" finds the headset
  return query.every((q) => (/^\d+$/u.test(q) ? words.has(q) : hay.includes(q) || (q.length > 3 && q.endsWith('s') && hay.includes(q.slice(0, -1)))))
}

function rank(item: Item, query: string[], whole: string): number {
  const sku = fold(item.sku)
  const name = fold(item.name)

  if (sku === whole) return 0
  if (name === whole) return 1
  if (name.startsWith(whole)) return 2
  if (query.every((q) => name.includes(q))) return 3
  return 4
}

const itemView = (i: Item) => ({ sku: i.sku, name: i.name, stock: i.stock, in_stock: i.stock > 0, price: euros(i.price_cents), currency: CURRENCY })

/** inventory.lookup: the items matching a query (every word of it), best matches first, with stock and net price. */
export function inventoryLookup(desk: Desk, input: { query: string; limit?: number; in_stock_only?: boolean }) {
  const query = terms(input.query)

  if (!query.length) throw new Refusal('empty_query', 'Give at least one word to look for: a name, a kind of item or a SKU.')

  const whole = fold(input.query).trim()
  const found = desk.inventory
    .filter((i) => matches(i, query) && (!input.in_stock_only || i.stock > 0))
    .sort((a, b) => rank(a, query, whole) - rank(b, query, whole) || a.name.localeCompare(b.name))
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), 50)

  return {
    query: input.query,
    total_matches: found.length,
    items: found.slice(0, limit).map(itemView),
    ...(found.length === 0 ? { message: `Nothing in the catalogue matches "${input.query}". Try fewer or different words.` } : {}),
    ...(found.length > limit ? { message: `Showing the first ${limit} of ${found.length}. Add a word to narrow it down.` } : {}),
  }
}

function room(list: unknown[], max: number, what: string): void {
  if (list.length >= max) throw new Refusal('desk_full', `The desk already holds ${max} ${what}. A person has to clear some before more can be made.`, 409)
}

const clean = (text: string): string => text.replace(/\s+/gu, ' ').trim()

/** invoice.create: a DRAFT invoice for a customer from lines of SKU and quantity. The stock is checked, not reserved: a draft takes nothing from the shelf. A key makes a retry return the same draft. */
export function invoiceCreate(
  desk: Desk,
  input: { customer: string; lines: { sku: string; quantity: number }[]; idempotency_key?: string },
  now: Date,
  caller: Caller = {},
) {
  const customer = clean(input.customer)

  if (!customer) throw new Refusal('no_customer', 'Say who the invoice is for.')
  if (!input.lines.length) throw new Refusal('no_lines', 'An invoice needs at least one line.')

  // the same SKU twice is one line with the quantities added
  const wanted = new Map<string, number>()

  for (const line of input.lines) {
    const sku = line.sku.trim().toUpperCase()

    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 10_000)
      throw new Refusal('bad_quantity', `The quantity of ${sku} must be a whole number from 1 to 10000.`)

    wanted.set(sku, (wanted.get(sku) ?? 0) + line.quantity)
  }

  const fingerprint = JSON.stringify({ customer, lines: [...wanted].sort(([a], [b]) => a.localeCompare(b)) })
  const key = input.idempotency_key?.trim()

  if (key) {
    const existing = desk.keys[key] && desk.invoices.find((i) => i.id === desk.keys[key])

    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Refusal('idempotency_conflict', `The key ${key} was already used for a different invoice (${existing.id}). Use a new key for a different invoice.`, 409)

      return { ...invoiceView(existing), replayed: true }
    }
  }

  const lines: InvoiceLine[] = []

  for (const [sku, quantity] of wanted) {
    const item = desk.inventory.find((i) => i.sku === sku)

    if (!item) throw new Refusal('unknown_sku', `There is no item with the SKU ${sku}. Use inventory.lookup to find the right SKU.`)
    if (item.stock < quantity)
      throw new Refusal(
        'insufficient_stock',
        item.stock === 0
          ? `${item.name} (${sku}) is out of stock, so it cannot go on an invoice. Offer something else, or create a request for quotation.`
          : `Only ${item.stock} of ${item.name} (${sku}) are in stock, and ${quantity} were asked for. Ask for ${item.stock} or fewer, or create a request for quotation.`,
      )

    lines.push({ sku, name: item.name, quantity, unit_price_cents: item.price_cents, line_total_cents: item.price_cents * quantity })
  }

  room(desk.invoices, LIMITS.invoices, 'draft invoices')

  const subtotal = lines.reduce((sum, l) => sum + l.line_total_cents, 0)
  const tax = Math.round(subtotal * TAX_RATE)

  desk.counters.invoice += 1

  const invoice: Invoice = {
    id: `INV-D-${pad(desk.counters.invoice)}`,
    status: 'draft',
    created_at: now.toISOString(),
    customer,
    lines,
    subtotal_cents: subtotal,
    tax_cents: tax,
    total_cents: subtotal + tax,
    caller,
    fingerprint,
  }

  desk.invoices.push(invoice)

  if (key) {
    if (Object.keys(desk.keys).length >= LIMITS.keys) delete desk.keys[Object.keys(desk.keys)[0]!]
    desk.keys[key] = invoice.id
  }

  return { ...invoiceView(invoice), replayed: false }
}

export function invoiceView(i: Invoice) {
  return {
    invoice_id: i.id,
    status: i.status,
    customer: i.customer,
    lines: i.lines.map((l) => ({ sku: l.sku, name: l.name, quantity: l.quantity, unit_price: euros(l.unit_price_cents), line_total: euros(l.line_total_cents) })),
    subtotal: euros(i.subtotal_cents),
    tax_rate: TAX_RATE,
    tax: euros(i.tax_cents),
    total: euros(i.total_cents),
    currency: CURRENCY,
    note: 'This is a draft. A person reviews it and sends it; nothing has been sent to the customer.',
  }
}

const ADDRESS = /^[^\s@<>"',;:\\()[\]]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/u

/** email.send: queues an email in the outbox as a DRAFT. Nothing is ever sent from the desk: a person reviews the drafts and sends them from their own mail. */
export function emailSend(desk: Desk, input: { to: string; subject: string; body: string }, now: Date, caller: Caller = {}) {
  const to = input.to.trim()

  if (!ADDRESS.test(to) || to.length > 254) throw new Refusal('bad_address', `"${input.to.slice(0, 80)}" is not an email address I can queue a draft for. Give one address, like name@example.com.`)
  if (/[\r\n]/u.test(input.subject)) throw new Refusal('bad_subject', 'The subject is one line.')

  const subject = clean(input.subject)

  if (!subject) throw new Refusal('no_subject', 'An email needs a subject.')
  if (!input.body.trim()) throw new Refusal('no_body', 'An email needs some text.')

  room(desk.outbox, LIMITS.outbox, 'email drafts')
  desk.counters.mail += 1

  const mail: Mail = { id: `MAIL-D-${pad(desk.counters.mail)}`, status: 'draft', created_at: now.toISOString(), to, subject, body: input.body, caller }

  desk.outbox.push(mail)

  return { outbox_id: mail.id, status: mail.status, to: mail.to, subject: mail.subject, note: 'Queued as a draft in the outbox. Nothing is sent from the sales desk: a person reviews the draft and sends it.' }
}

// ---- rfq.create: free text of a request for quotation into items, quantities and a deadline ----

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const MONTH_ALT = MONTHS.map((m) => m.slice(0, 3)).join('|')
const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, hundred: 100 }

const isoDay = (d: Date): string => d.toISOString().slice(0, 10)
const addDays = (d: Date, days: number): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days))

function realDate(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d))

  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? isoDay(date) : null
}

/** The first deadline in a text: the phrase as written, the day it means (YYYY-MM-DD) and the text without it. Days are counted from `now` in UTC; a date without a year is the next one that is not in the past. */
export function findDeadline(text: string, now: Date): { phrase: string; date: string | null; rest: string } | null {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const lead = String.raw`(?:(?:no later than|not later than|latest by|deadline(?: is)?|due(?: by)?|needed by|by|before|until|till|on)\s*:?\s*)`
  const nextYear = (m: number, d: number): string | null => {
    const first = realDate(today.getUTCFullYear(), m, d)

    return first && first >= isoDay(today) ? first : realDate(today.getUTCFullYear() + 1, m, d)
  }
  const tries: { re: RegExp; resolve: (m: RegExpMatchArray) => string | null }[] = [
    { re: new RegExp(`${lead}(\\d{4})-(\\d{2})-(\\d{2})\\b`, 'iu'), resolve: (m) => realDate(+m[1]!, +m[2]!, +m[3]!) },
    { re: new RegExp(`${lead}(\\d{1,2})\\.\\s?(\\d{1,2})\\.\\s?(\\d{4})\\b`, 'iu'), resolve: (m) => realDate(+m[3]!, +m[2]!, +m[1]!) },
    { re: new RegExp(`${lead}(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_ALT})[a-z]*\\.?(?:,?\\s+(\\d{4}))?\\b`, 'iu'), resolve: (m) => { const mo = MONTHS.findIndex((x) => x.startsWith(m[2]!.toLowerCase())) + 1; return m[3] ? realDate(+m[3], mo, +m[1]!) : nextYear(mo, +m[1]!) } },
    { re: new RegExp(`${lead}(${MONTH_ALT})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'iu'), resolve: (m) => { const mo = MONTHS.findIndex((x) => x.startsWith(m[1]!.toLowerCase())) + 1; return m[3] ? realDate(+m[3], mo, +m[2]!) : nextYear(mo, +m[2]!) } },
    { re: new RegExp(`${lead}(?:next\\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\\b`, 'iu'), resolve: (m) => { const want = WEEKDAYS.indexOf(m[1]!.toLowerCase()); const ahead = (want - today.getUTCDay() + 7) % 7 || 7; return isoDay(addDays(today, ahead)) } },
    { re: new RegExp(`${lead}(tomorrow)\\b`, 'iu'), resolve: () => isoDay(addDays(today, 1)) },
    { re: new RegExp(`${lead}(?:the\\s+)?end of (?:the\\s+)?(week|month)\\b`, 'iu'), resolve: (m) => (m[1]!.toLowerCase() === 'week' ? isoDay(addDays(today, (5 - today.getUTCDay() + 7) % 7)) : isoDay(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)))) },
    { re: /\b(?:within|in)\s+(\d{1,3})\s+(day|week)s?\b/iu, resolve: (m) => isoDay(addDays(today, +m[1]! * (m[2]!.toLowerCase() === 'week' ? 7 : 1))) },
  ]
  let best: { index: number; phrase: string; date: string | null } | null = null

  for (const { re, resolve } of tries) {
    const m = re.exec(text)

    if (m && m.index !== undefined && (!best || m.index < best.index)) best = { index: m.index, phrase: m[0].trim(), date: resolve(m) }
  }

  if (!best) return null

  // the text without the phrase, with the space the phrase leaves before a full stop or a comma closed up
  const rest = clean(`${text.slice(0, best.index)} ${text.slice(best.index + best.phrase.length)}`).replace(/\s+([.,!?;:])/gu, '$1')

  return { phrase: best.phrase, date: best.date, rest }
}

const FILLER = /^(?:hi|hello|dear [a-z ]+|please|kindly|we(?:'d| would)? (?:like|need|want|require)(?: to (?:order|buy|get))?|i(?:'d| would)? (?:like|need|want)(?: to (?:order|buy|get))?|could you (?:please )?(?:quote|send|offer)|can you (?:please )?(?:quote|send|offer)|please quote|quote(?: us| me)?(?: for)?|quotation|request for quotation|rfq|looking for|we are looking for|price (?:for|of)|offer for)\b[,:\s-]*/iu

/** The greeting and the "we would like" that come before an item, taken off one after the other ("Hi, we need ..." has two). */
function stripFiller(text: string): string {
  let out = clean(text)

  for (let i = 0; i < 5; i += 1) {
    const next = clean(out.replace(FILLER, ''))

    if (next === out) break
    out = next
  }

  return out
}

/** Splits a request into the pieces that name one thing each: lines, semicolons and sentences first; inside a piece, a comma or "and" ends an item when a quantity follows it ("20 cables, 5 monitors and 10 headsets"), and a piece with no quantity at all is a list ("laptop stand and webcam"). */
function pieces(text: string): string[] {
  // lines, semicolons and the end of a sentence (a full stop, ! or ? followed by a space or the end: "2.5 m" is not one)
  const lines = text.split(/[\n;]+|(?<=\S)[.!?]+(?=\s|$)/u).map(clean).filter(Boolean)
  const number = `(?:\\d|(?:${Object.keys(NUMBER_WORDS).join('|')})\\s)`
  const beforeQuantity = new RegExp(`\\s*(?:,|\\band\\b|&)\\s+(?=${number})`, 'iu')
  const anyList = /\s*(?:,|\band\b|&)\s+/iu
  const hasQuantity = new RegExp(`(?:^|\\s)${number}`, 'iu')

  return lines.flatMap((line) => {
    const parts = hasQuantity.test(line) ? line.split(beforeQuantity) : line.split(anyList)

    return parts.map(clean).filter(Boolean)
  })
}

function quantityOf(piece: string): { quantity: number; rest: string; assumed: boolean } {
  const lead = /^(\d{1,6})\s*(?:x|×|pcs\.?|pieces?|units?|items?|of)?\s+(?:of\s+)?(.+)$/iu.exec(piece)

  if (lead) return { quantity: +lead[1]!, rest: clean(lead[2]!), assumed: false }

  const word = /^([a-z]+)\s+(.+)$/iu.exec(piece)

  if (word && NUMBER_WORDS[word[1]!.toLowerCase()] !== undefined) return { quantity: NUMBER_WORDS[word[1]!.toLowerCase()]!, rest: clean(word[2]!), assumed: false }

  const trailing = /^(.+?)\s*(?:x|×)\s*(\d{1,6})$/iu.exec(piece)

  if (trailing) return { quantity: +trailing[2]!, rest: clean(trailing[1]!), assumed: false }

  return { quantity: 1, rest: piece, assumed: true }
}

/** rfq.create: a request for quotation in free text, as items with quantities and a deadline, each item matched to the catalogue when it clearly is one. A person quotes it; nothing is promised. */
export function rfqCreate(desk: Desk, input: { customer: string; text: string }, now: Date, caller: Caller = {}) {
  const customer = clean(input.customer)

  if (!customer) throw new Refusal('no_customer', 'Say who the request is from.')
  if (!input.text.trim()) throw new Refusal('no_text', 'The request is empty. Say what the customer wants.')

  const dated = findDeadline(input.text, now)
  const body = dated ? dated.rest : input.text
  const items: RfqItem[] = []
  const unparsed: string[] = []

  for (const raw of pieces(body)) {
    const piece = stripFiller(raw).replace(/[.!?]+$/u, '')

    if (!piece || /^(?:thanks?|thank you|regards|best|cheers)\b/iu.test(piece)) continue

    const { quantity, rest, assumed } = quantityOf(piece)
    const description = stripFiller(rest)

    // nothing left after the greeting and the "please quote" is not an item and is not worth a person's attention either
    if (!/[a-z0-9]/iu.test(description)) continue

    if (description.length < 3 || terms(description).every((t) => /^(?:the|a|an|some|for|to|of|and|we|need|please|too|quote|quotation)$/u.test(t))) {
      unparsed.push(raw)
      continue
    }

    const query = terms(description)
    const found = query.length ? desk.inventory.filter((i) => matches(i, query)).sort((a, b) => rank(a, query, fold(description)) - rank(b, query, fold(description))) : []
    // a match only when one item clearly is what was asked for: a single hit, or the best hit's name starts with it
    const hit = found.length === 1 || (found.length > 1 && rank(found[0]!, query, fold(description)) <= 2) ? found[0]! : null

    // no number and nothing in the catalogue: a short noun phrase is an item for a person to price, a sentence is not an item at all
    if (assumed && !hit && (description.split(' ').length > 4 || /^(?:the|this|that|these|those|our|my|we|i|it|there|what|how|when|why)\b/iu.test(description))) {
      unparsed.push(raw)
      continue
    }

    items.push({
      line: items.length + 1,
      description,
      quantity,
      quantity_assumed: assumed,
      matched_sku: hit?.sku ?? null,
      matched_name: hit?.name ?? null,
      unit_price_cents: hit?.price_cents ?? null,
      in_stock: hit ? hit.stock >= quantity : null,
    })
  }

  // nothing readable is not a request: no record is made, and the caller is told what to ask the customer
  if (!items.length)
    throw new Refusal(
      'no_items',
      unparsed.length
        ? `I could not read an item with a quantity in that text (not understood: ${unparsed.slice(0, 3).map((u) => `"${u.slice(0, 60)}"`).join(', ')}). Ask the customer which items they want and how many, then try again.`
        : 'I could not read any item in that text. Ask the customer which items they want and how many, then try again.',
    )

  room(desk.rfqs, LIMITS.rfqs, 'requests for quotation')
  desk.counters.rfq += 1

  const units = items.reduce((sum, i) => sum + i.quantity, 0)
  const matched = items.filter((i) => i.matched_sku).length
  const summary =
    `Request for quotation from ${customer}: ${items.length} item${items.length === 1 ? '' : 's'} (${units} unit${units === 1 ? '' : 's'})` +
    `${dated ? (dated.date ? `, wanted by ${dated.date}` : `, with a deadline I could not read ("${dated.phrase}")`) : ', no deadline given'}` +
    `; ${matched} of ${items.length} found in the catalogue${unparsed.length ? `; ${unparsed.length} part${unparsed.length === 1 ? '' : 's'} of the text could not be read as an item` : ''}.`
  const rfq: Rfq = {
    id: `RFQ-${pad(desk.counters.rfq)}`,
    status: 'new',
    created_at: now.toISOString(),
    customer,
    text: input.text,
    items,
    deadline: dated?.date ?? null,
    deadline_text: dated?.phrase ?? null,
    unparsed,
    summary,
    caller,
  }

  desk.rfqs.push(rfq)

  return rfqView(rfq)
}

export function rfqView(r: Rfq) {
  return {
    rfq_id: r.id,
    status: r.status,
    customer: r.customer,
    items: r.items.map((i) => ({
      line: i.line,
      description: i.description,
      quantity: i.quantity,
      quantity_assumed: i.quantity_assumed,
      matched_sku: i.matched_sku,
      matched_name: i.matched_name,
      unit_price: i.unit_price_cents === null ? null : euros(i.unit_price_cents),
      in_stock: i.in_stock,
    })),
    deadline: r.deadline,
    deadline_text: r.deadline_text,
    unparsed: r.unparsed,
    summary: r.summary,
    currency: CURRENCY,
    note: 'A record for a person to quote. No price or delivery has been promised to the customer.',
  }
}
