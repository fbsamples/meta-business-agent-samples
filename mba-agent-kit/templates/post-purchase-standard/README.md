# Standard post-purchase support template

A tested starting point for a WhatsApp agent that helps customers after they buy: where is my
order, change or cancel, return / exchange / refund, invoice, warranty, something went wrong, and a
support case. It goes further than the basic `post-purchase` template: seven core tools plus four
optional ones (exchange in chat, invoice, warranty claim and status), a confirm-before-write flow,
rules learned from production conversations, and 50+ eval scenarios in English, Spanish and
Portuguese. Verify every API contract in the reference before deploying.

## What you get

| File | Purpose |
|---|---|
| `agent.yaml` | Settings, business info, ten skills, FAQs, help-center crawl, allowlist, eight WhatsApp UI components (welcome menu, order and option lists, status card, choice, confirm and case-offer buttons, link button), and the `orders` connector with eleven tools (remove the optional ones your API doesn't support) |
| `skills/*.md` | The skill bodies. Put your business's rules in `skills/business-setup.md`; leave the others as they are |
| `openapi.yaml` | The tool contract: requests, responses and errors for all eleven tools |
| `evals/*.yaml` | Scenarios written against the mock's synthetic orders |
| `faqs.yaml` | Starter FAQs to replace with your real answers |
| `mock-backend/` | The contract implemented with synthetic orders, for development before your own API is ready (Node 18+) |

**WhatsApp UI.** `mba apply` creates the eight components. Buttons and lists render once Meta turns on WhatsApp UI rendering for your number: ask your Meta contact. Until then the agent offers the same choices as text, and `mba test` shows the components either way, so check a real WhatsApp chat before go-live.

## The tools

| Tool | What it does |
|---|---|
| `order_lookup` | The customer's recent orders, or one order by number, with items, status and the actions allowed |
| `shipping_tracking` | Shipments for an order: status, expected date, delay reason, tracking link |
| `eligibility_check` | Whether an action (cancel, return, exchange, change delivery, warranty) is allowed, the fee and refund, exchange options or warranty issue types, and a single-use confirmation token |
| `cancel_order` | Cancels, with the confirmation token |
| `create_return` | Starts a return, with the confirmation token |
| `refund_status` | Refunds for an order or return: amount, method, status, date |
| `create_support_request` | Opens a support case with a summary and category |
| `create_exchange` (optional) | Exchanges an item for another size or colour, with the confirmation token; an option that costs more ends in a payment link |
| `get_invoice` (optional) | The order's invoice link, or why there isn't one yet |
| `create_warranty_claim` (optional) | Files a warranty claim, with the confirmation token |
| `warranty_claim_status` (optional) | Warranty claims and their status, with the reason on a rejection |

Safety rules built into the tools and skills:

- **The phone comes from the platform.** Every tool binds the customer's number with the
  `WHATSAPP_PHONE_NUMBER` macro; the model never types it. Your API returns nothing for orders
  that aren't that customer's.
- **Check, read back, confirm, then write.** `eligibility_check` mints a single-use token bound to
  the customer, action, items, fee and refund. Writes refuse without it, and the skills only write
  after the customer clearly says yes.
- **Retries never act twice.** Writes are idempotent.
- **One write result.** Every write returns an outcome and a reference; the agent only says "done"
  for a completed or accepted outcome with a reference.
- **Real errors.** HTTP error codes with a reason, never HTTP 200 with an error inside.

## Connect your order API

If your API differs from the contract, change each tool's `request_definition` in `agent.yaml`
(method, path, parameter names), not the skills. Keep the phone parameter's `binding`. When the
response shape differs, add a `transformation_spec` to the tool so the agent still receives the
contract's fields (see `openapi.yaml`). If an action has no endpoint, remove that tool and tell the
customer in `skills/business-setup.md` that it isn't offered in chat.

## No order API yet? Use the mock backend

1. Start the mock with the same key you put in `.env` as `ORDERS_API_KEY`:
   ```bash
   cd templates/post-purchase-standard/mock-backend
   MOCK_API_KEY=<value of ORDERS_API_KEY> node server.mjs
   ```
2. Expose it with a Cloudflare quick tunnel: `cloudflared tunnel --url http://localhost:8080`.
3. Set the connector's `base_url` in `agent.yaml` to the tunnel URL plus `/api/v1`.
4. Every caller gets the same twelve synthetic order stories on first contact (a delayed delivery,
   a cancellable order, a returnable bag, a refund in progress, a shirt to exchange, appliances
   under warranty, and more). `POST /api/v1/orders/reset`
   re-seeds them.

Agent test runs have no customer phone. For those runs only, start the mock with
`--demo-phone +15555550100` so requests without a phone use that demo caller. Never use it behind
an agent that real customers can reach, and never put real customer records in the mock.

Run the mock's contract tests with `npm test` in `mock-backend/`.

## Steps

1. `mba init --template post-purchase-standard`, then replace every `TODO` in `agent.yaml`,
   `faqs.yaml` and `skills/business-setup.md`.
2. Set `base_url`: your own API, or the tunnel URL from the section above. Add your testers'
   WhatsApp numbers to `allowlist` (digits with country code, e.g. `+14155550123`).
3. `mba plan`, review, `mba apply --plan-id … --yes` after explicit confirmation.
4. `mba run-tool orders order_lookup --input '{}'` to check the connector.
5. `mba eval` until every scenario passes; read each transcript against its `success_criteria`.
   The scenarios use the mock's synthetic orders; on your own API, rewrite them around your test orders.
6. Before going live: handoff goes to a team that answers, follow-ups are one nudge after 15-30
   minutes, and no survey is sent while a delay, a support case or the agent's own question is open.
7. Go live gradually: allowlisted numbers first, then `ai_audience: EVERYONE`.
