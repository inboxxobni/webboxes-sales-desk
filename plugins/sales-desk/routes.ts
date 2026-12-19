import { Acryl } from '@acryldev/blends'
import { createKit } from '@acryldev/webboxes-kit'
import { verifyCall } from './call-signature.ts'
import { type Caller, type Desk, LIMITS, Refusal, emailSend, inventoryLookup, invoiceCreate, rfqCreate } from './domain.ts'
import { CURRENCY, SEED_ITEMS } from './seed.ts'
import type { DeskStore } from './store.ts'

/**
 * The sales desk's routes. `POST /operations/<name>` (mounted under /sales-desk) answers the four operations the manifest declares (the broker calls them with the input as the JSON body and its envelope in headers), `GET /desk` is the page
 * where a person reviews the drafts. A refusal answers 422 (409 for a conflict) with `{ error, message }`: the message is in words for the caller, and the platform passes it on.
 */
const MAX_BODY = 64 * 1024

const callerOf = (get: (name: string) => string | undefined): Caller => {
  const caller: Caller = {}

  for (const [key, header] of [['box', 'webboxes-caller-box'], ['person', 'webboxes-person'], ['rule', 'webboxes-rule']] as const) {
    const value = get(header)

    // ids only: the envelope is the platform's, and what is kept is what the platform said, cut short
    if (value && /^[0-9a-f-]{8,64}$/iu.test(value)) caller[key] = value
  }

  return caller
}

const escape = (text: unknown): string =>
  String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const money = (cents: number): string => `${(cents / 100).toFixed(2)} ${CURRENCY}`

export function deskPage(desk: Desk): string {
  const row = (cells: unknown[]) => `<tr>${cells.map((c) => `<td>${escape(c)}</td>`).join('')}</tr>`
  const table = (head: string[], rows: string[]) =>
    rows.length ? `<table><thead><tr>${head.map((h) => `<th>${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>` : '<p class="none">Nothing yet.</p>'

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sales desk</title>
<style>:root{color-scheme:light dark}body{margin:2rem auto;max-width:60rem;padding:0 1rem;font:15px/1.5 system-ui,sans-serif}h2{margin-top:2rem}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #8884;padding:.35rem .5rem;text-align:left;vertical-align:top}.none{opacity:.7}</style></head><body>
<h1>Sales desk</h1>
<p>What callers have made here. Drafts are for a person to review and send: this desk sends nothing.</p>
<h2>Your actions</h2>
<form method="post" action="desk/outbox/clear"><button type="submit">Clear the email drafts</button> <small>needs Prompt access to this box</small></form>
<form method="post" action="desk/settings/reset-stock"><button type="submit">Reset the stock to its first values</button> <small>needs Admin access to this box</small></form>
<h2>Draft invoices (${desk.invoices.length})</h2>
${table(['Draft', 'Customer', 'Lines', 'Total', 'Made'], desk.invoices.slice(-50).reverse().map((i) => row([i.id, i.customer, i.lines.map((l) => `${l.quantity} x ${l.sku}`).join(', '), money(i.total_cents), i.created_at])))}
<h2>Email drafts in the outbox (${desk.outbox.length})</h2>
${table(['Draft', 'To', 'Subject', 'Made'], desk.outbox.slice(-50).reverse().map((m) => row([m.id, m.to, m.subject, m.created_at])))}
<h2>Requests for quotation (${desk.rfqs.length})</h2>
${table(['Request', 'Customer', 'Summary', 'Deadline'], desk.rfqs.slice(-50).reverse().map((r) => row([r.id, r.customer, r.summary, r.deadline ?? '-'])))}
<h2>Stock (${desk.inventory.length} items)</h2>
${table(['SKU', 'Item', 'In stock', 'Price (net)'], desk.inventory.map((i) => row([i.sku, i.name, i.stock, money(i.price_cents)])))}
</body></html>`
}

/**
 * How the desk checks that a call really comes from the platform's broker (WebBoxes spec 001 TD-013): the box's WEBBOXES_WEBHOOK_SECRET, and for this release
 * WEBBOXES_ALLOW_UNSIGNED_CALLS=1 accepts a call with no signature headers at all. Without a secret (a laptop) nothing can be checked and nothing is.
 */
export type CallChecks = { secret: string; allowUnsigned?: boolean }

export function callChecksFromEnv(env: Record<string, string | undefined>): CallChecks | undefined {
  return env.WEBBOXES_WEBHOOK_SECRET ? { secret: env.WEBBOXES_WEBHOOK_SECRET, allowUnsigned: env.WEBBOXES_ALLOW_UNSIGNED_CALLS === '1' } : undefined
}

/**
 * Whether the person signed in on a request may do something here, decided by the platform and not by this Blend (WebBoxes spec 028 FR-009): the kit asks the
 * platform with the request's `webboxes-person-proof`; on a laptop the kit's local provider answers yes. A test passes its own answer.
 */
export type May = (request: Request, permission: string) => Promise<boolean>

let kit: ReturnType<typeof createKit> | undefined
const platformMay: May = (request, permission) => (kit ??= createKit()).permissions.may(request, permission)

export function salesDeskRoutes(store: DeskStore, clock: () => Date = () => new Date(), checks?: CallChecks, may: May = platformMay): Acryl {
  // call ids accepted inside the window, forgotten after it
  const accepted = new Map<string, number>()
  const seen = {
    has: (id: string) => accepted.has(id),
    add: (id: string) => {
      const now = Date.now()

      for (const [known, at] of accepted) if (now - at > 600_000) accepted.delete(known)
      accepted.set(id, now)
    },
  }

  const refusal = (c: { json: (body: unknown, status: number) => Response }, error: Refusal) => c.json({ error: error.code, message: error.message }, error.status)

  return new Acryl()
    .get('/desk', (c) => c.html(deskPage(store.read())))
    // what a person does on the page: writes need Prompt access (box.edit), the settings need Admin (box.admin); the platform answers, this code only asks
    .post('/desk/outbox/clear', async (c) => {
      if (!(await may(c.req.raw, 'box.edit')))
        return c.json({ error: 'forbidden', message: 'Clearing the drafts needs Prompt access to this box.' }, 403)

      return c.json({ cleared: await store.change((desk) => desk.outbox.splice(0).length) })
    })
    .post('/desk/settings/reset-stock', async (c) => {
      if (!(await may(c.req.raw, 'box.admin')))
        return c.json({ error: 'forbidden', message: 'Resetting the stock needs Admin access to this box.' }, 403)

      return c.json({ items: await store.change((desk) => ((desk.inventory = SEED_ITEMS.map((item) => ({ ...item }))), desk.inventory.length)) })
    })
    .post('/operations/:name', async (c) => {
      const name = c.req.param('name')
      const length = Number(c.req.header('content-length') ?? 0)

      if (length > MAX_BODY) return c.json({ error: 'too_large', message: `The input is at most ${MAX_BODY / 1024} KB.` }, 413)

      const text = await c.req.text()

      // the envelope headers are the platform's voice only when the platform signed them: one generic 401 for every refusal, the reason stays in the log
      if (checks) {
        const headers: Record<string, string> = {}

        c.req.raw.headers.forEach((value, key) => {
          headers[key] = value
        })

        const verified = verifyCall({ secret: checks.secret, headers, method: 'POST', path: new URL(c.req.url).pathname, body: text, now: Math.floor(clock().getTime() / 1000), seen, allowUnsigned: checks.allowUnsigned })

        if (!verified.ok) {
          console.warn(`sales-desk: a call was refused (${verified.reason})`)

          return c.json({ error: 'unauthorized', message: 'This call is not signed by the platform.' }, 401)
        }
      }

      if (text.length > MAX_BODY) return c.json({ error: 'too_large', message: `The input is at most ${MAX_BODY / 1024} KB.` }, 413)

      let input: Record<string, unknown>

      try {
        const parsed: unknown = text.trim() ? JSON.parse(text) : {}

        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')

        input = parsed as Record<string, unknown>
      } catch {
        return c.json({ error: 'bad_json', message: 'The input is a JSON object.' }, 400)
      }

      const caller = callerOf((header) => c.req.header(header))
      const text_ = (key: string): string => (typeof input[key] === 'string' ? (input[key] as string) : '')

      try {
        switch (name) {
          case 'inventory.lookup':
            return c.json(
              await store.change((desk) =>
                inventoryLookup(desk, {
                  query: text_('query'),
                  ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
                  ...(input.in_stock_only === true ? { in_stock_only: true } : {}),
                }),
              ),
            )
          case 'invoice.create': {
            const lines = Array.isArray(input.lines) ? input.lines : []
            const parsed = lines.map((l) => ({ sku: typeof l?.sku === 'string' ? l.sku : '', quantity: typeof l?.quantity === 'number' ? l.quantity : Number.NaN }))

            if (parsed.length > 50) throw new Refusal('too_many_lines', 'An invoice has at most 50 lines. Split it in two.')

            return c.json(await store.change((desk) => invoiceCreate(desk, { customer: text_('customer'), lines: parsed, ...(text_('idempotency_key') ? { idempotency_key: text_('idempotency_key') } : {}) }, clock(), caller)))
          }
          case 'email.send':
            return c.json(await store.change((desk) => emailSend(desk, { to: text_('to'), subject: text_('subject'), body: text_('body') }, clock(), caller)))
          case 'rfq.create':
            return c.json(await store.change((desk) => rfqCreate(desk, { customer: text_('customer'), text: text_('text') }, clock(), caller)))
          default:
            return c.json({ error: 'unknown_operation', message: `The sales desk has no operation ${name.slice(0, 60)}. It offers inventory.lookup, invoice.create, email.send and rfq.create.` }, 404)
        }
      } catch (error) {
        if (error instanceof Refusal) return refusal(c, error)

        throw error
      }
    })
}

export { LIMITS }
