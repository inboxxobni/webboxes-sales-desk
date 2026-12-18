import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { callChecksFromEnv, salesDeskRoutes } from './routes.ts'
import { fileStore } from './store.ts'

export const name = 'sales-desk'
export const inject = ['router', 'appInstance', 'home']

/**
 * The sales desk (an operations target for the sales rep voice agent): `inventory.lookup`, `invoice.create`, `email.send` and `rfq.create`, declared in blend.yaml under spec.offers and answered at
 * `/sales-desk/operations/<name>`; a page for a person at `/sales-desk/desk`. Its data is the file `sales-desk.json` in the app's home, so it survives a restart. Nothing here sends an email or an invoice: both are drafts.
 */
export function apply(ctx: Context) {
  const store = fileStore(join(ctx.appInstance.home, 'sales-desk.json'))

  // one mount of its own: the routes are /sales-desk/operations/<name> and /sales-desk/desk (the frame adds /app in front)
  ctx.router.route('/sales-desk', salesDeskRoutes(store, () => new Date(), callChecksFromEnv(process.env)))
  ctx.effect(() =>
    ctx.home.widget({
      id: 'sales-desk',
      title: 'Sales desk',
      render: () => {
        const desk = store.read()

        return `<p>${desk.invoices.length} draft invoices, ${desk.outbox.length} email drafts, ${desk.rfqs.length} requests for quotation. <a href="./sales-desk/desk">Review them</a>.</p>`
      },
    }),
  )
}
