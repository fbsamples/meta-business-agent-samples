// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// post-purchase-mock HTTP layer (post-purchase tool contract v0.1 + v0.2 optional
// tools: exchange in chat, invoice, warranty), shared by the
// read and write Lambdas. Storage is injected (see store_aurora.mjs and
// store_memory.mjs), so the handlers run unchanged in Lambda and in the
// dependency-free tests.
//
// Store contract (order records are { order, rev }; rev is an opaque token
// that changes on every write):
//   list(scope)                                    -> Promise<record[]>
//   get(scope, orderNumber)                        -> Promise<record | null>
//   put(scope, order, { ifAbsent?, expectedRev?, idempotency? }) -> Promise<boolean>
//       false = a condition failed (live order present, rev changed, or the
//       idempotency key already recorded); the order and the idempotency
//       record are written in one transaction or not at all.
//   getIdempotency(scope, key)                     -> Promise<{ operation, fingerprint, status, body } | null>
//   createSupportRequest(scope, ticket, idempotency) -> Promise<boolean>
//   deleteAll(scope)                               -> Promise<void>
import { randomBytes } from "node:crypto";
import { binding, bindingMismatch, derivedIdempotencyKey, fingerprint, mintToken, tokenKey, verifyToken } from "./confirm.mjs";
import {
  ACTIONS,
  applyCancel,
  applyCancelReturn,
  applyExchange,
  applyWarrantyClaim,
  applyChangeDelivery,
  applyDelivered,
  applyReturn,
  cancelReturnConflict,
  eligibilityView,
  evaluate,
  findItem,
  invoiceView,
  isFullyCancelled,
  isFullyReceivedOrCancelled,
  isUsablePhone,
  isValidOrderNumber,
  normalizeItemId,
  normalizeOrderNumber,
  normalizePhone,
  normalizeReturnId,
  orderDetailView,
  orderListView,
  problem,
  refundStatusView,
  RETURN_ID_RE,
  SUPPORT_CATEGORIES,
  trackingView,
  validateCancelRequest,
  validateChangeDelivery,
  validateExchangeRequest,
  validateReturnRequest,
  validateSupportRequest,
  validateWarrantyClaim,
  validateWriteEnvelope,
  warrantyStatusView,
  writeResult,
} from "./rules.mjs";
import { buildSeedOrders, scopeFromPhone } from "./seed.mjs";

const BASE32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const defaultNewId = (prefix) => `${prefix}-` + Array.from(randomBytes(8), (b) => BASE32[b % BASE32.length]).join("");

const MAX_WRITE_ATTEMPTS = 5;
// Up to 25 ms per prior attempt, so racing writers spread out instead of
// colliding again on the next read.
const backoff = (attempt) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 25 * attempt)));

// Responses. Every response is no-store: reads must be fresh (contract: no
// cache longer than 60 s on status, eligibility or refund reads).
const json = (statusCode, body, extraHeaders = {}) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  body: JSON.stringify(body),
});

const problemResponse = (body) => ({
  statusCode: body.status,
  headers: { "content-type": "application/problem+json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

class ProblemError extends Error {
  constructor(body) {
    super(body.code);
    this.body = body;
  }
}
const fail = (code, overrides) => new ProblemError(problem(code, overrides));
const unwrap = (v) => {
  if (!v.ok) throw new ProblemError(v.problem);
  return v;
};

const parseBody = (event) => {
  if (event?.body === undefined || event?.body === null || event.body === "") return {};
  let raw = event.body;
  if (event.isBase64Encoded) raw = Buffer.from(raw, "base64").toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw fail("BODY_INVALID", { detail: "The body is not valid JSON, so send a JSON object." });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw fail("BODY_INVALID");
  return parsed;
};

// Routes. side: which Lambda serves the route. Literal segments are matched
// before {order_number}, mirroring API Gateway precedence. `name` is the
// OpenAPI operationId, equal to the contract tool name for tools.
const ROUTES = [
  { side: "read", method: "GET", re: /^\/orders$/, name: "order_lookup" },
  { side: "read", method: "GET", re: /^\/orders\/([^/]+)\/tracking$/, name: "shipping_tracking" },
  { side: "read", method: "GET", re: /^\/orders\/([^/]+)\/eligibility$/, name: "eligibility_check" },
  { side: "read", method: "GET", re: /^\/refunds$/, name: "refund_status" },
  { side: "read", method: "GET", re: /^\/orders\/([^/]+)\/invoice$/, name: "get_invoice" },
  { side: "read", method: "GET", re: /^\/warranty-claims$/, name: "warranty_claim_status" },
  { side: "write", method: "POST", re: /^\/orders\/reset$/, name: "reset_demo" },
  { side: "write", method: "POST", re: /^\/orders\/deliver$/, name: "simulate_delivery" },
  { side: "write", method: "POST", re: /^\/orders\/([^/]+)\/cancel$/, name: "cancel_order" },
  { side: "write", method: "POST", re: /^\/orders\/([^/]+)\/change-delivery$/, name: "change_delivery" },
  { side: "write", method: "POST", re: /^\/orders\/([^/]+)\/items\/([^/]+)\/return$/, name: "create_return" },
  { side: "write", method: "POST", re: /^\/orders\/([^/]+)\/items\/([^/]+)\/exchange$/, name: "create_exchange" },
  { side: "write", method: "POST", re: /^\/orders\/([^/]+)\/items\/([^/]+)\/warranty-claims$/, name: "create_warranty_claim" },
  { side: "write", method: "POST", re: /^\/returns\/([^/]+)\/cancel$/, name: "cancel_return" },
  { side: "write", method: "POST", re: /^\/support-requests$/, name: "create_support_request" },
];
export const ROUTE_NAMES = Object.freeze(ROUTES.map((r) => r.name));

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// Factory
// deps: { store, salt, today: () => "YYYY-MM-DD", now?: () => epoch ms,
//         currency?, newId?: (prefix) => id, log? }
export const createHandlers = (deps) => {
  const { store, salt, today } = deps;
  const currency = deps.currency ?? "USD";
  const newId = deps.newId ?? defaultNewId;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  if (!store) throw new Error("store is required");
  if (typeof salt !== "string" || salt.length < 16) throw new Error("salt must be a string of at least 16 characters");
  if (typeof today !== "function") throw new Error("today must be a function returning YYYY-MM-DD");
  const key = tokenKey(salt);
  const nowIso = () => new Date(now()).toISOString();

  const notFound = () => fail("ORDER_NOT_FOUND");

  // Lazily provision the caller's demo orders. Conditional puts: a fresh scope is
  // seeded, a partition partly past its retention is healed, a mutated order is never
  // overwritten, and two first-contact requests racing each other are harmless.
  const ensureSeeded = async (scope, day) => {
    const records = await store.list(scope);
    const have = new Set(records.map((r) => r.order.order_number));
    const missing = buildSeedOrders(scope, day, currency).filter((o) => !have.has(o.order_number));
    if (missing.length === 0) return records;
    await Promise.all(missing.map((o) => store.put(scope, o, { ifAbsent: true })));
    return store.list(scope);
  };

  const canonicalOrderNumber = (raw) => {
    const orderNumber = normalizeOrderNumber(raw);
    // A malformed number cannot match an order, and an empty or oversized key
    // makes the store throw (a 500). Answer exactly like a miss instead.
    if (!isValidOrderNumber(orderNumber)) throw notFound();
    return orderNumber;
  };

  const loadOrder = async (scope, rawOrderNumber) => {
    const rec = await store.get(scope, canonicalOrderNumber(rawOrderNumber));
    if (!rec) throw notFound();
    return rec;
  };

  // Every item id must exist in the order; one missing id is a 404.
  const requireItems = (order, ids) => {
    for (const id of ids) if (!findItem(order, id)) throw fail("ITEM_NOT_FOUND");
    return ids.map(normalizeItemId);
  };

  const findReturn = (records, rawReturnId) => {
    const id = normalizeReturnId(rawReturnId);
    if (!RETURN_ID_RE.test(id)) return null;
    for (const rec of records) {
      const item = rec.order.items.find((i) => i.return?.return_id === id);
      if (item) return { rec, item };
    }
    return null;
  };

  // Confirmation token check for a write: present (checked in the envelope),
  // issued for this caller, not expired, and bound to exactly what evaluate()
  // says now. An action that is no longer allowed is ACTION_NOT_ALLOWED.
  // The action and order are checked first, so a token for another order or
  // action is a mismatch before its item list is used for anything.
  const checkToken = (scope, token, action, order) => {
    const v = verifyToken(key, scope, token, now());
    if (!v.ok) throw fail(v.code);
    const diff = v.payload.a !== action ? "action" : v.payload.o !== order.order_number ? "order" : null;
    if (diff) throw mismatch(diff);
    return v.payload;
  };
  const mismatch = (diff) =>
    fail("CONFIRMATION_MISMATCH", {
      detail: `The confirmation_token was issued for a different ${diff} than this request now has, so call eligibility_check again, show the customer the new terms and ask for a fresh yes.`,
    });
  const requireAllowed = (elig) => {
    if (!elig.allowed) throw fail("ACTION_NOT_ALLOWED", { display_text: elig.reason_text, not_allowed_reason: elig.reason_code });
  };
  const bindingFor = (order, action, elig) =>
    binding({
      action,
      orderNumber: order.order_number,
      itemIds: elig.item_ids,
      feeMinor: elig.fee_minor,
      currency: order.currency,
      refundModeIds: elig.refund_modes.map((m) => m.id),
    });
  const requireBinding = (payload, order, action, elig) => {
    const diff = bindingMismatch(payload, bindingFor(order, action, elig));
    if (diff) throw mismatch(diff);
  };

  // Idempotent write. Each attempt: replay a recorded result for this key, or
  // load, decide and write the order together with the idempotency record
  // (one transaction, conditional on the rev read). A lost race re-runs the
  // attempt, which then finds the winner's record and replays it.
  //   load(): -> { rec } with rec = { order, rev }
  //   decide(order, rec): -> { next, status, body } (throws ProblemError to refuse)
  // idemKey is the caller's key, or null to derive one from the request and
  // its confirmation token (see derivedIdempotencyKey).
  const idempotentWrite = async ({ scope, operation, idemKey: sentKey, token, fp, load, decide, persist }) => {
    const idemKey = sentKey ?? derivedIdempotencyKey(operation, fp, token);
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      if (attempt > 0) await backoff(attempt);
      const prior = await store.getIdempotency(scope, idemKey);
      if (prior) {
        if (prior.operation !== operation || prior.fingerprint !== fp) throw fail("IDEMPOTENCY_KEY_REUSED");
        return json(prior.status, prior.body, { "idempotent-replayed": "true" });
      }
      const loaded = await load();
      const out = decide(loaded ? JSON.parse(JSON.stringify(loaded.order)) : null, loaded);
      const record = { key: idemKey, operation, fingerprint: fp, status: out.status, body: out.body };
      const written = persist
        ? await persist(out, record)
        : await store.put(scope, out.next, { expectedRev: loaded.rev, idempotency: record });
      if (written) return json(out.status, out.body);
    }
    throw fail("WRITE_CONFLICT");
  };

  const actions = {
    // ---------------------------------------------------------------- reads
    async order_lookup({ scope, day, query }) {
      const records = await ensureSeeded(scope, day);
      if (query.order_number !== undefined && query.order_number !== "") {
        const orderNumber = canonicalOrderNumber(query.order_number);
        const rec = records.find((r) => r.order.order_number === orderNumber);
        if (!rec) throw notFound();
        return json(200, orderDetailView(rec.order, day, nowIso()));
      }
      let page = 1;
      if (query.page !== undefined && query.page !== "") {
        if (!/^\d{1,4}$/.test(query.page) || Number(query.page) < 1) {
          throw fail("QUERY_INVALID", { field: "page", detail: "Send page as a whole number from 1; use next_page from the previous response." });
        }
        page = Number(query.page);
      }
      return json(200, orderListView(records.map((r) => r.order), page, day, nowIso()));
    },

    async shipping_tracking({ scope, params, query }) {
      const { order } = await loadOrder(scope, params[0]);
      const item = query.item_id ? findItem(order, query.item_id) : null;
      if (query.item_id && !item) throw fail("ITEM_NOT_FOUND");
      return json(200, trackingView(order, item, nowIso()));
    },

    async eligibility_check({ scope, params, query, day }) {
      const action = typeof query.action === "string" ? query.action.trim().toLowerCase() : "";
      if (!ACTIONS.includes(action)) throw fail("ACTION_INVALID");
      const { order } = await loadOrder(scope, params[0]);
      let itemIds = null;
      if (query.item_id) itemIds = requireItems(order, [query.item_id]);
      if ((action === "return" || action === "exchange" || action === "warranty") && !itemIds) {
        if (order.items.length !== 1) {
          throw fail("ITEM_REQUIRED", { detail: `This order has ${order.items.length} items (${order.items.map((i) => i.item_id).join(", ")}), so ask the customer which one and send its item_id.` });
        }
        itemIds = [order.items[0].item_id];
      }
      const elig = evaluate(order, action, itemIds, day);
      // A token only for an in-chat write the business allows.
      const token = elig.allowed && elig.method === "in_chat" ? mintToken(key, scope, bindingFor(order, action, elig), now()) : null;
      return json(200, eligibilityView(order, action, elig, token, nowIso()));
    },

    async refund_status({ scope, query }) {
      const hasReturn = query.return_id !== undefined && query.return_id !== "";
      const hasOrder = query.order_number !== undefined && query.order_number !== "";
      if (!hasReturn && !hasOrder) {
        throw fail("QUERY_INVALID", { field: "order_number", detail: "Send order_number (optionally with item_id) or return_id." });
      }
      let entries;
      if (hasReturn) {
        const found = findReturn(await store.list(scope), query.return_id);
        if (!found) throw fail("RETURN_NOT_FOUND");
        if (hasOrder && canonicalOrderNumber(query.order_number) !== found.rec.order.order_number) throw fail("RETURN_NOT_FOUND");
        entries = [{ order: found.rec.order, item: found.item }];
      } else {
        const { order } = await loadOrder(scope, query.order_number);
        if (query.item_id) {
          const item = findItem(order, query.item_id);
          if (!item) throw fail("ITEM_NOT_FOUND");
          entries = [{ order, item }];
        } else {
          entries = order.items.filter((i) => i.return || i.cancel).map((item) => ({ order, item }));
        }
      }
      return json(200, refundStatusView(entries, nowIso()));
    },

    async get_invoice({ scope, params }) {
      const { order } = await loadOrder(scope, params[0]);
      return json(200, invoiceView(order, nowIso()));
    },

    async warranty_claim_status({ scope, query }) {
      const hasClaim = query.claim_id !== undefined && query.claim_id !== "";
      const hasOrder = query.order_number !== undefined && query.order_number !== "";
      const records = hasOrder ? [await loadOrder(scope, query.order_number)] : await store.list(scope);
      let entries = [];
      for (const rec of records) {
        for (const item of rec.order.items) {
          for (const claim of item.warranty_claims ?? []) entries.push({ order: rec.order, item, claim });
        }
      }
      if (hasClaim) {
        const id = String(query.claim_id).trim().toUpperCase();
        entries = entries.filter((e) => e.claim.claim_id === id);
        if (entries.length === 0) throw fail("CLAIM_NOT_FOUND");
      }
      entries.sort((a, b) => b.claim.updated_at.localeCompare(a.claim.updated_at));
      return json(200, warrantyStatusView(entries, nowIso()));
    },

    // --------------------------------------------------------------- writes
    async cancel_order({ scope, params, day, event }) {
      const body = parseBody(event);
      const env = unwrap(validateWriteEnvelope(body, { needsToken: true }));
      const v = unwrap(validateCancelRequest(body));
      const orderNumber = canonicalOrderNumber(params[0]);
      return idempotentWrite({
        scope,
        operation: "cancel_order",
        idemKey: env.idempotency_key,
        token: env.confirmation_token,
        fp: fingerprint("cancel_order", [orderNumber], body),
        load: () => loadOrder(scope, orderNumber),
        decide: (order) => {
          const payload = checkToken(scope, env.confirmation_token, "cancel", order);
          const targets = requireItems(order, v.item_ids ?? payload.i);
          const elig = evaluate(order, "cancel", targets, day);
          requireAllowed(elig);
          requireBinding(payload, order, "cancel", elig);
          const { order: next, result } = applyCancel(order, elig, v, { today: day, nowIso: nowIso(), newId });
          return { next, status: 200, body: result };
        },
      });
    },

    async create_return({ scope, params, day, event }) {
      const body = parseBody(event);
      const env = unwrap(validateWriteEnvelope(body, { needsToken: true }));
      const v = unwrap(validateReturnRequest(body));
      const orderNumber = canonicalOrderNumber(params[0]);
      const itemId = normalizeItemId(params[1]);
      return idempotentWrite({
        scope,
        operation: "create_return",
        idemKey: env.idempotency_key,
        token: env.confirmation_token,
        fp: fingerprint("create_return", [orderNumber, itemId], body),
        load: () => loadOrder(scope, orderNumber),
        decide: (order) => {
          const item = findItem(order, itemId);
          if (!item) throw fail("ITEM_NOT_FOUND");
          const payload = checkToken(scope, env.confirmation_token, "return", order);
          const elig = evaluate(order, "return", [item.item_id], day);
          requireAllowed(elig);
          requireBinding(payload, order, "return", elig);
          if (v.refund_mode_id && !elig.refund_modes.some((m) => m.id === v.refund_mode_id)) throw fail("REFUND_MODE_INVALID");
          const { order: next, result } = applyReturn(order, findItem(order, itemId), elig, v, { today: day, nowIso: nowIso(), newId });
          return { next, status: 201, body: result };
        },
      });
    },

    // v0.2: exchange in chat. The token binds action, order and item; the
    // variant is checked against the stored options at write time.
    async create_exchange({ scope, params, day, event }) {
      const body = parseBody(event);
      const env = unwrap(validateWriteEnvelope(body, { needsToken: true }));
      const v = unwrap(validateExchangeRequest(body));
      const orderNumber = canonicalOrderNumber(params[0]);
      const itemId = normalizeItemId(params[1]);
      return idempotentWrite({
        scope,
        operation: "create_exchange",
        idemKey: env.idempotency_key,
        token: env.confirmation_token,
        fp: fingerprint("create_exchange", [orderNumber, itemId], body),
        load: () => loadOrder(scope, orderNumber),
        decide: (order) => {
          const item = findItem(order, itemId);
          if (!item) throw fail("ITEM_NOT_FOUND");
          const payload = checkToken(scope, env.confirmation_token, "exchange", order);
          const elig = evaluate(order, "exchange", [item.item_id], day);
          requireAllowed(elig);
          if (elig.method !== "in_chat") throw fail("ACTION_NOT_ALLOWED", { display_text: elig.reason_text, not_allowed_reason: "EXCHANGE_BY_LINK" });
          requireBinding(payload, order, "exchange", elig);
          const out = applyExchange(order, item, elig, v, { today: day, nowIso: nowIso(), newId });
          if (out.problem) throw new ProblemError(out.problem);
          return { next: out.order, status: out.result.outcome === "link" ? 200 : 201, body: out.result };
        },
      });
    },

    // v0.2: warranty claim, token from eligibility_check with action=warranty.
    async create_warranty_claim({ scope, params, day, event }) {
      const body = parseBody(event);
      const env = unwrap(validateWriteEnvelope(body, { needsToken: true }));
      const v = unwrap(validateWarrantyClaim(body));
      const orderNumber = canonicalOrderNumber(params[0]);
      const itemId = normalizeItemId(params[1]);
      return idempotentWrite({
        scope,
        operation: "create_warranty_claim",
        idemKey: env.idempotency_key,
        token: env.confirmation_token,
        fp: fingerprint("create_warranty_claim", [orderNumber, itemId], body),
        load: () => loadOrder(scope, orderNumber),
        decide: (order) => {
          const item = findItem(order, itemId);
          if (!item) throw fail("ITEM_NOT_FOUND");
          const payload = checkToken(scope, env.confirmation_token, "warranty", order);
          const elig = evaluate(order, "warranty", [item.item_id], day);
          requireAllowed(elig);
          requireBinding(payload, order, "warranty", elig);
          const { order: next, result } = applyWarrantyClaim(order, item, v, { today: day, nowIso: nowIso(), newId });
          return { next, status: 201, body: result };
        },
      });
    },

    async change_delivery({ scope, params, day, event }) {
      const body = parseBody(event);
      const env = unwrap(validateWriteEnvelope(body, { needsToken: true }));
      const v = unwrap(validateChangeDelivery(body, day));
      const orderNumber = canonicalOrderNumber(params[0]);
      return idempotentWrite({
        scope,
        operation: "change_delivery",
        idemKey: env.idempotency_key,
        token: env.confirmation_token,
        fp: fingerprint("change_delivery", [orderNumber], body),
        load: () => loadOrder(scope, orderNumber),
        decide: (order) => {
          const payload = checkToken(scope, env.confirmation_token, "change_delivery", order);
          // The request names no items: the token says which deliveries it covers.
          const targets = requireItems(order, payload.i);
          const elig = evaluate(order, "change_delivery", targets, day);
          requireAllowed(elig);
          requireBinding(payload, order, "change_delivery", elig);
          const { order: next, result } = applyChangeDelivery(order, elig, v, { today: day, nowIso: nowIso(), newId });
          return { next, status: 200, body: result };
        },
      });
    },

    // P1. No confirmation token in the contract: cancelling a return that the
    // courier has not collected yet loses nothing.
    async cancel_return({ scope, params, event }) {
      const body = parseBody(event);
      const env = unwrap(validateWriteEnvelope(body, { needsToken: false }));
      const returnId = normalizeReturnId(params[0]);
      let itemId = null;
      return idempotentWrite({
        scope,
        operation: "cancel_return",
        idemKey: env.idempotency_key,
        token: env.confirmation_token,
        fp: fingerprint("cancel_return", [returnId], body),
        load: async () => {
          const found = findReturn(await store.list(scope), returnId);
          if (!found) throw fail("RETURN_NOT_FOUND");
          itemId = found.item.item_id;
          return found.rec;
        },
        decide: (order) => {
          const item = findItem(order, itemId);
          const conflict = cancelReturnConflict(item);
          if (conflict) throw new ProblemError(conflict);
          const { order: next, result } = applyCancelReturn(order, item, { nowIso: nowIso() });
          return { next, status: 200, body: result };
        },
      });
    },

    async create_support_request({ scope, event }) {
      const body = parseBody(event);
      const env = unwrap(validateWriteEnvelope(body, { needsToken: false }));
      const v = unwrap(validateSupportRequest(body));
      const hasOrder = typeof body.order_number === "string" && body.order_number !== "";
      const hasItem = typeof body.item_id === "string" && body.item_id !== "";
      if (hasItem && !hasOrder) throw fail("BODY_INVALID", { field: "order_number", detail: "item_id needs the order_number it belongs to." });
      const orderNumber = hasOrder ? canonicalOrderNumber(body.order_number) : null;
      return idempotentWrite({
        scope,
        operation: "create_support_request",
        idemKey: env.idempotency_key,
        token: env.confirmation_token,
        fp: fingerprint("create_support_request", [], body),
        // An order or item named on the ticket must be the caller's own (404 otherwise).
        load: () => (orderNumber ? loadOrder(scope, orderNumber) : null),
        decide: (order) => {
          let itemId = null;
          if (hasItem) {
            const item = findItem(order, body.item_id);
            if (!item) throw fail("ITEM_NOT_FOUND");
            itemId = item.item_id;
          }
          const referenceId = newId("SR");
          const ticket = {
            reference_id: referenceId,
            category: v.category,
            summary: v.summary,
            order_number: orderNumber,
            item_id: itemId,
            evidence_ids: v.evidence_ids,
            status: "open",
            created_at: nowIso(),
          };
          const result = writeResult(
            {
              outcome: "accepted",
              reference_id: referenceId,
              display_text: `Request ${referenceId} is logged (${SUPPORT_CATEGORIES[v.category]}). Our support team will get back to you within 24 hours.`,
              next_step: "Share the reference with the customer. Do not create another request for the same problem.",
              completion_signal: "none",
            },
            ticket.created_at,
          );
          return { ticket, status: 201, body: result };
        },
        persist: (out, record) => store.createSupportRequest(scope, out.ticket, record),
      });
    },

    // ---------------------------------------------------------- demo controls
    // Wipe the caller's partition (orders, idempotency records, support
    // requests) and re-seed it.
    async reset_demo({ scope, day }) {
      await store.deleteAll(scope);
      const orders = buildSeedOrders(scope, day, currency);
      await Promise.all(orders.map((o) => store.put(scope, o, {})));
      return json(200, { reset: true, count: orders.length });
    },

    // Mark every open shipment of one order delivered (home) or collected
    // (pickup). State only; this backend never sends WhatsApp messages.
    // Body: { order_number } (required, so a retry acts on the same order).
    async simulate_delivery({ scope, day, event }) {
      const body = parseBody(event);
      const raw = body.order_number;
      if (typeof raw !== "string" || raw.trim() === "") {
        throw fail("BODY_INVALID", {
          field: "order_number",
          detail: "Send order_number as a non-empty string; list the caller's orders with GET /orders to find it.",
        });
      }
      const orderNumber = canonicalOrderNumber(raw);
      // Seed only now, so a fresh caller can name one of their demo orders.
      await ensureSeeded(scope, day);
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        if (attempt > 0) await backoff(attempt);
        const rec = await loadOrder(scope, orderNumber);
        const order = JSON.parse(JSON.stringify(rec.order));
        if (isFullyCancelled(order)) throw fail("ORDER_CANCELLED");
        if (isFullyReceivedOrCancelled(order)) return json(200, { order_number: order.order_number, already_delivered: true });
        applyDelivered(order, day, nowIso());
        if (await store.put(scope, order, { expectedRev: rec.rev })) {
          return json(200, { order_number: order.order_number, already_delivered: false });
        }
      }
      throw fail("WRITE_CONFLICT");
    },
  };

  const handle = (side) => async (event) => {
    const method = (event?.httpMethod ?? "GET").toUpperCase();
    const path = (event?.path ?? "/").replace(/\/+$/, "") || "/";
    let routeName = "unknown";
    try {
      if (path === "/health" && side === "read") return json(200, { status: "ok" });
      const route = ROUTES.find((r) => r.side === side && r.method === method && r.re.test(path));
      if (!route) throw fail("ROUTE_NOT_FOUND");
      routeName = route.name;
      const params = route.re.exec(path).slice(1).map(safeDecode);
      const query = event?.queryStringParameters ?? {};

      // Fail closed: no usable phone, no data. Never a shared partition.
      const digits = normalizePhone(query.phone);
      if (!isUsablePhone(digits)) throw fail("SCOPE_REQUIRED");
      const scope = scopeFromPhone(digits, salt);

      const res = await actions[route.name]({ scope, params, query, day: today(), event });
      log({ route: routeName, status: res.statusCode, ...(res.headers["idempotent-replayed"] ? { replayed: true } : {}) });
      return res;
    } catch (err) {
      if (err instanceof ProblemError) {
        log({ route: routeName, status: err.body.status, code: err.body.code });
        return problemResponse(err.body);
      }
      // Never log the event: it carries the caller's phone.
      log({ route: routeName, status: 500, error: String(err?.name ?? "Error"), message: String(err?.message ?? "") });
      return problemResponse(problem("INTERNAL_ERROR"));
    }
  };

  return { read: handle("read"), write: handle("write") };
};

