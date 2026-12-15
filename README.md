# sales-desk

An operations target for a sales rep voice agent, as an ACRYL Blend. A box made from this repository offers four operations to other boxes and agents through the WebBoxes broker. **It sends nothing:** an invoice is a draft a person sends, an email is a draft in the box's outbox, a request for quotation is a record.

| Operation | Access | What it does |
|---|---|---|
| `inventory.lookup` | read | items matching a query, with stock and net price |
| `invoice.create` | write | a DRAFT invoice from customer and lines (SKU, quantity); stock is checked, not reserved |
| `email.send` | write | an email queued as a DRAFT in the outbox |
| `rfq.create` | write | free text of a request for quotation into items, quantities and a deadline, plus a summary |

The exact names, inputs, answers and refusals are in `blend.yaml` (under `spec.offers`) and in WebBoxes' `docs/sales-desk-operations.md`. A person reviews the drafts at `/app/sales-desk/desk` (also linked from the home page).

## Layout

- `plugins/sales-desk/domain.ts`: the four operations as pure functions over the desk's data and a clock (no server, no network, nothing that can send).
- `plugins/sales-desk/seed.ts`: the starting stock (15 office-supply items, net prices in EUR, 21 % VAT).
- `plugins/sales-desk/store.ts`: the data file `sales-desk.json` in the app's home, written whole through a temporary file and a rename.
- `plugins/sales-desk/routes.ts` and `index.ts`: `POST /sales-desk/operations/<name>` and the review page; mounted by the row `sales-desk` in `blend.yaml`.
- `test/sales-desk-*.test.ts`: `npm test`.

Made 2026-12-15 for the dysprosium sandbox; the data is invented.
