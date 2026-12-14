// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// Handler tests against the in-memory store (no database, no npm packages).
// Run: node src/handlers.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOKEN_TTL_MS } from "./confirm.mjs";
import { createHandlers, ROUTE_NAMES } from "./handlers.mjs";
import { addDays, addMonths, PROBLEM_CODES } from "./rules.mjs";
import { scopeFromPhone } from "./seed.mjs";
import { createMemoryStore } from "./store_memory.mjs";
import { run, test } from "./tiny_test.mjs";

const TODAY = "2026-10-23";
const T0 = Date.parse(`${TODAY}T12:00:00Z`);
const SALT = "handlers-test-salt-0123456789";
const PHONE_A = "15550100001";
const PHONE_B = "15550100002";
const DAY_MS = 86400 * 1000;

const setup = (overrides = {}) => {
  const clock = { ms: T0 };
  const store = overrides.store ?? createMemoryStore({ now: () => clock.ms });
  const logs = [];
  let n = 0;
  const h = createHandlers({
    store,
    salt: SALT,
    today: () => TODAY,
    now: () => clock.ms,
    newId: (prefix) => `${prefix}-TEST${++n}`,
    log: (e) => logs.push(e),
    ...overrides,
  });
  const call = async (side, method, path, { phone, body, rawBody, query } = {}) => {
    const qs = { ...(query ?? {}) };
    if (phone !== undefined) qs.phone = phone;
    const res = await h[side]({
      httpMethod: method,
      path,
      queryStringParameters: Object.keys(qs).length ? qs : null,
      body: rawBody ?? (body === undefined ? null : JSON.stringify(body)),
    });
    return { ...res, json: JSON.parse(res.body) };
  };
  const get = (path, phone, query) => call("read", "GET", path, { phone, query });
  const post = (path, phone, body, opts) => call("write", "POST", path, { phone, body, ...opts });
  let keyN = 0;
  const key = () => `test-key-${++keyN}-0000`;
  const ctx = { store, logs, clock, get, post, key, h };
  // Order numbers are per caller: list once and index by suffix (-01 .. -08).
  ctx.ordersOf = async (phone) => {
    const res = await get("/orders", phone);
    const code = res.json.orders[0].order_number.split("-")[1];
    return (i) => `PP-${code}-${String(i).padStart(2, "0")}`;
  };
  ctx.elig = (phone, orderNumber, action, itemId) =>
    get(`/orders/${orderNumber}/eligibility`, phone, { action, ...(itemId ? { item_id: itemId } : {}) });
  ctx.tokenFor = async (phone, orderNumber, action, itemId) => {
    const res = await ctx.elig(phone, orderNumber, action, itemId);
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(res.json.confirmation_token, `no token: ${res.body}`);
    return res.json.confirmation_token;
  };
  return ctx;
};

const assertProblem = (res, status, code, field) => {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(res.headers["content-type"], "application/problem+json");
  assert.equal(res.json.status, status);
  assert.equal(res.json.code, code);
  assert.match(res.json.type, /^urn:post-purchase:problem:/);
  assert.ok(res.json.title);
  assert.ok(res.json.detail);
  assert.equal(typeof res.json.display_text, "string");
  assert.ok(res.json.display_text.length > 0);
  assert.equal(typeof res.json.retryable, "boolean");
  if (field !== undefined) assert.equal(res.json.field, field);
};

const assertWriteResult = (res, status, outcome) => {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(res.headers["content-type"], "application/json");
  for (const k of ["outcome", "reference_id", "display_text", "next_step", "completion_signal", "as_of"]) assert.ok(k in res.json, k);
  assert.equal(res.json.outcome, outcome);
  assert.ok(res.json.reference_id);
  assert.match(res.json.as_of, /^\d{4}-\d{2}-\d{2}T/);
};

const itemOf = (list, orderNumber, itemId) => list.json.orders.find((o) => o.order_number === orderNumber).items.find((i) => i.item_id === itemId);

// ---------------------------------------------------------------- infra
test("factory refuses a missing or short salt", () => {
  assert.throws(() => createHandlers({ store: createMemoryStore(), salt: "short", today: () => TODAY }), /salt/);
  assert.throws(() => createHandlers({ store: createMemoryStore(), today: () => TODAY }), /salt/);
});

test("GET /health needs no phone", async () => {
  const { get } = setup();
  const res = await get("/health");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, { status: "ok" });
});

test("unknown routes and wrong methods return 404 ROUTE_NOT_FOUND as problem+json", async () => {
  const ctx = setup();
  assertProblem(await ctx.get("/nope", PHONE_A), 404, "ROUTE_NOT_FOUND");
  assertProblem(await ctx.post("/orders", PHONE_A, {}), 404, "ROUTE_NOT_FOUND");
  assertProblem(await ctx.get("/orders/PP-1234-01", PHONE_A), 404, "ROUTE_NOT_FOUND"); // v0: get_order, now order_lookup?order_number
  assertProblem(await ctx.post("/orders/PP-1234-01/reschedule", PHONE_A, {}), 404, "ROUTE_NOT_FOUND"); // v0: now change-delivery
});

test("operationIds equal the contract tool names, and openapi.yaml matches the handlers", () => {
  const tools = ["order_lookup", "shipping_tracking", "eligibility_check", "cancel_order", "create_return", "refund_status", "create_support_request", "change_delivery", "cancel_return", "create_exchange", "get_invoice", "create_warranty_claim", "warranty_claim_status"];
  for (const tool of tools) assert.ok(ROUTE_NAMES.includes(tool), tool);
  const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
  const ops = [...spec.matchAll(/^      operationId: (\w+)$/gm)].map((m) => m[1]);
  assert.deepEqual([...ops].sort(), ["health", ...ROUTE_NAMES].sort());
  const toolOps = [...spec.matchAll(/^      tags: \[tools\]\n      operationId: (\w+)$/gm)].map((m) => m[1]);
  assert.deepEqual([...toolOps].sort(), [...tools].sort());
  const enumBlock = /ProblemCode:\n      type: string\n      enum:\n((?:        - \w+\n)+)/.exec(spec)[1];
  assert.deepEqual(enumBlock.trim().split("\n").map((l) => l.replace("- ", "").trim()).sort(), [...PROBLEM_CODES].sort());
});

test("missing phone fails closed with 400 SCOPE_REQUIRED on every route", async () => {
  const ctx = setup();
  const routes = [
    ["read", "GET", "/orders"],
    ["read", "GET", "/orders/PP-1234-01/tracking"],
    ["read", "GET", "/orders/PP-1234-01/eligibility"],
    ["read", "GET", "/refunds"],
    ["write", "POST", "/orders/PP-1234-01/cancel"],
    ["write", "POST", "/orders/PP-1234-01/change-delivery"],
    ["write", "POST", "/orders/PP-1234-01/items/ITEM-1/return"],
    ["write", "POST", "/returns/RT-ABCD/cancel"],
    ["write", "POST", "/support-requests"],
    ["read", "GET", "/orders/PP-1234-01/invoice"],
    ["read", "GET", "/warranty-claims"],
    ["write", "POST", "/orders/PP-1234-09/items/ITEM-1/exchange"],
    ["write", "POST", "/orders/PP-1234-10/items/ITEM-1/warranty-claims"],
    ["write", "POST", "/orders/reset"],
    ["write", "POST", "/orders/deliver"],
  ];
  for (const [side, method, path] of routes) {
    for (const phone of [undefined, "", "$WHATSAPP_PHONE_NUMBER", "''", "12345"]) {
      const res = await ctx.h[side]({ httpMethod: method, path, queryStringParameters: phone === undefined ? null : { phone }, body: "{}" });
      res.json = JSON.parse(res.body);
      assertProblem(res, 400, "SCOPE_REQUIRED", "phone");
    }
  }
  assert.deepEqual(ctx.store._scopes(), [], "nothing was written for a missing phone");
});

// ------------------------------------------------------------ isolation
test("isolation: two phones get disjoint orders and no raw phone is stored", async () => {
  const ctx = setup();
  const a = await ctx.ordersOf(PHONE_A);
  const b = await ctx.ordersOf(PHONE_B);
  assert.notEqual(a(1), b(1));
  const scopes = ctx.store._scopes();
  assert.equal(scopes.length, 2);
  for (const s of scopes) {
    assert.match(s, /^[0-9a-f]{64}$/);
    assert.equal(s.includes(PHONE_A) || s.includes(PHONE_B), false);
  }
  assert.ok(scopes.includes(scopeFromPhone(PHONE_A, SALT)));
});

test("isolation: another caller's order is a 404 on every order-scoped tool, identical to a missing one", async () => {
  const ctx = setup();
  const a = await ctx.ordersOf(PHONE_A);
  await ctx.ordersOf(PHONE_B);
  const token = await ctx.tokenFor(PHONE_A, a(1), "cancel");
  const probes = (n) => [
    () => ctx.get("/orders", PHONE_B, { order_number: n }),
    () => ctx.get(`/orders/${n}/tracking`, PHONE_B),
    () => ctx.elig(PHONE_B, n, "cancel"),
    () => ctx.get("/refunds", PHONE_B, { order_number: n }),
    () => ctx.post(`/orders/${n}/cancel`, PHONE_B, { reason_id: "CHANGED_MIND", confirmation_token: token, idempotency_key: ctx.key() }),
    () => ctx.post(`/orders/${n}/change-delivery`, PHONE_B, { date: addDays(TODAY, 2), confirmation_token: token, idempotency_key: ctx.key() }),
    () => ctx.post(`/orders/${n}/items/ITEM-1/return`, PHONE_B, { reason_id: "DAMAGED", confirmation_token: token, idempotency_key: ctx.key() }),
    () => ctx.post("/support-requests", PHONE_B, { category: "other", summary: "hi", order_number: n, idempotency_key: ctx.key() }),
  ];
  const foreign = probes(a(1));
  const missing = probes("PP-0000-99");
  for (let i = 0; i < foreign.length; i++) {
    const [f, m] = [await foreign[i](), await missing[i]()];
    assertProblem(f, 404, "ORDER_NOT_FOUND", "order_number");
    assert.equal(f.body, m.body, "a foreign order looks exactly like a missing one");
  }
  // A's order is untouched.
  const list = await ctx.get("/orders", PHONE_A);
  assert.equal(itemOf(list, a(1), "ITEM-1").status_label, "Preparing to ship");
  assert.deepEqual(ctx.store._supportRequests(scopeFromPhone(PHONE_B, SALT)), []);
});

test("isolation: another caller's return_id is 404 RETURN_NOT_FOUND", async () => {
  const ctx = setup();
  const a = await ctx.ordersOf(PHONE_A);
  await ctx.ordersOf(PHONE_B);
  const rid = (await ctx.get("/refunds", PHONE_A, { order_number: a(6) })).json.return_id;
  assert.match(rid, /^RT-/);
  assertProblem(await ctx.get("/refunds", PHONE_B, { return_id: rid }), 404, "RETURN_NOT_FOUND");
  assertProblem(await ctx.post(`/returns/${rid}/cancel`, PHONE_B, { idempotency_key: ctx.key() }), 404, "RETURN_NOT_FOUND");
});

test("isolation: a confirmation token minted for one caller is invalid for another", async () => {
  const ctx = setup();
  const a = await ctx.ordersOf(PHONE_A);
  const b = await ctx.ordersOf(PHONE_B);
  const tokenA = await ctx.tokenFor(PHONE_A, a(1), "cancel");
  const res = await ctx.post(`/orders/${b(1)}/cancel`, PHONE_B, { reason_id: "CHANGED_MIND", confirmation_token: tokenA, idempotency_key: ctx.key() });
  assertProblem(res, 422, "CONFIRMATION_INVALID", "confirmation_token");
});

test("phone formatting does not change the partition", async () => {
  const ctx = setup();
  const a = await ctx.ordersOf("+1 (555) 010-0001");
  const again = await ctx.ordersOf(PHONE_A);
  assert.equal(a(1), again(1));
  assert.equal(ctx.store._scopes().length, 1);
});

test("malformed order numbers get the plain 404 and never reach the store", async () => {
  const ctx = setup();
  await ctx.ordersOf(PHONE_A);
  for (const bad of ["%23", "x".repeat(2000), "PP-12-1"]) {
    assertProblem(await ctx.get(`/orders/${bad}/tracking`, PHONE_A), 404, "ORDER_NOT_FOUND");
    assertProblem(await ctx.get("/orders", PHONE_A, { order_number: bad }), 404, "ORDER_NOT_FOUND");
  }
  assert.equal(ctx.logs.some((l) => l.status === 500), false);
});

// --------------------------------------------------------- order_lookup
test("order_lookup lists 5 orders per page, newest first, with as_of, items and actions", async () => {
  const ctx = setup();
  const res = await ctx.get("/orders", PHONE_A);
  assert.equal(res.statusCode, 200);
  assert.match(res.json.as_of, /^2026-10-23T12:00:00/);
  assert.equal(res.json.page, 1);
  assert.equal(res.json.page_size, 5);
  assert.equal(res.json.has_more, true);
  assert.equal(res.json.next_page, 2);
  assert.equal(res.json.orders.length, 5);
  const code = res.json.orders[0].order_number.split("-")[1];
  assert.deepEqual(res.json.orders.map((o) => o.order_number.slice(-2)), ["01", "02", "03", "04", "05"]);
  const o1 = res.json.orders[0];
  assert.deepEqual(Object.keys(o1), ["order_number", "placed_at", "status_label", "total", "items"]);
  assert.deepEqual(o1.total, { amount: 30, currency: "USD", display_text: "$30.00" });
  assert.deepEqual(Object.keys(o1.items[0]), ["item_id", "title", "qty", "status_label", "actions"]);
  assert.deepEqual(o1.items[0].actions, ["cancel", "change_delivery"]);
  const on = (i) => `PP-${code}-${String(i).padStart(2, "0")}`;
  assert.equal(itemOf(res, on(2), "ITEM-1").status_label, "Delayed");
  assert.deepEqual(itemOf(res, on(3), "ITEM-1").actions, ["change_delivery"], "out for delivery: no cancel");
  assert.equal(itemOf(res, on(3), "ITEM-2").status_label, "Cancelled");
  assert.equal(res.json.orders.find((o) => o.order_number === on(3)).status_label, "Out for delivery today, Cancelled");
  assert.equal(itemOf(res, on(4), "ITEM-1").status_label, "Ready for pickup");
  assert.deepEqual(itemOf(res, on(5), "ITEM-1").actions, ["return"]);
  assert.deepEqual(itemOf(res, on(5), "ITEM-2").actions, [], "non-returnable");
  assert.deepEqual(itemOf(res, on(5), "ITEM-3").actions, ["cancel", "change_delivery"]);

  const p2 = await ctx.get("/orders", PHONE_A, { page: "2" });
  assert.deepEqual(p2.json.orders.map((o) => o.order_number.slice(-2)), ["09", "06", "07", "08", "10"]);
  assert.equal(p2.json.has_more, true);
  assert.equal(p2.json.next_page, 3);
  const p3 = await ctx.get("/orders", PHONE_A, { page: "3" });
  assert.deepEqual(p3.json.orders.map((o) => o.order_number.slice(-2)), ["11", "12"]);
  assert.equal(p3.json.has_more, false);
  assert.equal(itemOf(p2, on(6), "ITEM-1").status_label, "Return received");
  assert.equal(itemOf(p2, on(7), "ITEM-1").status_label, "Returned");
  assert.deepEqual((await ctx.get("/orders", PHONE_A, { page: "4" })).json.orders, []);
  assert.deepEqual(itemOf(p2, on(9), "ITEM-1").actions, ["return", "exchange"]);
  assert.deepEqual(itemOf(p2, on(10), "ITEM-1").actions, ["warranty"]);
  assert.deepEqual(itemOf(p3, on(12), "ITEM-1").actions, [], "warranty expired");
  for (const bad of ["0", "-1", "x", "1.5"]) assertProblem(await ctx.get("/orders", PHONE_A, { page: bad }), 422, "QUERY_INVALID", "page");
});

test("order_lookup with order_number returns the full order with payment_method and delivery", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const res = await ctx.get("/orders", PHONE_A, { order_number: on(1).toLowerCase().replace(/-/g, " ") });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.order_number, on(1));
  assert.ok(res.json.as_of);
  assert.deepEqual(res.json.payment_method, { id: "card", label: "Visa card ending 4242" });
  assert.deepEqual(res.json.delivery, {
    edd: addDays(TODAY, 4),
    edd_type: "estimate",
    window: "afternoon",
    window_label: "12 PM-4 PM",
    delivered_on: null,
    address_summary: "12 Example Lane, Springfield",
    display_text: "Expected Tue 27 Oct, 12 PM-4 PM at 12 Example Lane, Springfield",
  });
  assert.deepEqual(res.json.items[1].line_total, { amount: 6, currency: "USD", display_text: "$6.00" });
  const cod = await ctx.get("/orders", PHONE_A, { order_number: on(3) });
  assert.deepEqual(cod.json.payment_method, { id: "cod", label: "Cash on delivery" });
  assert.equal(cod.json.delivery.edd_type, "confirmed");
  const pickup = await ctx.get("/orders", PHONE_A, { order_number: on(4) });
  assert.match(pickup.json.delivery.display_text, /^Ready for pickup at Parcelpath Point/);
  const delivered = await ctx.get("/orders", PHONE_A, { order_number: on(6) });
  assert.equal(delivered.json.delivery.display_text, "Delivered Wed 14 Oct");
});

// ----------------------------------------------------- shipping_tracking
test("shipping_tracking: delayed, pickup, multi-shipment and per-item answers", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const delayed = await ctx.get(`/orders/${on(2)}/tracking`, PHONE_A);
  assert.equal(delayed.statusCode, 200);
  assert.ok(delayed.json.as_of);
  const s = delayed.json.shipments[0];
  assert.equal(s.status_label, "Delayed");
  assert.equal(s.is_delayed, true);
  assert.match(s.delay_reason, /weather/i);
  assert.equal(s.edd, addDays(TODAY, 3));
  assert.equal(s.edd_type, "estimate");
  assert.deepEqual(s.last_event, { time: `${TODAY}T06:40:00Z`, text: "Held at Springfield hub: weather delay" });
  assert.match(s.tracking_url, /^https:\/\/track\.parcelpath\.example\//);
  assert.equal(s.pickup, null);

  const pickup = (await ctx.get(`/orders/${on(4)}/tracking`, PHONE_A)).json.shipments[0];
  assert.deepEqual(pickup.pickup, { store: "Parcelpath Point, Riverside Mall, Springfield", ready_at: `${addDays(TODAY, -1)}T11:00:00Z` });
  assert.equal(pickup.edd, null);
  assert.equal(pickup.edd_type, null);

  const multi = await ctx.get(`/orders/${on(5)}/tracking`, PHONE_A);
  assert.deepEqual(multi.json.shipments.map((x) => [x.shipment_id, x.status_label, x.item_ids]), [
    ["S1", "Delivered", ["ITEM-1", "ITEM-2"]],
    ["S2", "On the way", ["ITEM-3"]],
  ]);
  assert.equal(multi.json.shipments[0].delivered_on, addDays(TODAY, -2));
  const one = await ctx.get(`/orders/${on(5)}/tracking`, PHONE_A, { item_id: "item-3" });
  assert.deepEqual(one.json.shipments.map((x) => x.shipment_id), ["S2"]);
  assertProblem(await ctx.get(`/orders/${on(5)}/tracking`, PHONE_A, { item_id: "ITEM-9" }), 404, "ITEM_NOT_FOUND", "item_id");
});

// ----------------------------------------------------- eligibility_check
test("eligibility_check return: allowed with deadline, reasons, refund modes and a 15-minute token", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const res = await ctx.elig(PHONE_A, on(5), "return", "ITEM-1");
  assert.equal(res.statusCode, 200);
  const e = res.json;
  assert.ok(e.as_of);
  assert.equal(e.allowed, true);
  assert.equal(e.action, "return");
  assert.deepEqual(e.item_ids, ["ITEM-1"]);
  assert.equal(e.deadline, addDays(TODAY, 5));
  assert.match(e.reason_text, /until Wed 28 Oct/);
  assert.equal(e.fee, null);
  assert.deepEqual(e.reasons.find((r) => r.id === "DAMAGED"), { id: "DAMAGED", label: "Arrived damaged or defective", needs_evidence: true });
  assert.deepEqual(e.refund_modes.map((m) => m.id), ["original", "store_credit"]);
  assert.equal(e.method, "in_chat");
  assert.match(e.confirmation_token, /^ct1\./);
  assert.equal(Date.parse(e.token_expires_at) - T0, TOKEN_TTL_MS);
});

test("eligibility_check return: not-allowed cases are 200 data with a reason and no token", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const cases = [
    [on(5), "ITEM-2", "NOT_RETURNABLE", /Personalised/],
    [on(6), "ITEM-2", "WINDOW_EXPIRED", /closed on Wed 21 Oct/],
    [on(6), "ITEM-1", "ALREADY_RETURNED", /already has return RT-/],
    [on(1), "ITEM-1", "NOT_DELIVERED", /hasn't been delivered/],
    [on(3), "ITEM-2", "ALREADY_CANCELLED", /cancelled/],
    [on(4), "ITEM-1", "NOT_DELIVERED", /hasn't been delivered/],
  ];
  for (const [n, item, code, text] of cases) {
    const res = await ctx.elig(PHONE_A, n, "return", item);
    assert.equal(res.statusCode, 200, `${n} ${item}`);
    assert.equal(res.json.allowed, false);
    assert.equal(res.json.reason_code, code, `${n} ${item}`);
    assert.match(res.json.reason_text, text);
    assert.equal(res.json.confirmation_token, null);
    assert.equal(res.json.token_expires_at, null);
  }
});

test("eligibility_check input errors: ITEM_REQUIRED, ACTION_INVALID, ITEM_NOT_FOUND", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  assertProblem(await ctx.elig(PHONE_A, on(5), "return"), 422, "ITEM_REQUIRED", "item_id");
  assertProblem(await ctx.elig(PHONE_A, on(5), "refund"), 422, "ACTION_INVALID", "action");
  assertProblem(await ctx.get(`/orders/${on(5)}/eligibility`, PHONE_A), 422, "ACTION_INVALID", "action");
  assertProblem(await ctx.elig(PHONE_A, on(5), "cancel", "ITEM-9"), 404, "ITEM_NOT_FOUND", "item_id");
  // A single-item order needs no item_id.
  assert.deepEqual((await ctx.elig(PHONE_A, on(7), "return")).json.item_ids, []);
  assert.equal((await ctx.elig(PHONE_A, on(7), "return")).json.reason_code, "ALREADY_RETURNED");
});

test("eligibility_check cancel: whole order, shipped (pending) and blocked cases", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const whole = (await ctx.elig(PHONE_A, on(1), "cancel")).json;
  assert.equal(whole.allowed, true);
  assert.deepEqual(whole.item_ids, ["ITEM-1", "ITEM-2"]);
  assert.equal(whole.reason_text, "This order can be cancelled.");
  assert.deepEqual(whole.refund_modes, [{ id: "original", label: "Visa card ending 4242" }]);
  assert.ok(whole.reasons.some((r) => r.id === "ORDERED_BY_MISTAKE"));
  const shipped = (await ctx.elig(PHONE_A, on(2), "cancel")).json;
  assert.equal(shipped.allowed, true);
  assert.match(shipped.reason_text, /already shipped/);
  const ofd = (await ctx.elig(PHONE_A, on(3), "cancel")).json;
  assert.equal(ofd.allowed, false);
  assert.equal(ofd.reason_code, "OUT_FOR_DELIVERY");
  const partial = (await ctx.elig(PHONE_A, on(5), "cancel")).json;
  assert.equal(partial.allowed, true);
  assert.deepEqual(partial.item_ids, ["ITEM-3"]);
  assert.match(partial.reason_text, /^Only Packing Cubes/);
  assert.equal((await ctx.elig(PHONE_A, on(5), "cancel", "ITEM-1")).json.reason_code, "ALREADY_DELIVERED");
  assert.equal((await ctx.elig(PHONE_A, on(4), "cancel")).json.reason_code, "AT_PICKUP_STORE");
  assert.equal((await ctx.elig(PHONE_A, on(8), "cancel")).json.reason_code, "ALREADY_CANCELLED");
});

test("eligibility_check exchange: a link with no token; change_delivery: options and blocks", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  assert.equal((await ctx.elig(PHONE_A, on(4), "exchange")).json.reason_code, "NOT_DELIVERED");
  await ctx.post("/orders/deliver", PHONE_A, { order_number: on(4) });
  const ex = (await ctx.elig(PHONE_A, on(4), "exchange")).json;
  assert.equal(ex.allowed, true);
  assert.equal(ex.method, "link");
  assert.equal(ex.link_url, `https://shop.example/account/orders/${on(4)}/exchange?item=ITEM-1`);
  assert.equal(ex.confirmation_token, null);
  assert.equal((await ctx.elig(PHONE_A, on(5), "exchange", "ITEM-1")).json.reason_code, "NOT_EXCHANGEABLE");

  const cd = (await ctx.elig(PHONE_A, on(1), "change_delivery")).json;
  assert.equal(cd.allowed, true);
  assert.equal(cd.options.dates.length, 5);
  assert.deepEqual(cd.options.dates[0], { id: addDays(TODAY, 1), label: "Sat 24 Oct" });
  assert.deepEqual(cd.options.windows.map((w) => w.id), ["morning", "afternoon", "evening"]);
  assert.deepEqual(cd.options.addresses.map((a) => a.id), ["ADDR-HOME", "ADDR-WORK"]);
  assert.ok(cd.confirmation_token);
  assert.equal((await ctx.elig(PHONE_A, on(6), "change_delivery")).json.reason_code, "ALREADY_DELIVERED");
  const multi = (await ctx.elig(PHONE_A, on(5), "change_delivery")).json;
  assert.deepEqual(multi.item_ids, ["ITEM-3"], "only the open shipment");
});

test("eligibility_check shows the business fee once a fee-bearing item is returnable", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  await ctx.post("/orders/deliver", PHONE_A, { order_number: on(3) });
  const e = (await ctx.elig(PHONE_A, on(3), "return", "ITEM-1")).json;
  assert.equal(e.allowed, true);
  assert.deepEqual(e.fee, { amount: 4.99, currency: "USD", display_text: "$4.99" });
  assert.match(e.reason_text, /\$4\.99 return pickup fee/);
  assert.deepEqual(e.refund_modes.map((m) => m.id), ["store_credit", "bank_transfer"], "COD: no refund to the original method");
});

// ---------------------------------------------------------- cancel_order
test("cancel_order happy path: completed with a reference, refund visible in refund_status", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(1), "cancel");
  const res = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, { reason_id: "changed_mind", confirmation_token: token, idempotency_key: ctx.key() });
  assertWriteResult(res, 200, "completed");
  assert.equal(res.json.reference_id, "CN-TEST1");
  assert.equal(res.json.completion_signal, "none");
  assert.deepEqual(res.json.item_ids, ["ITEM-1", "ITEM-2"]);
  assert.match(res.json.display_text, /refund of \$30\.00 goes to Visa card ending 4242 by Wed 28 Oct/);
  const detail = await ctx.get("/orders", PHONE_A, { order_number: on(1) });
  assert.deepEqual(detail.json.items.map((i) => i.status_label), ["Cancelled", "Cancelled"]);
  assert.equal(detail.json.delivery.display_text, "Cancelled");
  const refund = (await ctx.get("/refunds", PHONE_A, { order_number: on(1), item_id: "ITEM-1" })).json;
  assert.equal(refund.return_state, null);
  assert.equal(refund.refund.state, "pending");
  assert.equal(refund.refund.amount.display_text, "$24.00");
  // A second cancel (new key, old token) is refused by the server-side re-check.
  const again = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, { reason_id: "CHANGED_MIND", confirmation_token: token, idempotency_key: ctx.key() });
  assertProblem(again, 409, "ACTION_NOT_ALLOWED");
  assert.equal(again.json.not_allowed_reason, "ALREADY_CANCELLED");
});

test("cancel_order on a shipped item is pending (poll), and COD cancels say there is no refund", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(2), "cancel");
  const res = await ctx.post(`/orders/${on(2)}/cancel`, PHONE_A, { reason_id: "TOO_SLOW", confirmation_token: token, idempotency_key: ctx.key() });
  assertWriteResult(res, 200, "pending");
  assert.equal(res.json.completion_signal, "poll");
  assert.match(res.json.next_step, /order_lookup/);
  const list = await ctx.get("/orders", PHONE_A);
  assert.equal(itemOf(list, on(2), "ITEM-1").status_label, "Cancellation requested");
  const refund = (await ctx.get("/refunds", PHONE_A, { order_number: on(2) })).json;
  assert.equal(refund.refund.state, "none");
  assert.match(refund.refund.no_refund_reason, /on its way back/);
});

test("confirmation token: required, invalid, expired and mismatched tokens are refused and nothing is written", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const before = JSON.stringify(await ctx.store.list(scopeFromPhone(PHONE_A, SALT)));
  const path = `/orders/${on(1)}/cancel`;
  const body = (extra) => ({ reason_id: "CHANGED_MIND", idempotency_key: ctx.key(), ...extra });

  assertProblem(await ctx.post(path, PHONE_A, body({})), 422, "CONFIRMATION_REQUIRED", "confirmation_token");
  assertProblem(await ctx.post(path, PHONE_A, body({ confirmation_token: "" })), 422, "CONFIRMATION_REQUIRED");
  assertProblem(await ctx.post(path, PHONE_A, body({ confirmation_token: "yes" })), 422, "CONFIRMATION_INVALID");
  assertProblem(await ctx.post(path, PHONE_A, body({ confirmation_token: 42 })), 422, "CONFIRMATION_INVALID");

  const good = await ctx.tokenFor(PHONE_A, on(1), "cancel");
  const [p, payload, sig] = good.split(".");
  const tampered = JSON.parse(Buffer.from(payload, "base64url"));
  tampered.x += 3600; // a later expiry
  assertProblem(await ctx.post(path, PHONE_A, body({ confirmation_token: `${p}.${Buffer.from(JSON.stringify(tampered)).toString("base64url")}.${sig}` })), 422, "CONFIRMATION_INVALID");

  // Bound to the action: a return token cannot cancel.
  await ctx.post("/orders/deliver", PHONE_A, { order_number: on(3) });
  const returnToken = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  assertProblem(await ctx.post(`/orders/${on(5)}/cancel`, PHONE_A, body({ confirmation_token: returnToken })), 409, "CONFIRMATION_MISMATCH");
  // Bound to the order.
  assertProblem(await ctx.post(`/orders/${on(5)}/cancel`, PHONE_A, body({ confirmation_token: good })), 409, "CONFIRMATION_MISMATCH");
  // Bound to the item set: a token for ITEM-2 alone cannot cancel the whole order.
  const itemToken = await ctx.tokenFor(PHONE_A, on(1), "cancel", "ITEM-2");
  const mm = await ctx.post(path, PHONE_A, body({ confirmation_token: itemToken, item_ids: ["ITEM-1", "ITEM-2"] }));
  assertProblem(mm, 409, "CONFIRMATION_MISMATCH");
  assert.match(mm.json.detail, /different items/);

  // Expiry: 15 minutes.
  ctx.clock.ms += TOKEN_TTL_MS;
  assertProblem(await ctx.post(path, PHONE_A, body({ confirmation_token: good })), 409, "CONFIRMATION_EXPIRED");
  ctx.clock.ms = T0;

  const listAfter = (await ctx.store.list(scopeFromPhone(PHONE_A, SALT))).filter((r) => r.order.order_number !== on(3));
  const listBefore = JSON.parse(before).filter((r) => r.order.order_number !== on(3));
  assert.deepEqual(listAfter, listBefore, "no refused write changed anything");
  // The untampered token still works inside its window.
  assertWriteResult(await ctx.post(path, PHONE_A, body({ confirmation_token: good })), 200, "completed");
});

test("idempotency: a repeat returns the first result, even after the token expired; a reused key is refused", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(1), "cancel");
  const req = { reason_id: "CHANGED_MIND", confirmation_token: token, idempotency_key: "adapter:cancel:abcdef" };
  const first = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, req);
  assertWriteResult(first, 200, "completed");
  ctx.clock.ms += TOKEN_TTL_MS + 60_000;
  const second = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, req);
  assert.equal(second.statusCode, 200);
  assert.equal(second.body, first.body, "byte-for-byte the first result, including its as_of");
  assert.equal(second.headers["idempotent-replayed"], "true");
  // A re-minted token with the same key is still the same request.
  ctx.clock.ms = T0;
  const third = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, { ...req, confirmation_token: "ct1.other.token" });
  assert.equal(third.body, first.body);
  // Same key, different request.
  assertProblem(await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, { ...req, reason_id: "TOO_SLOW" }), 422, "IDEMPOTENCY_KEY_REUSED", "idempotency_key");
  assertProblem(await ctx.post(`/orders/${on(2)}/cancel`, PHONE_A, req), 422, "IDEMPOTENCY_KEY_REUSED");
  // Malformed keys (a missing or empty key is derived; see the next test).
  for (const bad of ["short", "has space in it", 12345678]) {
    assertProblem(await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, { ...req, idempotency_key: bad }), 422, "IDEMPOTENCY_KEY_REQUIRED", "idempotency_key");
  }
  // Keys are per caller: B's identical key is a different record.
  const b = await ctx.ordersOf(PHONE_B);
  const tokenB = await ctx.tokenFor(PHONE_B, b(1), "cancel");
  assertWriteResult(await ctx.post(`/orders/${b(1)}/cancel`, PHONE_B, { ...req, confirmation_token: tokenB }), 200, "completed");
});

test("idempotency: concurrent duplicates create exactly one return and answer the same", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  const req = { reason_id: "SIZE_FIT", confirmation_token: token, idempotency_key: ctx.key() };
  const results = await Promise.all([1, 2, 3].map(() => ctx.post(`/orders/${on(5)}/items/ITEM-1/return`, PHONE_A, req)));
  for (const r of results) {
    assert.equal(r.statusCode, 201);
    assert.equal(r.json.return_id, results[0].json.return_id);
  }
  const rec = await ctx.store.get(scopeFromPhone(PHONE_A, SALT), on(5));
  assert.equal(rec.order.items[0].return.return_id, results[0].json.return_id);
});

// --------------------------------------------------------- create_return
test("create_return happy path: 201 accepted with return_id and pickup; state follows", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  const res = await ctx.post(`/orders/${on(5)}/items/item-1/return`, PHONE_A, {
    reason_id: "DAMAGED",
    refund_mode_id: "store_credit",
    evidence_ids: ["media:123"],
    confirmation_token: token,
    idempotency_key: ctx.key(),
  });
  assertWriteResult(res, 201, "accepted");
  assert.equal(res.json.return_id, "RT-TEST1");
  assert.equal(res.json.reference_id, res.json.return_id);
  assert.equal(res.json.completion_signal, "poll");
  assert.deepEqual(res.json.pickup, { date: addDays(TODAY, 1), window: "morning", window_label: "8 AM-12 PM" });
  assert.match(res.json.display_text, /refund of \$89\.00 goes to Store credit/);
  const refund = (await ctx.get("/refunds", PHONE_A, { return_id: "rt-test1" })).json;
  assert.equal(refund.return_state, "requested");
  assert.equal(refund.refund.state, "pending");
  assert.equal(refund.refund.destination_label, "Store credit");
  assert.equal(refund.refund.eta_type, "estimate");
  assert.equal((await ctx.elig(PHONE_A, on(5), "return", "ITEM-1")).json.reason_code, "ALREADY_RETURNED");
  const list = await ctx.get("/orders", PHONE_A);
  assert.equal(itemOf(list, on(5), "ITEM-1").status_label, "Return requested");
});

test("create_return defaults the refund mode, and refuses bad reasons, refund modes and evidence", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const path = `/orders/${on(5)}/items/ITEM-1/return`;
  const token = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  const base = () => ({ reason_id: "SIZE_FIT", confirmation_token: token, idempotency_key: ctx.key() });
  assertProblem(await ctx.post(path, PHONE_A, { ...base(), reason_id: "BORED" }), 422, "REASON_INVALID", "reason_id");
  assertProblem(await ctx.post(path, PHONE_A, { ...base(), reason_id: undefined }), 422, "REASON_INVALID");
  assertProblem(await ctx.post(path, PHONE_A, { ...base(), refund_mode_id: "bank_transfer" }), 422, "REFUND_MODE_INVALID", "refund_mode_id");
  assertProblem(await ctx.post(path, PHONE_A, { ...base(), evidence_ids: "ok-1, bad id" }), 422, "EVIDENCE_INVALID", "evidence_ids");
  assertProblem(await ctx.post(path, PHONE_A, { ...base(), evidence_ids: ["a", "b", "c", "d", "e", "f"] }), 422, "EVIDENCE_INVALID");
  assertProblem(await ctx.post(path, PHONE_A, null, { rawBody: "not json" }), 422, "BODY_INVALID", "body");
  assertProblem(await ctx.post(path, PHONE_A, null, { rawBody: "[1]" }), 422, "BODY_INVALID");
  assertProblem(await ctx.post(`/orders/${on(5)}/items/ITEM-9/return`, PHONE_A, base()), 404, "ITEM_NOT_FOUND", "item_id");
  const ok = await ctx.post(path, PHONE_A, base());
  assertWriteResult(ok, 201, "accepted");
  assert.match(ok.json.display_text, /goes to Visa card ending 4242/, "first refund mode by default");
});

test("create_return re-checks on the server: an ineligible item is 409, a changed fee is a mismatch", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  // A token for one item cannot return another (expired-window) item.
  const token = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  const expired = await ctx.post(`/orders/${on(6)}/items/ITEM-2/return`, PHONE_A, { reason_id: "SIZE_FIT", confirmation_token: token, idempotency_key: ctx.key() });
  assertProblem(expired, 409, "CONFIRMATION_MISMATCH"); // other order
  const sameOrder = await ctx.post(`/orders/${on(5)}/items/ITEM-2/return`, PHONE_A, { reason_id: "SIZE_FIT", confirmation_token: token, idempotency_key: ctx.key() });
  assertProblem(sameOrder, 409, "ACTION_NOT_ALLOWED");
  assert.equal(sameOrder.json.not_allowed_reason, "NOT_RETURNABLE");
  assert.match(sameOrder.json.display_text, /Personalised/);

  // The business changes the fee after the check: the old token no longer matches.
  const scope = scopeFromPhone(PHONE_A, SALT);
  const rec = await ctx.store.get(scope, on(5));
  rec.order.items[0].return_fee_minor = 299;
  assert.equal(await ctx.store.put(scope, rec.order, { expectedRev: rec.rev }), true);
  const changed = await ctx.post(`/orders/${on(5)}/items/ITEM-1/return`, PHONE_A, { reason_id: "SIZE_FIT", confirmation_token: token, idempotency_key: ctx.key() });
  assertProblem(changed, 409, "CONFIRMATION_MISMATCH");
  assert.match(changed.json.detail, /different fee/);
  assert.equal((await ctx.store.get(scope, on(5))).order.items[0].return, null);
});

// --------------------------------------------------------- refund_status
test("refund_status: pending, paid (with fee deduction), COD no-refund, cancelled-paid and nothing requested", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const pending = await ctx.get("/refunds", PHONE_A, { order_number: on(6) });
  assert.equal(pending.statusCode, 200);
  assert.ok(pending.json.as_of);
  assert.equal(pending.json.item_id, "ITEM-1");
  assert.equal(pending.json.return_state, "received");
  assert.deepEqual(pending.json.refund, {
    state: "pending",
    amount: { amount: 56, currency: "USD", display_text: "$56.00" },
    destination_label: "Visa card ending 4242",
    eta: addDays(TODAY, 3),
    eta_type: "estimate",
    breakdown: [{ label: "Wool Throw Blanket", amount: { amount: 56, currency: "USD", display_text: "$56.00" } }],
    no_refund_reason: null,
  });
  const paid = (await ctx.get("/refunds", PHONE_A, { order_number: on(7) })).json;
  assert.equal(paid.return_state, "closed");
  assert.equal(paid.refund.state, "paid");
  assert.equal(paid.refund.eta_type, "confirmed");
  assert.equal(paid.refund.amount.display_text, "$26.01");
  assert.deepEqual(paid.refund.breakdown.map((b) => [b.label, b.amount.display_text]), [
    ["Cedar Desk Organizer", "$31.00"],
    ["Return pickup fee", "-$4.99"],
  ]);
  const cod = (await ctx.get("/refunds", PHONE_A, { order_number: on(3) })).json;
  assert.equal(cod.item_id, "ITEM-2");
  assert.equal(cod.refund.state, "none");
  assert.equal(cod.refund.amount, null);
  assert.match(cod.refund.no_refund_reason, /cash-on-delivery/);
  const cancelled = (await ctx.get("/refunds", PHONE_A, { order_number: on(8) })).json;
  assert.equal(cancelled.return_state, null);
  assert.equal(cancelled.refund.state, "paid");
  const nothing = (await ctx.get("/refunds", PHONE_A, { order_number: on(5), item_id: "ITEM-1" })).json;
  assert.equal(nothing.refund.state, "none");
  assert.match(nothing.refund.no_refund_reason, /No return or cancellation/);
  const empty = (await ctx.get("/refunds", PHONE_A, { order_number: on(5) })).json;
  assert.deepEqual(empty.refunds, []);
  assert.equal(empty.refund, null);
});

test("refund_status lists several refunds on one order and leaves the top level empty", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const t1 = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  await ctx.post(`/orders/${on(5)}/items/ITEM-1/return`, PHONE_A, { reason_id: "SIZE_FIT", confirmation_token: t1, idempotency_key: ctx.key() });
  const t2 = await ctx.tokenFor(PHONE_A, on(5), "cancel", "ITEM-3");
  await ctx.post(`/orders/${on(5)}/cancel`, PHONE_A, { item_ids: ["ITEM-3"], reason_id: "TOO_SLOW", confirmation_token: t2, idempotency_key: ctx.key() });
  const res = (await ctx.get("/refunds", PHONE_A, { order_number: on(5) })).json;
  assert.deepEqual(res.refunds.map((r) => r.item_id), ["ITEM-1", "ITEM-3"]);
  assert.equal(res.return_state, null);
  assert.equal(res.refund, null);
  assert.equal(res.item_id, null);
});

test("refund_status input errors", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  assertProblem(await ctx.get("/refunds", PHONE_A), 422, "QUERY_INVALID", "order_number");
  assertProblem(await ctx.get("/refunds", PHONE_A, { return_id: "RT-NOPE1" }), 404, "RETURN_NOT_FOUND", "return_id");
  assertProblem(await ctx.get("/refunds", PHONE_A, { return_id: "'; drop" }), 404, "RETURN_NOT_FOUND");
  const rid = (await ctx.get("/refunds", PHONE_A, { order_number: on(6) })).json.return_id;
  assertProblem(await ctx.get("/refunds", PHONE_A, { return_id: rid, order_number: on(7) }), 404, "RETURN_NOT_FOUND");
  assertProblem(await ctx.get("/refunds", PHONE_A, { order_number: on(6), item_id: "ITEM-9" }), 404, "ITEM_NOT_FOUND");
});

// -------------------------------------------------------- change_delivery
test("change_delivery happy path: date, window and address move together; a token is required", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const path = `/orders/${on(2)}/change-delivery`;
  assertProblem(await ctx.post(path, PHONE_A, { date: addDays(TODAY, 2), idempotency_key: ctx.key() }), 422, "CONFIRMATION_REQUIRED");
  const token = await ctx.tokenFor(PHONE_A, on(2), "change_delivery");
  const res = await ctx.post(path, PHONE_A, { date: addDays(TODAY, 2), window: "Evening", address_id: "addr-work", confirmation_token: token, idempotency_key: ctx.key() });
  assertWriteResult(res, 200, "completed");
  assert.equal(res.json.reference_id, "DC-TEST1");
  assert.deepEqual(res.json.delivery, {
    edd: addDays(TODAY, 2),
    edd_type: "confirmed",
    window: "evening",
    window_label: "4 PM-8 PM",
    delivered_on: null,
    address_summary: "Unit 4, 88 Sample Park, Springfield",
    display_text: "Arriving Sun 25 Oct, 4 PM-8 PM at Unit 4, 88 Sample Park, Springfield",
  });
  const track = (await ctx.get(`/orders/${on(2)}/tracking`, PHONE_A)).json.shipments[0];
  assert.equal(track.status_label, "Delivery rescheduled");
  assert.equal(track.is_delayed, false);
  assert.match(track.last_event.text, /at the customer's request/);
});

test("change_delivery validation: boundaries, enums, empty change, and blocked orders", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const path = `/orders/${on(1)}/change-delivery`;
  const token = await ctx.tokenFor(PHONE_A, on(1), "change_delivery");
  const send = (extra) => ctx.post(path, PHONE_A, { confirmation_token: token, idempotency_key: ctx.key(), ...extra });
  assertWriteResult(await send({ date: TODAY }), 200, "completed");
  assertWriteResult(await send({ date: addDays(TODAY, 14) }), 200, "completed");
  assertProblem(await send({ date: addDays(TODAY, 15) }), 422, "DATE_INVALID", "date");
  assertProblem(await send({ date: addDays(TODAY, -1) }), 422, "DATE_INVALID");
  assertProblem(await send({ date: "24/10/2026" }), 422, "DATE_INVALID");
  assertProblem(await send({ window: "night" }), 422, "WINDOW_INVALID", "window");
  assertProblem(await send({ address_id: "ADDR-MARS" }), 422, "ADDRESS_INVALID", "address_id");
  assertProblem(await send({}), 422, "CHANGE_EMPTY");
  // A token for order 1 cannot change the store-pickup order 4.
  assertProblem(await ctx.post(`/orders/${on(4)}/change-delivery`, PHONE_A, { date: TODAY, confirmation_token: token, idempotency_key: ctx.key() }), 409, "CONFIRMATION_MISMATCH");
  // The token covers a shipment that has since been delivered: refused on the server.
  await ctx.post("/orders/deliver", PHONE_A, { order_number: on(1) });
  const late = await send({ date: addDays(TODAY, 3) });
  assertProblem(late, 409, "ACTION_NOT_ALLOWED");
  assert.equal(late.json.not_allowed_reason, "ALREADY_DELIVERED");
});

// ---------------------------------------------------------- cancel_return
test("cancel_return: cancels a requested return, then refuses; collected returns cannot be cancelled", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  const ret = await ctx.post(`/orders/${on(5)}/items/ITEM-1/return`, PHONE_A, { reason_id: "SIZE_FIT", confirmation_token: token, idempotency_key: ctx.key() });
  const rid = ret.json.return_id;
  assertProblem(await ctx.post(`/returns/${rid}/cancel`, PHONE_A, { idempotency_key: "bad key" }), 422, "IDEMPOTENCY_KEY_REQUIRED");
  const key = ctx.key();
  const res = await ctx.post(`/returns/${rid.toLowerCase()}/cancel`, PHONE_A, { idempotency_key: key });
  assertWriteResult(res, 200, "completed");
  assert.equal(res.json.reference_id, rid);
  assert.equal((await ctx.post(`/returns/${rid}/cancel`, PHONE_A, { idempotency_key: key })).body, res.body, "idempotent replay");
  const refund = (await ctx.get("/refunds", PHONE_A, { return_id: rid })).json;
  assert.equal(refund.return_state, "closed");
  assert.equal(refund.refund.state, "none");
  assert.match(refund.refund.no_refund_reason, /cancelled/);
  assert.equal((await ctx.elig(PHONE_A, on(5), "return", "ITEM-1")).json.allowed, true, "returnable again inside the window");
  const again = await ctx.post(`/returns/${rid}/cancel`, PHONE_A, { idempotency_key: ctx.key() });
  assertProblem(again, 409, "ACTION_NOT_ALLOWED");
  assert.equal(again.json.not_allowed_reason, "ALREADY_CANCELLED");
  const seeded = (await ctx.get("/refunds", PHONE_A, { order_number: on(6) })).json.return_id;
  const collected = await ctx.post(`/returns/${seeded}/cancel`, PHONE_A, { idempotency_key: ctx.key() });
  assertProblem(collected, 409, "ACTION_NOT_ALLOWED");
  assert.equal(collected.json.not_allowed_reason, "ALREADY_PICKED_UP");
  assertProblem(await ctx.post("/returns/RT-NOPE1/cancel", PHONE_A, { idempotency_key: ctx.key() }), 404, "RETURN_NOT_FOUND");
});

// ------------------------------------------------- create_support_request
test("create_support_request: 201 accepted with a ticket reference, idempotent, scoped to the caller", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const scope = scopeFromPhone(PHONE_A, SALT);
  const req = { category: "damaged_item", summary: "  The bag strap tore on first use.  ", order_number: on(5), item_id: "item-1", evidence_ids: ["media:1"], idempotency_key: ctx.key() };
  const res = await ctx.post("/support-requests", PHONE_A, req);
  assertWriteResult(res, 201, "accepted");
  assert.equal(res.json.reference_id, "SR-TEST1");
  assert.match(res.json.display_text, /SR-TEST1 is logged \(Damaged or defective item\)/);
  const again = await ctx.post("/support-requests", PHONE_A, req);
  assert.equal(again.body, res.body);
  const tickets = ctx.store._supportRequests(scope);
  assert.equal(tickets.length, 1);
  assert.deepEqual(
    { ...tickets[0], created_at: undefined },
    { reference_id: "SR-TEST1", category: "damaged_item", summary: "The bag strap tore on first use.", order_number: on(5), item_id: "ITEM-1", evidence_ids: ["media:1"], status: "open", created_at: undefined },
  );
  assertWriteResult(await ctx.post("/support-requests", PHONE_A, { category: "other", summary: "General question", idempotency_key: ctx.key() }), 201, "accepted");
});

test("create_support_request validation", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const send = (extra) => ctx.post("/support-requests", PHONE_A, { category: "other", summary: "Help", idempotency_key: ctx.key(), ...extra });
  assertProblem(await send({ category: "complaint" }), 422, "CATEGORY_INVALID", "category");
  assertProblem(await send({ summary: "" }), 422, "SUMMARY_INVALID", "summary");
  assertProblem(await send({ summary: "a\u0000b" }), 422, "SUMMARY_INVALID");
  assertProblem(await send({ summary: "x".repeat(1001) }), 422, "SUMMARY_INVALID");
  assertWriteResult(await send({ summary: "\u{1F600}".repeat(1000) }), 201, "accepted"); // code points, not UTF-16 units
  assertProblem(await send({ evidence_ids: [""] }), 422, "EVIDENCE_INVALID");
  assertProblem(await send({ item_id: "ITEM-1" }), 422, "BODY_INVALID", "order_number");
  assertProblem(await send({ order_number: on(5), item_id: "ITEM-9" }), 404, "ITEM_NOT_FOUND");
  assertProblem(await send({ idempotency_key: "bad key" }), 422, "IDEMPOTENCY_KEY_REQUIRED");
});

// A declarative connector sends no idempotency_key: the backend derives one.
test("writes without idempotency_key: a retry replays, a new action gets a new key", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  // Support request: the same details replay the same case; different details open a new one.
  const sr = { category: "delivery_problem", summary: "Cushion cover is late", order_number: on(2) };
  const a = await ctx.post("/support-requests", PHONE_A, sr);
  assertWriteResult(a, 201, "accepted");
  const b = await ctx.post("/support-requests", PHONE_A, sr);
  assert.equal(b.headers["idempotent-replayed"], "true");
  assert.equal(b.json.reference_id, a.json.reference_id);
  const c = await ctx.post("/support-requests", PHONE_A, { ...sr, summary: "Second problem" });
  assert.notEqual(c.json.reference_id, a.json.reference_id);
  // Cancel: a retry with the same token replays the first result.
  const token = await ctx.tokenFor(PHONE_A, on(1), "cancel");
  const req = { reason_id: "CHANGED_MIND", confirmation_token: token };
  const first = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, req);
  assertWriteResult(first, 200, "completed");
  const again = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, req);
  assert.equal(again.headers["idempotent-replayed"], "true");
  assert.equal(again.json.reference_id, first.json.reference_id);
  // Return: a fresh token for another item is a new action, not a replay.
  const t1 = await ctx.tokenFor(PHONE_A, on(5), "return", "ITEM-1");
  const r1 = await ctx.post(`/orders/${on(5)}/items/ITEM-1/return`, PHONE_A, { reason_id: "SIZE_FIT", confirmation_token: t1 });
  assertWriteResult(r1, 201, "accepted");
  assert.notEqual(r1.headers["idempotent-replayed"], "true");
});

// ------------------------------------------------------- cross-cutting
test("every read carries as_of", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const reads = [
    await ctx.get("/orders", PHONE_A),
    await ctx.get("/orders", PHONE_A, { order_number: on(1) }),
    await ctx.get(`/orders/${on(1)}/tracking`, PHONE_A),
    await ctx.elig(PHONE_A, on(1), "cancel"),
    await ctx.get("/refunds", PHONE_A, { order_number: on(6) }),
  ];
  for (const r of reads) {
    assert.equal(r.statusCode, 200);
    assert.equal(r.json.as_of, new Date(T0).toISOString());
    assert.equal(r.headers["cache-control"], "no-store");
  }
});

test("rev tokens: a stale writer fails even after a reset re-creates the same order", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const scope = scopeFromPhone(PHONE_A, SALT);
  const stale = await ctx.store.get(scope, on(1));
  await ctx.post("/orders/reset", PHONE_A);
  assert.equal(await ctx.store.put(scope, stale.order, { expectedRev: stale.rev }), false);
});

test("memory store retention: an expired order is invisible and re-seeded by order_lookup", async () => {
  const clock = { ms: T0 };
  const store = createMemoryStore({ ttlDays: 30, now: () => clock.ms });
  const ctx = setup({ store });
  const on = await ctx.ordersOf(PHONE_A);
  clock.ms += 31 * DAY_MS;
  ctx.clock.ms = clock.ms;
  assertProblem(await ctx.get(`/orders/${on(1)}/tracking`, PHONE_A), 404, "ORDER_NOT_FOUND");
  assert.equal((await ctx.get("/orders", PHONE_A)).json.orders.length, 5);
  assert.equal((await ctx.get(`/orders/${on(1)}/tracking`, PHONE_A)).statusCode, 200);
  assert.ok((await store.purgeExpired()) >= 0);
});

test("write conflict that survives every retry is 409 WRITE_CONFLICT (retryable), not a 500", async () => {
  const base = createMemoryStore();
  const store = { ...base, put: async (scope, order, opts = {}) => (opts.expectedRev !== undefined ? false : base.put(scope, order, opts)) };
  const ctx = setup({ store });
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(1), "cancel");
  const res = await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, { reason_id: "CHANGED_MIND", confirmation_token: token, idempotency_key: ctx.key() });
  assertProblem(res, 409, "WRITE_CONFLICT");
  assert.equal(res.json.retryable, true);
});

test("deliver: idempotent, refuses a cancelled order, needs a target; reset clears idempotency and tickets", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  assertProblem(await ctx.post("/orders/deliver", PHONE_A, {}), 422, "BODY_INVALID", "order_number");
  assertProblem(await ctx.post("/orders/deliver", PHONE_A, { order_number: "PP-0000-99" }), 404, "ORDER_NOT_FOUND");
  assert.equal((await ctx.post("/orders/deliver", PHONE_A, { order_number: on(2) })).json.already_delivered, false);
  assert.equal((await ctx.post("/orders/deliver", PHONE_A, { order_number: on(2) })).json.already_delivered, true);
  assertProblem(await ctx.post("/orders/deliver", PHONE_A, { order_number: on(8) }), 409, "ORDER_CANCELLED");
  const key = ctx.key();
  await ctx.post("/support-requests", PHONE_A, { category: "other", summary: "x", idempotency_key: key });
  const reset = await ctx.post("/orders/reset", PHONE_A);
  assert.deepEqual(reset.json, { reset: true, count: 12 });
  const scope = scopeFromPhone(PHONE_A, SALT);
  assert.equal(await ctx.store.getIdempotency(scope, key), null);
  assert.deepEqual(ctx.store._supportRequests(scope), []);
  assert.equal((await ctx.get(`/orders/${on(2)}/tracking`, PHONE_A)).json.shipments[0].status_label, "Delayed");
});

test("store failures become 500 INTERNAL_ERROR (retryable) without logging the phone", async () => {
  const store = { ...createMemoryStore(), list: async () => { throw new Error("boom"); } };
  const ctx = setup({ store });
  const res = await ctx.get("/orders", PHONE_A);
  assertProblem(res, 500, "INTERNAL_ERROR");
  assert.equal(res.json.retryable, true);
  assert.equal(JSON.stringify(ctx.logs).includes(PHONE_A), false);
});

test("no error ever comes back as HTTP 200, and every 4xx/5xx is problem+json", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const responses = [
    await ctx.get("/orders", PHONE_A, { page: "x" }),
    await ctx.elig(PHONE_A, on(1), "teleport"),
    await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, {}),
    await ctx.post(`/orders/${on(1)}/cancel`, PHONE_A, { reason_id: "CHANGED_MIND", idempotency_key: ctx.key() }),
    await ctx.post(`/orders/${on(1)}/change-delivery`, PHONE_A, { idempotency_key: ctx.key() }),
    await ctx.post("/support-requests", PHONE_A, {}),
    await ctx.get("/refunds", PHONE_A),
  ];
  for (const r of responses) {
    assert.ok(r.statusCode >= 400, r.body);
    assert.equal(r.headers["content-type"], "application/problem+json");
    assert.equal(r.json.success, undefined);
  }
  for (const l of ctx.logs) if (l.code) assert.ok(l.status >= 400);
});

// ------------------------------------------------- v0.2: exchange in chat
test("exchange in chat: options with stock and price difference, token, accepted with pickup", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const e = await ctx.elig(PHONE_A, on(9), "exchange");
  assert.equal(e.statusCode, 200, e.body);
  assert.equal(e.json.allowed, true);
  assert.equal(e.json.method, "in_chat");
  assert.ok(e.json.confirmation_token);
  assert.deepEqual(e.json.exchange_options.map((o) => [o.variant_id, o.in_stock]), [["SIZE-S", true], ["SIZE-L", true], ["SIZE-XL", false], ["SIZE-L-PREMIUM", true]]);
  assert.deepEqual(e.json.exchange_options[3].price_difference, { amount: 10, currency: "USD", display_text: "$10.00" });
  assert.equal(e.json.exchange_options[0].price_difference, null);
  assert.match(e.json.reason_text, /Out of stock: Size XL/);
  assert.deepEqual(e.json.reasons.map((r) => r.id), ["SIZE_FIT", "COLOUR", "DAMAGED"]);
  const res = await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "size-l", reason_id: "SIZE_FIT", confirmation_token: e.json.confirmation_token });
  assertWriteResult(res, 201, "accepted");
  assert.match(res.json.reference_id, /^EX-/);
  assert.equal(res.json.exchange_id, res.json.reference_id);
  assert.deepEqual(res.json.pickup, { date: addDays(TODAY, 1), window: "morning", window_label: "8 AM-12 PM" });
  assert.equal(res.json.new_item_edd, addDays(TODAY, 5));
  // replay, then the item shows the exchange and can't be exchanged or returned again
  const again = await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "size-l", reason_id: "SIZE_FIT", confirmation_token: e.json.confirmation_token });
  assert.equal(again.headers["idempotent-replayed"], "true");
  assert.equal(again.json.reference_id, res.json.reference_id);
  const page2 = await ctx.get("/orders", PHONE_A, { page: "2" });
  assert.equal(itemOf(page2, on(9), "ITEM-1").status_label, "Exchange requested");
  const after = await ctx.elig(PHONE_A, on(9), "return");
  assert.equal(after.json.allowed, false);
  assert.equal(after.json.reason_code, "ALREADY_RETURNED");
});

test("exchange in chat: a priced option answers outcome link and books nothing; out of stock and unknown options are refused", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const token = await ctx.tokenFor(PHONE_A, on(9), "exchange");
  const priced = await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "SIZE-L-PREMIUM", reason_id: "SIZE_FIT", confirmation_token: token });
  assert.equal(priced.statusCode, 200, priced.body);
  assert.equal(priced.json.outcome, "link");
  assert.equal(priced.json.reference_id, null);
  assert.match(priced.json.link_url, /^https:\/\/shop\.example\/.+variant=SIZE-L-PREMIUM$/);
  assert.match(priced.json.next_step, /Do not say it is exchanged/);
  const still = await ctx.elig(PHONE_A, on(9), "exchange");
  assert.equal(still.json.allowed, true, "nothing was booked");
  const t2 = await ctx.tokenFor(PHONE_A, on(9), "exchange");
  assertProblem(await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "SIZE-XL", reason_id: "SIZE_FIT", confirmation_token: t2 }), 409, "VARIANT_UNAVAILABLE", "variant_id");
  assertProblem(await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "SIZE-XXL", reason_id: "SIZE_FIT", confirmation_token: t2 }), 422, "VARIANT_INVALID", "variant_id");
  assertProblem(await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { reason_id: "SIZE_FIT", confirmation_token: t2 }), 422, "VARIANT_INVALID");
  assertProblem(await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "SIZE-L", reason_id: "CHANGED_MIND", confirmation_token: t2 }), 422, "REASON_INVALID");
  assertProblem(await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "SIZE-L", reason_id: "SIZE_FIT" }), 422, "CONFIRMATION_REQUIRED");
  const returnToken = await ctx.tokenFor(PHONE_A, on(9), "return");
  assertProblem(await ctx.post(`/orders/${on(9)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "SIZE-L", reason_id: "SIZE_FIT", confirmation_token: returnToken }), 409, "CONFIRMATION_MISMATCH");
});

test("exchange by link is unchanged for items without options, and create_exchange refuses them", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  await ctx.post("/orders/deliver", PHONE_A, { order_number: on(4) });
  const e = await ctx.elig(PHONE_A, on(4), "exchange");
  assert.equal(e.json.allowed, true);
  assert.equal(e.json.method, "link");
  assert.equal(e.json.confirmation_token, null);
  assert.equal(e.json.exchange_options, null);
  const t = await ctx.tokenFor(PHONE_A, on(9), "exchange");
  // a token for another order is a mismatch before anything else
  assertProblem(await ctx.post(`/orders/${on(4)}/items/ITEM-1/exchange`, PHONE_A, { variant_id: "SIZE-L", reason_id: "SIZE_FIT", confirmation_token: t }), 409, "CONFIRMATION_MISMATCH");
});

// ------------------------------------------------------- v0.2: warranty
test("warranty: covered item gets issue types and a token; claim accepted; photo required where needed; one open claim at a time", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const e = await ctx.elig(PHONE_A, on(10), "warranty");
  assert.equal(e.statusCode, 200, e.body);
  assert.equal(e.json.allowed, true);
  assert.ok(e.json.confirmation_token);
  assert.equal(e.json.covered_until, addDays(addMonths(addDays(TODAY, -146), 12), -1));
  assert.deepEqual(e.json.issue_types.map((i) => [i.id, i.needs_evidence]), [["WONT_TURN_ON", false], ["LEAKS", true], ["BROKEN_PART", true]]);
  assertProblem(await ctx.post(`/orders/${on(10)}/items/ITEM-1/warranty-claims`, PHONE_A, { issue_type: "LEAKS", description: "Water under it.", confirmation_token: e.json.confirmation_token }), 422, "EVIDENCE_REQUIRED", "evidence_ids");
  assertProblem(await ctx.post(`/orders/${on(10)}/items/ITEM-1/warranty-claims`, PHONE_A, { issue_type: "SMOKES", description: "x", confirmation_token: e.json.confirmation_token }), 422, "ISSUE_INVALID");
  assertProblem(await ctx.post(`/orders/${on(10)}/items/ITEM-1/warranty-claims`, PHONE_A, { issue_type: "WONT_TURN_ON", description: " ", confirmation_token: e.json.confirmation_token }), 422, "DESCRIPTION_INVALID");
  const res = await ctx.post(`/orders/${on(10)}/items/ITEM-1/warranty-claims`, PHONE_A, { issue_type: "wont_turn_on", description: "It stopped switching on.", confirmation_token: e.json.confirmation_token });
  assertWriteResult(res, 201, "accepted");
  assert.match(res.json.reference_id, /^WC-/);
  assert.equal(res.json.claim_id, res.json.reference_id);
  const again = await ctx.elig(PHONE_A, on(10), "warranty");
  assert.equal(again.json.allowed, false);
  assert.equal(again.json.reason_code, "CLAIM_OPEN");
  const status = await ctx.get("/warranty-claims", PHONE_A, { claim_id: res.json.claim_id.toLowerCase() });
  assert.equal(status.statusCode, 200);
  assert.deepEqual(status.json.claims.map((c) => [c.claim_id, c.status, c.issue_label]), [[res.json.claim_id, "submitted", "Doesn't switch on"]]);
  // a leak with a photo is accepted on another covered item (order 11 has only a rejected claim)
  const t11 = await ctx.tokenFor(PHONE_A, on(11), "warranty");
  assertWriteResult(await ctx.post(`/orders/${on(11)}/items/ITEM-1/warranty-claims`, PHONE_A, { issue_type: "LEAKS", description: "Leaks from the spout.", evidence_ids: "m1", confirmation_token: t11 }), 201, "accepted");
});

test("warranty: expired, no warranty and not delivered are not allowed; status shows the rejected claim's reason", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const expired = await ctx.elig(PHONE_A, on(12), "warranty");
  assert.equal(expired.json.allowed, false);
  assert.equal(expired.json.reason_code, "WARRANTY_EXPIRED");
  assert.match(expired.json.reason_text, /12-month warranty on Hand Mixer \(5-speed\) ended on/);
  assert.equal(expired.json.confirmation_token, null);
  const none = await ctx.elig(PHONE_A, on(6), "warranty", "ITEM-2");
  assert.equal(none.json.reason_code, "NO_WARRANTY");
  assertProblem(await ctx.elig(PHONE_A, on(5), "warranty"), 422, "ITEM_REQUIRED");
  const status = await ctx.get("/warranty-claims", PHONE_A, { order_number: on(11) });
  assert.equal(status.json.claims.length, 1);
  assert.equal(status.json.claims[0].status, "rejected");
  assert.match(status.json.claims[0].reason_text, /accidental damage isn't covered/);
  const all = await ctx.get("/warranty-claims", PHONE_A);
  assert.equal(all.json.claims.length, 1);
  assertProblem(await ctx.get("/warranty-claims", PHONE_A, { claim_id: "WC-NOPE1234" }), 404, "CLAIM_NOT_FOUND", "claim_id");
  // another caller sees none of it
  const b = await ctx.get("/warranty-claims", PHONE_B);
  assert.deepEqual(b.json.claims, []);
  const tokenA = await ctx.tokenFor(PHONE_A, on(10), "warranty");
  const onB = await ctx.ordersOf(PHONE_B);
  assertProblem(await ctx.post(`/orders/${onB(10)}/items/ITEM-1/warranty-claims`, PHONE_B, { issue_type: "WONT_TURN_ON", description: "x", confirmation_token: tokenA }), 422, "CONFIRMATION_INVALID");
});

// --------------------------------------------------------- v0.2: invoice
test("invoice: available once shipped, not before shipping or for an order cancelled before dispatch", async () => {
  const ctx = setup();
  const on = await ctx.ordersOf(PHONE_A);
  const inv = await ctx.get(`/orders/${on(5)}/invoice`, PHONE_A);
  assert.equal(inv.statusCode, 200);
  assert.equal(inv.json.available, true);
  assert.equal(inv.json.invoice_number, `INV-${on(5).slice(3)}`);
  assert.equal(inv.json.document_url, `https://docs.shop.example/invoices/INV-${on(5).slice(3)}.pdf`);
  assert.deepEqual(inv.json.total, { amount: 129, currency: "USD", display_text: "$129.00" });
  assert.equal(inv.json.reason_text, null);
  const preparing = await ctx.get(`/orders/${on(1)}/invoice`, PHONE_A);
  assert.equal(preparing.json.available, false);
  assert.match(preparing.json.reason_text, /issued when the order ships/);
  assert.equal(preparing.json.document_url, null);
  const cancelled = await ctx.get(`/orders/${on(8)}/invoice`, PHONE_A);
  assert.equal(cancelled.json.available, false);
  assert.match(cancelled.json.reason_text, /cancelled before it shipped/);
  assertProblem(await ctx.get("/orders/PP-0000-99/invoice", PHONE_A), 404, "ORDER_NOT_FOUND");
});

await run();
