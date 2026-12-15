// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// post-purchase-mock business rules for post-purchase tool contract v0.1, plus the
// v0.2 optional tools (exchange in chat, invoice, warranty).
// Pure functions only: no I/O, no clock, no environment. Both Lambda handlers
// call into this module, and the tests exercise it directly. "today" is always
// passed in as a YYYY-MM-DD string and "now" as an ISO timestamp.
//
// Stored order shape (one document per order, see seed.mjs):
//   { order_number, placed_at, currency, shipping_minor,
//     payment: { method, label }, address: { address_id, summary },
//     items: [{ item_id, name, qty, unit_price_minor, shipment_id, returnable,
//               not_returnable_reason?, exchangeable, return_fee_minor,
//               exchange_variants?: [{ variant_id, label, in_stock, price_difference_minor }],
//               warranty?: { months, covered, not_covered_reason? },
//               cancel: null | Cancel, return: null | Return,
//               exchange?: null | Exchange, warranty_claims?: [Claim] }],
//     shipments: [{ shipment_id, type: home|pickup, status, carrier,
//                   tracking_number, tracking_url, edd, edd_type, window,
//                   delivered_on, is_delayed, delay_reason, pickup, events[] }] }

// ===========================================================================
// Policy constants
// ===========================================================================
export const RETURN_WINDOW_DAYS = 7; // inclusive: delivered_on + 7 is the last day
export const CHANGE_DELIVERY_MAX_DAYS_AHEAD = 14; // inclusive: today + 14 is the last day
export const DATE_OPTIONS_SHOWN = 5; // eligibility_check offers this many dates
export const PAGE_SIZE = 5; // order_lookup returns at most this many orders per page
export const SUMMARY_MAX_LENGTH = 1000;
export const MAX_EVIDENCE_IDS = 5;
export const REFUND_ETA_DAYS = 5; // card refunds land within this many days of the trigger
export const RETURN_REFUND_AFTER_PICKUP_DAYS = 7;
export const EXCHANGE_NEW_ITEM_DAYS = 4; // the replacement arrives within this many days of the pickup
export const WARRANTY_INSPECTION_WORKING_DAYS = 3;
export const DESCRIPTION_MAX_LENGTH = 1000;

export const DELIVERY_WINDOWS = Object.freeze({
  morning: "8 AM-12 PM",
  afternoon: "12 PM-4 PM",
  evening: "4 PM-8 PM",
});
export const DELIVERY_WINDOW_IDS = Object.freeze(Object.keys(DELIVERY_WINDOWS));

export const ACTIONS = Object.freeze(["cancel", "return", "exchange", "change_delivery", "warranty"]);

// Reasons are the business's own wording; the agent shows the label and sends the id.
export const RETURN_REASONS = Object.freeze({
  DAMAGED: { label: "Arrived damaged or defective", needs_evidence: true },
  WRONG_ITEM: { label: "Received the wrong item", needs_evidence: true },
  NOT_AS_DESCRIBED: { label: "Not as described", needs_evidence: true },
  SIZE_FIT: { label: "Size or fit issue", needs_evidence: false },
  CHANGED_MIND: { label: "No longer needed", needs_evidence: false },
});
export const CANCEL_REASONS = Object.freeze({
  CHANGED_MIND: { label: "No longer needed", needs_evidence: false },
  ORDERED_BY_MISTAKE: { label: "Ordered by mistake", needs_evidence: false },
  FOUND_CHEAPER: { label: "Found a better price", needs_evidence: false },
  TOO_SLOW: { label: "Delivery is taking too long", needs_evidence: false },
});

export const EXCHANGE_REASONS = Object.freeze({
  SIZE_FIT: { label: "Size or fit issue", needs_evidence: false },
  COLOUR: { label: "Prefer another colour or style", needs_evidence: false },
  DAMAGED: { label: "Arrived damaged or defective", needs_evidence: true },
});
// Warranty issue types (the business's wording). A photo is needed where needs_evidence is true.
export const WARRANTY_ISSUES = Object.freeze({
  WONT_TURN_ON: { label: "Doesn't switch on", needs_evidence: false },
  LEAKS: { label: "Leaks", needs_evidence: true },
  BROKEN_PART: { label: "A part is broken", needs_evidence: true },
});
export const CLAIM_STATES = Object.freeze(["submitted", "in_review", "approved", "rejected", "repair_scheduled", "replaced", "closed"]);
const OPEN_CLAIM = new Set(["submitted", "in_review", "approved", "repair_scheduled"]);

export const SUPPORT_CATEGORIES = Object.freeze({
  damaged_item: "Damaged or defective item",
  missing_item: "Missing item",
  wrong_item: "Wrong item received",
  delivery_problem: "Delivery problem",
  refund_problem: "Refund problem",
  payment_problem: "Payment problem",
  other: "Other",
});
export const SUPPORT_CATEGORY_IDS = Object.freeze(Object.keys(SUPPORT_CATEGORIES));

// The caller's saved addresses (synthetic, the same for every caller).
export const ADDRESS_BOOK = Object.freeze([
  { address_id: "ADDR-HOME", summary: "12 Example Lane, Springfield" },
  { address_id: "ADDR-WORK", summary: "Unit 4, 88 Sample Park, Springfield" },
]);

export const SHIPMENT_STATUSES = Object.freeze([
  "processing",
  "in_transit",
  "out_for_delivery",
  "rescheduled",
  "delivered",
  "ready_for_pickup",
  "collected",
  "cancelled",
]);
const SHIPMENT_LABELS = {
  processing: "Preparing to ship",
  in_transit: "On the way",
  out_for_delivery: "Out for delivery today",
  rescheduled: "Delivery rescheduled",
  delivered: "Delivered",
  ready_for_pickup: "Ready for pickup",
  collected: "Collected from store",
  cancelled: "Cancelled",
};
const CANCELLABLE = new Set(["processing", "in_transit", "rescheduled"]);
const CHANGEABLE = new Set(["processing", "in_transit", "out_for_delivery", "rescheduled"]);
const RECEIVED = new Set(["delivered", "collected"]);

// Internal return status -> contract return_state.
export const RETURN_STATES = Object.freeze(["requested", "picked_up", "received", "rejected", "closed"]);
const RETURN_LABELS = {
  requested: "Return requested",
  picked_up: "Return picked up",
  received: "Return received",
  rejected: "Return rejected",
  closed: "Returned",
};
export const returnState = (ret) => (ret.status === "cancelled" ? "closed" : ret.status);
export const activeReturn = (item) => (item.return && item.return.status !== "cancelled" ? item.return : null);

// ===========================================================================
// Dates (YYYY-MM-DD strings, calendar arithmetic in UTC)
// ===========================================================================
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const isIsoDate = (s) => {
  if (typeof s !== "string") return false;
  const m = ISO_DATE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
};

export const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

// Calendar months, clamped to the last day of the target month (31 Jan + 1 month = 28/29 Feb).
export const addMonths = (iso, months) => {
  const [y, m, d] = iso.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
};
export const daysBetween = (fromIso, toIso) =>
  Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000);

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2026-10-24" -> "Sat 24 Oct". Deterministic (no locale data needed).
export const displayDate = (iso) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

// Calendar date "now" in an IANA time zone, as YYYY-MM-DD.
export const todayIn = (timeZone, nowMs) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
};

// Validate the clock settings once, at Lambda init, so a typo fails the cold
// start with a clear message instead of every request. `env` is passed in to
// keep this module free of process state. An empty DEMO_TODAY counts as unset.
// -> { timeZone, demoToday | null }
export const checkClockConfig = (env) => {
  const timeZone = env.BUSINESS_TIMEZONE || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`BUSINESS_TIMEZONE "${timeZone}" is not a valid IANA time zone, for example "UTC" or "Asia/Kolkata"`);
  }
  const demoToday = env.DEMO_TODAY || null;
  if (demoToday !== null && !isIsoDate(demoToday)) {
    throw new Error(`DEMO_TODAY "${demoToday}" must be a real calendar date in YYYY-MM-DD format, or unset`);
  }
  return { timeZone, demoToday };
};

// Same idea for the data settings. Empty values count as unset.
// -> { ttlDays, currency }
export const checkDataConfig = (env) => {
  const ttlRaw = env.SEED_TTL_DAYS || "30";
  const ttlDays = Number(ttlRaw);
  if (!/^\d+$/.test(ttlRaw) || ttlDays < 1 || ttlDays > 365) {
    throw new Error(`SEED_TTL_DAYS "${ttlRaw}" must be a whole number of days from 1 to 365`);
  }
  const currency = env.CURRENCY || "USD";
  try {
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error();
    money(0, currency);
  } catch {
    throw new Error(`CURRENCY "${currency}" must be an upper-case ISO 4217 code, for example "USD" or "INR"`);
  }
  return { ttlDays, currency };
};

// ===========================================================================
// Money. Stored as integer minor units; rendered as {amount, currency,
// display_text} so the agent quotes display_text and never does arithmetic.
// ===========================================================================
const fractionDigits = (currency) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;

export const money = (amountMinor, currency) => {
  const digits = fractionDigits(currency);
  const amount = amountMinor / 10 ** digits;
  const display_text = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount);
  return { amount, currency, display_text };
};

// ===========================================================================
// Identifiers
// ===========================================================================
// The phone arrives from the $WHATSAPP_PHONE_NUMBER connector macro. Normalize to
// digits; anything that is not a plausible E.164 number (including an unresolved
// macro literal or "''") counts as missing, so the API fails closed.
export const normalizePhone = (raw) => String(raw ?? "").replace(/\D/g, "");
export const isUsablePhone = (digits) => /^\d{6,15}$/.test(digits);

// Order numbers look like PP-1234-01. Accept any casing, spacing or dash layout
// the model might send ("pp123401", "PP 1234 01").
export const normalizeOrderNumber = (raw) => {
  const compact = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const m = /^PP(\d{4})(\d{2})$/.exec(compact);
  return m ? `PP-${m[1]}-${m[2]}` : compact;
};
// True only for the canonical PP-1234-01 form. Anything else cannot name a
// stored order, and must not reach the store: both stores reject an empty or
// oversized key with an error (a 500) instead of a miss.
export const ORDER_NUMBER_RE = /^PP-\d{4}-\d{2}$/;
export const isValidOrderNumber = (orderNumber) => ORDER_NUMBER_RE.test(orderNumber);
export const normalizeItemId = (raw) => String(raw ?? "").trim().toUpperCase();
export const normalizeReturnId = (raw) => String(raw ?? "").trim().toUpperCase();
export const RETURN_ID_RE = /^RT-[A-Z0-9]{4,32}$/;
// Idempotency keys: the adapter derives them (phone + action + order + item +
// token); the model never invents one.
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,200}$/;
export const EVIDENCE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

// ===========================================================================
// Problem details (RFC 9457). One catalog entry per code: HTTP status, stable
// title, whether retrying the same request can succeed, the offending field,
// a one-sentence `detail` for the agent (what to do next) and a customer-safe
// `display_text` the agent may relay as is.
// ===========================================================================
export const PROBLEM_TYPE_BASE = "urn:post-purchase:problem:";

const SORRY = "Sorry, something went wrong on our side. Let me get a person to help you.";

const CATALOG = {
  SCOPE_REQUIRED: {
    status: 400,
    title: "Caller scope missing",
    field: "phone",
    detail:
      "The caller's phone was not injected, so apologize, do not ask the customer for it, and offer a human agent (integrators: bind `phone` to the WHATSAPP_PHONE_NUMBER macro).",
    display_text: SORRY,
  },
  QUERY_INVALID: {
    status: 422,
    title: "Invalid query parameter",
    detail: "A query parameter is missing or malformed; fix the parameter named in `field` and call again.",
    display_text: "Sorry, I couldn't look that up. Could you tell me the order number again?",
  },
  ACTION_INVALID: {
    status: 422,
    title: "Invalid action",
    field: "action",
    detail: `Send action as one of: ${ACTIONS.join(", ")}.`,
    display_text: "Sorry, I couldn't check that. What would you like to do with this order?",
  },
  ITEM_REQUIRED: {
    status: 422,
    title: "Item required",
    field: "item_id",
    detail: "This order has more than one item, so ask the customer which one and send its item_id from order_lookup.",
    display_text: "Which item from this order do you mean?",
  },
  ORDER_NOT_FOUND: {
    status: 404,
    title: "Order not found",
    field: "order_number",
    detail:
      "No order with this number exists for this customer, so ask them to confirm it or call order_lookup without a number to show their recent orders.",
    display_text: "I couldn't find that order on this WhatsApp number. Could you check the order number?",
  },
  ITEM_NOT_FOUND: {
    status: 404,
    title: "Item not found",
    field: "item_id",
    detail: "This order has no item with that item_id, so call order_lookup with the order number and use one of its item_id values.",
    display_text: "I couldn't find that item in this order.",
  },
  RETURN_NOT_FOUND: {
    status: 404,
    title: "Return not found",
    field: "return_id",
    detail: "No return with this id exists for this customer, so call refund_status with the order number instead.",
    display_text: "I couldn't find that return on this WhatsApp number.",
  },
  ACTION_NOT_ALLOWED: {
    status: 409,
    title: "Action not allowed",
    detail: "The business does not allow this action on this order or item right now; relay display_text and do not retry.",
    display_text: "Sorry, that can't be done for this order.",
  },
  CONFIRMATION_REQUIRED: {
    status: 422,
    title: "Confirmation token required",
    field: "confirmation_token",
    detail:
      "Every write needs the confirmation_token from eligibility_check, so call eligibility_check for this action, show the customer what it returns, get a clear yes, then call again with its token.",
    display_text: "Let me check that for you first.",
  },
  CONFIRMATION_INVALID: {
    status: 422,
    title: "Confirmation token invalid",
    field: "confirmation_token",
    detail:
      "This confirmation_token was not issued for this customer by eligibility_check, so call eligibility_check again and use the token it returns, unchanged.",
    display_text: "Let me check that again for you first.",
  },
  CONFIRMATION_EXPIRED: {
    status: 409,
    title: "Confirmation token expired",
    field: "confirmation_token",
    detail:
      "The confirmation_token has expired, so call eligibility_check again, show the customer the current terms, and ask for a fresh yes before writing.",
    display_text: "That took a little while, so let me re-check the details before I go ahead.",
  },
  CONFIRMATION_MISMATCH: {
    status: 409,
    title: "Confirmation token does not match",
    field: "confirmation_token",
    detail:
      "The confirmation_token was issued for a different action, item, fee or refund option than this request (or the terms changed since), so call eligibility_check again, show the customer the new terms and ask for a fresh yes.",
    display_text: "The details have changed since I checked, so let me re-check before I go ahead.",
  },
  IDEMPOTENCY_KEY_REQUIRED: {
    status: 422,
    title: "Idempotency key required",
    field: "idempotency_key",
    detail:
      "A sent idempotency_key must be 8 to 200 characters from [A-Za-z0-9._:-]; omit it to let the backend derive one from the request and its confirmation_token.",
    display_text: SORRY,
  },
  IDEMPOTENCY_KEY_REUSED: {
    status: 422,
    title: "Idempotency key reused",
    field: "idempotency_key",
    detail: "This idempotency_key was already used for a different request, so derive a new key for this request.",
    display_text: SORRY,
  },
  REASON_INVALID: {
    status: 422,
    title: "Invalid reason",
    field: "reason_id",
    detail: "Send reason_id as one of the reasons[].id values from eligibility_check, after asking the customer which fits best.",
    display_text: "Could you tell me the reason, so I can pick the right option?",
  },
  REFUND_MODE_INVALID: {
    status: 422,
    title: "Invalid refund option",
    field: "refund_mode_id",
    detail: "Send refund_mode_id as one of the refund_modes[].id values from eligibility_check, or omit it to use the first one.",
    display_text: "How would you like to get your refund?",
  },
  DATE_INVALID: {
    status: 422,
    title: "Invalid delivery date",
    field: "date",
    detail: "Send date as YYYY-MM-DD within the allowed range.",
    display_text: "Sorry, that date isn't available. Could you pick another one?",
  },
  WINDOW_INVALID: {
    status: 422,
    title: "Invalid delivery window",
    field: "window",
    detail: `Send window as one of: ${DELIVERY_WINDOW_IDS.join(", ")}.`,
    display_text: "Which time window works for you?",
  },
  ADDRESS_INVALID: {
    status: 422,
    title: "Invalid address",
    field: "address_id",
    detail: "Send address_id as one of the options.addresses[].id values from eligibility_check.",
    display_text: "Which of your saved addresses should we deliver to?",
  },
  CHANGE_EMPTY: {
    status: 422,
    title: "Nothing to change",
    field: "body",
    detail: "Send at least one of date, window or address_id.",
    display_text: "What would you like to change about the delivery?",
  },
  CATEGORY_INVALID: {
    status: 422,
    title: "Invalid category",
    field: "category",
    detail: `Send category as one of: ${SUPPORT_CATEGORY_IDS.join(", ")}.`,
    display_text: "Could you tell me a little more about the problem?",
  },
  SUMMARY_INVALID: {
    status: 422,
    title: "Invalid summary",
    field: "summary",
    detail: `Send summary as a plain string of 1 to ${SUMMARY_MAX_LENGTH} characters with no NUL characters.`,
    display_text: "Could you describe the problem in a sentence or two?",
  },
  EVIDENCE_INVALID: {
    status: 422,
    title: "Invalid evidence ids",
    field: "evidence_ids",
    detail: `Send evidence_ids as an array of at most ${MAX_EVIDENCE_IDS} ids from the platform media upload, or omit it.`,
    display_text: SORRY,
  },
  VARIANT_INVALID: {
    status: 422,
    title: "Invalid exchange option",
    field: "variant_id",
    detail: "Send variant_id as one of the exchange_options[].variant_id values from eligibility_check with action=exchange, after asking the customer which one they want.",
    display_text: "Which size or colour would you like instead?",
  },
  VARIANT_UNAVAILABLE: {
    status: 409,
    title: "Exchange option out of stock",
    field: "variant_id",
    detail: "That option is out of stock now, so call eligibility_check with action=exchange again and offer only options with in_stock true.",
    display_text: "Sorry, that size is out of stock right now. Would another option work?",
  },
  ISSUE_INVALID: {
    status: 422,
    title: "Invalid warranty issue",
    field: "issue_type",
    detail: "Send issue_type as one of the issue_types[].id values from eligibility_check with action=warranty, after asking the customer which fits.",
    display_text: "Could you tell me what's wrong with it, so I can pick the right option?",
  },
  DESCRIPTION_INVALID: {
    status: 422,
    title: "Invalid description",
    field: "description",
    detail: `Send description as a plain string of 1 to ${DESCRIPTION_MAX_LENGTH} characters in the customer's words, with no NUL characters.`,
    display_text: "Could you describe the problem in a sentence or two?",
  },
  EVIDENCE_REQUIRED: {
    status: 422,
    title: "Photo required",
    field: "evidence_ids",
    detail: "This issue type needs a photo: ask the customer once for a photo of the problem and send its evidence id; if they can't send one, offer a support case instead.",
    display_text: "Could you send a photo of the problem? I need it to file the claim.",
  },
  CLAIM_NOT_FOUND: {
    status: 404,
    title: "Warranty claim not found",
    field: "claim_id",
    detail: "No warranty claim with this id exists for this customer, so call warranty_claim_status with the order number instead.",
    display_text: "I couldn't find that warranty claim on this WhatsApp number.",
  },
  BODY_INVALID: {
    status: 422,
    title: "Invalid request body",
    field: "body",
    detail: "Send a JSON object as the request body.",
    display_text: SORRY,
  },
  WRITE_CONFLICT: {
    status: 409,
    title: "Concurrent update",
    retryable: true,
    detail:
      "The order kept changing while this request was applied; read the current state (order_lookup or refund_status) before retrying once with the same idempotency_key.",
    display_text: "Sorry, that didn't go through yet. Let me check the latest status.",
  },
  ORDER_CANCELLED: {
    status: 409,
    title: "Order cancelled",
    detail: "This order was cancelled, so it cannot be marked delivered; pick another order.",
    display_text: "This order was cancelled.",
  },
  ROUTE_NOT_FOUND: {
    status: 404,
    title: "Route not found",
    detail: "This path is not part of the API; check the OpenAPI document for the supported routes.",
    display_text: SORRY,
  },
  INTERNAL_ERROR: {
    status: 500,
    title: "Internal error",
    retryable: true,
    detail:
      "Something failed on our side and the outcome is unknown, so read the current state (order_lookup or refund_status) before retrying once with the same idempotency_key; if it fails again, offer a human agent.",
    display_text: SORRY,
  },
  // Emitted only by API Gateway (gateway responses in main.tf), never by the
  // Lambdas. Listed so the catalog is complete; main.tf copies these fields.
  API_KEY_INVALID: {
    status: 403,
    title: "API key missing or invalid",
    detail: "The connector's API key was missing or rejected, so apologize and offer a human agent (integrators: send the key in the x-api-key header).",
    display_text: SORRY,
  },
  REQUEST_REJECTED: {
    status: 400,
    title: "Request rejected",
    detail: "The gateway rejected this request before it reached the API, so do not retry it; offer the customer a human agent.",
    display_text: SORRY,
  },
  THROTTLED: {
    status: 429,
    title: "Too many requests",
    retryable: true,
    detail: "Requests are arriving too fast, so wait a few seconds and retry once; if it fails again, offer the customer a human agent.",
    display_text: "Sorry, we're a little busy right now. Give me a moment.",
  },
  QUOTA_EXCEEDED: {
    status: 429,
    title: "Daily quota exceeded",
    detail: "The daily request quota is used up, so do not retry; apologize and offer the customer a human agent.",
    display_text: SORRY,
  },
};
export const PROBLEM_CODES = Object.freeze(Object.keys(CATALOG));
export const GATEWAY_ONLY_CODES = Object.freeze(["API_KEY_INVALID", "REQUEST_REJECTED", "THROTTLED", "QUOTA_EXCEEDED"]);
export const problemEntry = (code) => CATALOG[code];

const kebab = (code) => code.toLowerCase().replace(/_/g, "-");

// Build an RFC 9457 body: {type, title, status, code, display_text, retryable,
// detail, field?, ...extensions}. `overrides` may replace detail, display_text
// and field, and add extension members (for example not_allowed_reason).
export const problem = (code, overrides = {}) => {
  const entry = CATALOG[code];
  if (!entry) throw new Error(`unknown problem code ${code}`);
  const { detail, display_text: displayText, field: fieldOverride, ...extensions } = overrides;
  const field = "field" in overrides ? fieldOverride : entry.field;
  const body = {
    type: `${PROBLEM_TYPE_BASE}${kebab(code)}`,
    title: entry.title,
    status: entry.status,
    code,
    display_text: displayText ?? entry.display_text,
    retryable: entry.retryable === true,
    detail: detail ?? entry.detail,
  };
  if (field) body.field = field;
  return Object.assign(body, extensions);
};

// ===========================================================================
// Lookups and derived status
// ===========================================================================
export const findItem = (order, itemId) =>
  (order.items ?? []).find((i) => i.item_id === normalizeItemId(itemId)) ?? null;
export const findShipment = (order, shipmentId) => (order.shipments ?? []).find((s) => s.shipment_id === shipmentId) ?? null;
export const shipmentOf = (order, item) => findShipment(order, item.shipment_id);

export const shipmentLabel = (s) => {
  if (!s) return "Status unavailable";
  if (s.status === "in_transit" && s.is_delayed) return "Delayed";
  return SHIPMENT_LABELS[s.status] ?? "Status unavailable";
};

export const itemStatusLabel = (order, item) => {
  if (item.cancel) return item.cancel.status === "requested" ? "Cancellation requested" : "Cancelled";
  const ret = activeReturn(item);
  if (ret) return RETURN_LABELS[returnState(ret)];
  if (item.exchange) return "Exchange requested";
  return shipmentLabel(shipmentOf(order, item));
};

// One label per distinct item status, in item order: "Delivered, On the way".
export const orderStatusLabel = (order) => {
  const labels = [...new Set((order.items ?? []).map((i) => itemStatusLabel(order, i)))];
  return labels.join(", ");
};

export const returnDeadline = (order, item) => {
  const s = shipmentOf(order, item);
  return s && RECEIVED.has(s.status) && s.delivered_on ? addDays(s.delivered_on, RETURN_WINDOW_DAYS) : null;
};

const lineMinor = (item) => item.unit_price_minor * item.qty;
const titles = (items) => items.map((i) => i.name).join(", ");

const refundModesFor = (order, action) => {
  const method = order.payment?.method;
  if (action === "cancel") return method === "cod" ? [] : [{ id: "original", label: order.payment.label }];
  if (method === "cod") {
    return [
      { id: "store_credit", label: "Store credit" },
      { id: "bank_transfer", label: "Bank transfer (we send a secure link for your bank details)" },
    ];
  }
  return [
    { id: "original", label: order.payment.label },
    { id: "store_credit", label: "Store credit" },
  ];
};
export const refundModeLabel = (order, action, id) => refundModesFor(order, action).find((m) => m.id === id)?.label ?? null;

const reasonList = (catalog) => Object.entries(catalog).map(([id, r]) => ({ id, label: r.label, needs_evidence: r.needs_evidence }));

const windowOptions = () => DELIVERY_WINDOW_IDS.map((id) => ({ id, label: DELIVERY_WINDOWS[id] }));
const dateOptions = (today) =>
  Array.from({ length: DATE_OPTIONS_SHOWN }, (_, n) => {
    const d = addDays(today, n + 1);
    return { id: d, label: displayDate(d) };
  });
const addressOptions = () => ADDRESS_BOOK.map((a) => ({ id: a.address_id, label: a.summary }));

// ===========================================================================
// Eligibility. evaluate() is the single source of truth: eligibility_check
// shows it, order_lookup derives actions[] from it, and every write re-runs it
// on the server before writing, whatever the agent checked before.
//
// -> { allowed, reason_code, reason_text, item_ids, deadline, fee_minor,
//      reasons, refund_modes, options, method, link_url }
// `itemIds` is null (the whole order) or an array of normalized item ids that
// all exist in the order (the caller checks existence first).
// ===========================================================================
const notAllowed = (reasonCode, reasonText, extra = {}) => ({
  allowed: false,
  reason_code: reasonCode,
  reason_text: reasonText,
  item_ids: [],
  deadline: null,
  fee_minor: 0,
  reasons: [],
  refund_modes: [],
  options: null,
  method: "in_chat",
  link_url: null,
  exchange_options: null,
  issue_types: null,
  covered_until: null,
  needs: [],
  ...extra,
});

const cancelBlock = (order, item) => {
  if (item.cancel) return ["ALREADY_CANCELLED", `${item.name} is already cancelled.`];
  if (activeReturn(item)) return ["ALREADY_RETURNED", `${item.name} already has a return open.`];
  const s = shipmentOf(order, item);
  if (!s) return ["NOT_CANCELLABLE", `${item.name} can't be cancelled in chat.`];
  if (CANCELLABLE.has(s.status)) return null;
  if (RECEIVED.has(s.status)) {
    return ["ALREADY_DELIVERED", `${item.name} has already been delivered, so it can't be cancelled. You can ask to return it instead.`];
  }
  if (s.status === "out_for_delivery") {
    return ["OUT_FOR_DELIVERY", `${item.name} is out for delivery today, so it can't be cancelled any more. You can refuse it at the door or return it after delivery.`];
  }
  if (s.status === "ready_for_pickup") {
    return ["AT_PICKUP_STORE", `${item.name} is already waiting at the pickup store, so it can't be cancelled in chat. If it isn't collected, it goes back automatically and is refunded.`];
  }
  return ["ALREADY_CANCELLED", `${item.name} is already cancelled.`];
};

const evaluateCancel = (order, itemIds) => {
  const explicit = itemIds !== null;
  const targets = explicit ? itemIds.map((id) => findItem(order, id)) : order.items.filter((i) => !i.cancel && !activeReturn(i));
  if (targets.length === 0) return notAllowed("ALREADY_CANCELLED", "Nothing on this order can be cancelled any more.");
  const blocks = targets.map((i) => [i, cancelBlock(order, i)]);
  const ok = blocks.filter(([, b]) => !b).map(([i]) => i);
  const firstBlock = blocks.find(([, b]) => b)?.[1];
  if (ok.length === 0 || (explicit && firstBlock)) return notAllowed(firstBlock[0], firstBlock[1]);
  const pending = ok.filter((i) => shipmentOf(order, i).status !== "processing");
  let text =
    ok.length === targets.length && !explicit ? "This order can be cancelled." : `${titles(ok)} can be cancelled.`;
  if (!explicit && ok.length < targets.length) text = `Only ${titles(ok)} can still be cancelled; the rest of the order can't.`;
  if (pending.length) text += ` ${titles(pending)} has already shipped, so we'll ask the courier to send it back; the cancellation completes once it's on its way back.`;
  return {
    allowed: true,
    reason_code: "ALLOWED",
    reason_text: text,
    item_ids: ok.map((i) => i.item_id),
    deadline: null,
    fee_minor: 0,
    reasons: reasonList(CANCEL_REASONS),
    refund_modes: refundModesFor(order, "cancel"),
    options: null,
    method: "in_chat",
    link_url: null,
  };
};

const returnBlock = (order, item, today) => {
  if (item.cancel) return ["ALREADY_CANCELLED", `${item.name} was cancelled, so there's nothing to return.`];
  const ret = activeReturn(item);
  if (ret) return ["ALREADY_RETURNED", `${item.name} already has return ${ret.return_id} open.`];
  if (item.exchange) return ["ALREADY_RETURNED", `${item.name} already has exchange ${item.exchange.exchange_id} open.`];
  if (!item.returnable) return ["NOT_RETURNABLE", item.not_returnable_reason ?? `${item.name} can't be returned.`];
  const deadline = returnDeadline(order, item);
  // A received shipment without delivered_on has no window to enforce, so it fails closed.
  if (!deadline) return ["NOT_DELIVERED", `${item.name} hasn't been delivered yet, so it can't be returned. Ask again once it arrives.`];
  if (today > deadline) {
    return ["WINDOW_EXPIRED", `The ${RETURN_WINDOW_DAYS}-day return window for ${item.name} closed on ${displayDate(deadline)}.`];
  }
  return null;
};

const evaluateReturn = (order, item, today) => {
  const deadline = returnDeadline(order, item);
  const block = returnBlock(order, item, today);
  if (block) return notAllowed(block[0], block[1], { deadline });
  const fee = item.return_fee_minor ?? 0;
  let text = `${item.name} can be returned until ${displayDate(deadline)}.`;
  if (fee > 0) text += ` A ${money(fee, order.currency).display_text} return pickup fee is deducted from the refund.`;
  return {
    allowed: true,
    reason_code: "ALLOWED",
    reason_text: text,
    item_ids: [item.item_id],
    deadline,
    fee_minor: fee,
    reasons: reasonList(RETURN_REASONS),
    refund_modes: refundModesFor(order, "return"),
    options: null,
    method: "in_chat",
    link_url: null,
  };
};

const exchangeOptionView = (order, v) => ({
  variant_id: v.variant_id,
  label: v.label,
  in_stock: v.in_stock === true,
  price_difference: v.price_difference_minor ? money(v.price_difference_minor, order.currency) : null,
});

// Exchange. Items with exchange_variants are exchanged in chat (with a token);
// other exchangeable items on the business's site (method link, no token).
const evaluateExchange = (order, item, today) => {
  const deadline = returnDeadline(order, item);
  const block = returnBlock(order, item, today);
  if (block) return notAllowed(block[0], block[1].replace(/returned/g, "exchanged").replace(/return window/g, "exchange window"), { deadline });
  if (!item.exchangeable) {
    return notAllowed("NOT_EXCHANGEABLE", `${item.name} can't be exchanged. You can return it instead.`, { deadline });
  }
  if (Array.isArray(item.exchange_variants) && item.exchange_variants.length) {
    const options = item.exchange_variants.map((v) => exchangeOptionView(order, v));
    const inStock = options.filter((o) => o.in_stock);
    if (inStock.length === 0) {
      return notAllowed("NOT_EXCHANGEABLE", `Sorry, there's no other size or colour of ${item.name} in stock right now. You can return it instead.`, { deadline, exchange_options: options });
    }
    const priced = inStock.filter((o) => o.price_difference);
    let text = `${item.name} can be exchanged here until ${displayDate(deadline)}. In stock: ${inStock.map((o) => o.label).join(", ")}.`;
    const out = options.filter((o) => !o.in_stock);
    if (out.length) text += ` Out of stock: ${out.map((o) => o.label).join(", ")}.`;
    if (priced.length) text += ` ${priced.map((o) => `${o.label} costs ${o.price_difference.display_text} more`).join("; ")}, paid on our website.`;
    text += " A courier collects the current item and the new one ships the same day.";
    return {
      ...notAllowed("ALLOWED", text, { deadline }),
      allowed: true,
      item_ids: [item.item_id],
      reasons: reasonList(EXCHANGE_REASONS),
      exchange_options: options,
      method: "in_chat",
    };
  }
  return {
    ...notAllowed("ALLOWED", "", { deadline }),
    allowed: true,
    reason_text: `${item.name} can be exchanged on our website until ${displayDate(deadline)}; the new size or colour is picked there.`,
    item_ids: [item.item_id],
    method: "link",
    link_url: `https://shop.example/account/orders/${order.order_number}/exchange?item=${item.item_id}`,
  };
};

// Warranty: the item must be received, carry a warranty, be inside it, and have
// no claim already open. Coverage runs from the delivery date.
export const warrantyEnd = (order, item) => {
  const s = shipmentOf(order, item);
  if (!item.warranty || !s || !RECEIVED.has(s.status) || !s.delivered_on) return null;
  return addDays(addMonths(s.delivered_on, item.warranty.months), -1);
};
export const openClaim = (item) => (item.warranty_claims ?? []).find((c) => OPEN_CLAIM.has(c.status)) ?? null;
const issueList = () => Object.entries(WARRANTY_ISSUES).map(([id, r]) => ({ id, label: r.label, needs_evidence: r.needs_evidence }));

const evaluateWarranty = (order, item, today) => {
  if (item.cancel) return notAllowed("ALREADY_CANCELLED", `${item.name} was cancelled, so there's no warranty to claim on.`);
  if (!item.warranty) return notAllowed("NO_WARRANTY", `${item.name} doesn't come with a warranty. If something is wrong with it, our team can still take a look.`);
  if (item.warranty.covered === false) {
    return notAllowed("NOT_COVERED", item.warranty.not_covered_reason ?? `${item.name} isn't covered by the warranty.`);
  }
  const end = warrantyEnd(order, item);
  if (!end) return notAllowed("NOT_DELIVERED", `${item.name} hasn't been delivered yet, so the warranty hasn't started.`);
  if (today > end) {
    return notAllowed("WARRANTY_EXPIRED", `The ${item.warranty.months}-month warranty on ${item.name} ended on ${displayDate(end)}.`, { covered_until: end });
  }
  const open = openClaim(item);
  if (open) return notAllowed("CLAIM_OPEN", `${item.name} already has warranty claim ${open.claim_id} open.`, { covered_until: end });
  return {
    ...notAllowed("ALLOWED", `${item.name} is under warranty until ${displayDate(end)}. Our team inspects a claim within ${WARRANTY_INSPECTION_WORKING_DAYS} working days and repairs or replaces it if the fault is covered; accidental damage isn't covered.`, { covered_until: end }),
    allowed: true,
    item_ids: [item.item_id],
    issue_types: issueList(),
    needs: [],
  };
};

const changeBlock = (s) => {
  if (s.type === "pickup") return ["STORE_PICKUP", "This is a store pickup, so there's no delivery to change."];
  if (RECEIVED.has(s.status)) return ["ALREADY_DELIVERED", "This has already been delivered, so the delivery can't be changed."];
  if (s.status === "cancelled") return ["ALREADY_CANCELLED", "This was cancelled, so there's no delivery to change."];
  return CHANGEABLE.has(s.status) ? null : ["NOT_CHANGEABLE", "This delivery can't be changed in chat."];
};

const evaluateChangeDelivery = (order, itemIds, today) => {
  const explicit = itemIds !== null;
  const shipments = explicit
    ? [...new Set(itemIds.map((id) => findItem(order, id).shipment_id))].map((sid) => findShipment(order, sid)).filter(Boolean)
    : order.shipments ?? [];
  if (shipments.length === 0) return notAllowed("NOT_CHANGEABLE", "This delivery can't be changed in chat.");
  const blocks = shipments.map((s) => [s, changeBlock(s)]);
  const ok = blocks.filter(([, b]) => !b).map(([s]) => s);
  const firstBlock = blocks.find(([, b]) => b)?.[1];
  if (ok.length === 0 || (explicit && firstBlock)) return notAllowed(firstBlock[0], firstBlock[1]);
  const ids = order.items.filter((i) => !i.cancel && ok.some((s) => s.shipment_id === i.shipment_id)).map((i) => i.item_id);
  if (ids.length === 0) return notAllowed("ALREADY_CANCELLED", "This was cancelled, so there's no delivery to change.");
  return {
    allowed: true,
    reason_code: "ALLOWED",
    reason_text: `The delivery can be moved to any day up to ${displayDate(addDays(today, CHANGE_DELIVERY_MAX_DAYS_AHEAD))}, to another time window, or to another saved address.`,
    item_ids: ids,
    deadline: null,
    fee_minor: 0,
    reasons: [],
    refund_modes: [],
    options: { dates: dateOptions(today), windows: windowOptions(), addresses: addressOptions() },
    method: "in_chat",
    link_url: null,
  };
};

export const evaluate = (order, action, itemIds, today) => {
  switch (action) {
    case "cancel":
      return evaluateCancel(order, itemIds);
    case "change_delivery":
      return evaluateChangeDelivery(order, itemIds, today);
    case "return":
    case "exchange":
    case "warranty": {
      // One item exactly; the handler answers ITEM_REQUIRED before this on a
      // multi-item order without item_id.
      const item = findItem(order, itemIds?.[0] ?? order.items[0]?.item_id);
      if (action === "return") return evaluateReturn(order, item, today);
      return action === "exchange" ? evaluateExchange(order, item, today) : evaluateWarranty(order, item, today);
    }
    default:
      throw new Error(`unknown action ${action}`);
  }
};

// The actions the business allows on one item right now (order_lookup actions[]).
export const itemActions = (order, item, today) =>
  ACTIONS.filter((a) => evaluate(order, a, [item.item_id], today).allowed);

// ===========================================================================
// Write request validation. Each returns { ok: true, ...values } | { ok: false, problem }.
// ===========================================================================
const fail = (code, overrides) => ({ ok: false, problem: problem(code, overrides) });

// Shared by every write: idempotency_key (optional: omitted or empty means the
// backend derives it, see derivedIdempotencyKey) and (optionally)
// confirmation_token. A key that is sent must be well formed.
export const validateWriteEnvelope = (body, { needsToken }) => {
  const raw = body.idempotency_key;
  const key = raw === undefined || raw === null || raw === "" ? null : raw;
  if (key !== null && (typeof key !== "string" || !IDEMPOTENCY_KEY_RE.test(key))) return fail("IDEMPOTENCY_KEY_REQUIRED");
  if (needsToken) {
    const t = body.confirmation_token;
    if (t === undefined || t === null || t === "") return fail("CONFIRMATION_REQUIRED");
    if (typeof t !== "string" || t.length > 2048) return fail("CONFIRMATION_INVALID");
  }
  return { ok: true, idempotency_key: key, confirmation_token: needsToken ? body.confirmation_token : null };
};

// The declarative Membrane connector can only send single-value params, so list
// fields arrive either as a JSON array or as one comma-separated string.
export const toList = (raw) => {
  if (typeof raw !== "string") return raw;
  const parts = raw.split(",").map((p) => p.trim()).filter((p) => p);
  return parts.length ? parts : null;
};

export const validateEvidenceIds = (raw) => {
  raw = toList(raw);
  if (raw === undefined || raw === null) return { ok: true, evidence_ids: [] };
  if (!Array.isArray(raw) || raw.length > MAX_EVIDENCE_IDS || !raw.every((e) => typeof e === "string" && EVIDENCE_ID_RE.test(e))) {
    return fail("EVIDENCE_INVALID");
  }
  return { ok: true, evidence_ids: [...raw] };
};

const reasonId = (raw) => (typeof raw === "string" ? raw.trim().toUpperCase() : null);

export const validateCancelRequest = (body) => {
  let itemIds = null;
  const rawItemIds = body.item_ids === "" ? null : toList(body.item_ids);
  if (rawItemIds !== undefined && rawItemIds !== null) {
    if (!Array.isArray(rawItemIds) || rawItemIds.length === 0 || rawItemIds.length > 50 || !rawItemIds.every((i) => typeof i === "string" && i.trim())) {
      return fail("BODY_INVALID", { field: "item_ids", detail: "Send item_ids as item_id strings from order_lookup (an array or one comma-separated string), or omit it to cancel what the confirmation_token covers." });
    }
    itemIds = [...new Set(rawItemIds.map(normalizeItemId))];
  }
  const reason = reasonId(body.reason_id);
  if (!reason || !(reason in CANCEL_REASONS)) return fail("REASON_INVALID");
  return { ok: true, item_ids: itemIds, reason_id: reason };
};

export const validateReturnRequest = (body) => {
  const reason = reasonId(body.reason_id);
  if (!reason || !(reason in RETURN_REASONS)) return fail("REASON_INVALID");
  let refundModeId = null;
  if (body.refund_mode_id !== undefined && body.refund_mode_id !== null) {
    if (typeof body.refund_mode_id !== "string" || !body.refund_mode_id.trim()) return fail("REFUND_MODE_INVALID");
    refundModeId = body.refund_mode_id.trim().toLowerCase();
  }
  const ev = validateEvidenceIds(body.evidence_ids);
  if (!ev.ok) return ev;
  return { ok: true, reason_id: reason, refund_mode_id: refundModeId, evidence_ids: ev.evidence_ids };
};

export const validateChangeDelivery = (body, today) => {
  const { date, window, address_id: addressId } = body;
  const none = (v) => v === undefined || v === null || v === "";
  if (none(date) && none(window) && none(addressId)) return fail("CHANGE_EMPTY");
  const out = { ok: true, date: null, window: null, address_id: null };
  if (!none(date)) {
    const latest = addDays(today, CHANGE_DELIVERY_MAX_DAYS_AHEAD);
    const range = `between ${today} and ${latest}`;
    if (!isIsoDate(date)) return fail("DATE_INVALID", { detail: `Send date as a real calendar date in YYYY-MM-DD format ${range}.` });
    if (date < today) return fail("DATE_INVALID", { detail: `The date is in the past, so ask for a date ${range}.` });
    if (date > latest) {
      return fail("DATE_INVALID", {
        detail: `Deliveries can be moved at most ${CHANGE_DELIVERY_MAX_DAYS_AHEAD} days ahead, so ask for a date ${range}.`,
      });
    }
    out.date = date;
  }
  if (!none(window)) {
    const win = typeof window === "string" ? window.trim().toLowerCase() : null;
    if (!win || !DELIVERY_WINDOW_IDS.includes(win)) return fail("WINDOW_INVALID");
    out.window = win;
  }
  if (!none(addressId)) {
    const id = typeof addressId === "string" ? addressId.trim().toUpperCase() : null;
    if (!ADDRESS_BOOK.some((a) => a.address_id === id)) return fail("ADDRESS_INVALID");
    out.address_id = id;
  }
  return out;
};

export const validateSupportRequest = (body) => {
  const category = typeof body.category === "string" ? body.category.trim().toLowerCase() : null;
  if (!category || !SUPPORT_CATEGORY_IDS.includes(category)) return fail("CATEGORY_INVALID");
  const s = body.summary;
  // Count code points, as the OpenAPI maxLength does. PostgreSQL text cannot
  // hold U+0000, so a NUL is refused here rather than failing the write.
  if (typeof s !== "string" || !s.trim() || [...s].length > SUMMARY_MAX_LENGTH || s.includes("\u0000")) return fail("SUMMARY_INVALID");
  const ev = validateEvidenceIds(body.evidence_ids);
  if (!ev.ok) return ev;
  return { ok: true, category, summary: s.trim(), evidence_ids: ev.evidence_ids };
};

export const validateExchangeRequest = (body) => {
  const variant = typeof body.variant_id === "string" ? body.variant_id.trim().toUpperCase() : null;
  if (!variant) return fail("VARIANT_INVALID");
  const reason = reasonId(body.reason_id);
  if (!reason || !(reason in EXCHANGE_REASONS)) return fail("REASON_INVALID", { detail: "Send reason_id as one of the reasons[].id values from eligibility_check with action=exchange." });
  const ev = validateEvidenceIds(body.evidence_ids);
  if (!ev.ok) return ev;
  return { ok: true, variant_id: variant, reason_id: reason, evidence_ids: ev.evidence_ids };
};

export const validateWarrantyClaim = (body) => {
  const issue = typeof body.issue_type === "string" ? body.issue_type.trim().toUpperCase() : null;
  if (!issue || !(issue in WARRANTY_ISSUES)) return fail("ISSUE_INVALID");
  const d = body.description;
  if (typeof d !== "string" || !d.trim() || [...d].length > DESCRIPTION_MAX_LENGTH || d.includes("\u0000")) return fail("DESCRIPTION_INVALID");
  const ev = validateEvidenceIds(body.evidence_ids);
  if (!ev.ok) return ev;
  if (WARRANTY_ISSUES[issue].needs_evidence && ev.evidence_ids.length === 0) return fail("EVIDENCE_REQUIRED");
  return { ok: true, issue_type: issue, description: d.trim(), evidence_ids: ev.evidence_ids };
};

// ===========================================================================
// Write application. Each takes a cloned order and returns the changed order
// plus the write result. `ctx` = { today, nowIso, newId(prefix) }.
// ===========================================================================
// The one write result shape: {outcome, reference_id, display_text, next_step,
// completion_signal, as_of}. Only completed or accepted with a reference_id may
// be described to the customer as done.
export const OUTCOMES = Object.freeze(["completed", "accepted", "pending", "link", "failed", "unknown"]);
export const COMPLETION_SIGNALS = Object.freeze(["none", "poll", "agent_event"]);
export const writeResult = ({ outcome, reference_id, display_text, next_step, completion_signal }, asOf, extra = {}) => ({
  outcome,
  reference_id,
  display_text,
  next_step,
  completion_signal,
  as_of: asOf,
  ...extra,
});

const refundRecord = (order, { amountMinor, breakdown, destination, eta, etaType = "estimate", state = "pending" }) => ({
  state,
  amount_minor: amountMinor,
  destination_label: destination,
  eta,
  eta_type: etaType,
  breakdown,
  no_refund_reason: null,
});
const noRefund = (reason) => ({
  state: "none",
  amount_minor: 0,
  destination_label: null,
  eta: null,
  eta_type: null,
  breakdown: [],
  no_refund_reason: reason,
});

export const applyCancel = (order, elig, request, ctx) => {
  const cancelId = ctx.newId("CN");
  const items = elig.item_ids.map((id) => findItem(order, id));
  const done = [];
  const pending = [];
  for (const item of items) {
    const s = shipmentOf(order, item);
    const immediate = s.status === "processing";
    let refund;
    if (order.payment.method === "cod") {
      refund = noRefund("This was a cash-on-delivery order that hadn't been delivered, so nothing was charged and there's nothing to refund.");
    } else if (immediate) {
      refund = refundRecord(order, {
        amountMinor: lineMinor(item),
        breakdown: [{ label: item.name, amount_minor: lineMinor(item) }],
        destination: order.payment.label,
        eta: addDays(ctx.today, REFUND_ETA_DAYS),
      });
    } else {
      refund = noRefund("The refund starts once the courier confirms the item is on its way back to us.");
    }
    item.cancel = { cancel_id: cancelId, status: immediate ? "completed" : "requested", reason_id: request.reason_id, created_on: ctx.today, refund };
    (immediate ? done : pending).push(item);
  }
  // A shipment whose items are all cancelled is cancelled too (only before dispatch).
  for (const s of order.shipments) {
    const its = order.items.filter((i) => i.shipment_id === s.shipment_id);
    if (s.status === "processing" && its.length && its.every((i) => i.cancel?.status === "completed")) {
      s.status = "cancelled";
      s.events = [...(s.events ?? []), { time: ctx.nowIso, text: "Cancelled at the customer's request" }];
    }
  }
  const refundMinor = done.reduce((sum, i) => sum + (i.cancel.refund.amount_minor ?? 0), 0);
  const parts = [];
  if (done.length) parts.push(`Cancelled: ${titles(done)}.`);
  if (pending.length) parts.push(`We've asked the courier to send back ${titles(pending)}; it's cancelled once it's on its way back.`);
  if (order.payment.method === "cod") parts.push("Nothing was charged, so there's no refund.");
  else if (refundMinor > 0) {
    parts.push(`A refund of ${money(refundMinor, order.currency).display_text} goes to ${order.payment.label} by ${displayDate(addDays(ctx.today, REFUND_ETA_DAYS))}.`);
  }
  const result = writeResult(
    {
      outcome: pending.length ? "pending" : "completed",
      reference_id: cancelId,
      display_text: parts.join(" "),
      next_step: pending.length
        ? "Tell the customer the cancellation is requested, not done. Call order_lookup later to see whether it went through."
        : "Nothing else to do. Call refund_status if the customer asks about the refund.",
      completion_signal: pending.length ? "poll" : "none",
    },
    ctx.nowIso,
    { item_ids: elig.item_ids },
  );
  return { order, result };
};

export const applyReturn = (order, item, elig, request, ctx) => {
  const returnId = ctx.newId("RT");
  const modeId = request.refund_mode_id ?? elig.refund_modes[0]?.id ?? null;
  const destination = elig.refund_modes.find((m) => m.id === modeId)?.label ?? null;
  const fee = elig.fee_minor;
  const breakdown = [{ label: item.name, amount_minor: lineMinor(item) }];
  if (fee > 0) breakdown.push({ label: "Return pickup fee", amount_minor: -fee });
  const pickup = { date: addDays(ctx.today, 1), window: "morning" };
  const refundEta = addDays(pickup.date, RETURN_REFUND_AFTER_PICKUP_DAYS);
  item.return = {
    return_id: returnId,
    status: "requested",
    reason_id: request.reason_id,
    refund_mode_id: modeId,
    evidence_ids: request.evidence_ids,
    created_on: ctx.today,
    pickup,
    refund: refundRecord(order, { amountMinor: lineMinor(item) - fee, breakdown, destination, eta: refundEta }),
  };
  const amount = money(lineMinor(item) - fee, order.currency).display_text;
  const needsEvidence = RETURN_REASONS[request.reason_id].needs_evidence && request.evidence_ids.length === 0;
  const result = writeResult(
    {
      outcome: "accepted",
      reference_id: returnId,
      display_text: `Return ${returnId} is confirmed for ${item.name}. A courier collects it on ${displayDate(pickup.date)}, ${DELIVERY_WINDOWS[pickup.window]}, from ${order.address.summary}. Your refund of ${amount} goes to ${destination} after we receive it.`,
      next_step: needsEvidence
        ? "Ask the customer to keep the item and its packaging; our team may ask for a photo of the problem. Call refund_status to follow the refund."
        : "Ask the customer to pack the item in its original packaging. Call refund_status to follow the refund.",
      completion_signal: "poll",
    },
    ctx.nowIso,
    { return_id: returnId, pickup: pickupView(pickup) },
  );
  return { order, result };
};

export const pickupView = (pickup) =>
  pickup ? { date: pickup.date, window: pickup.window, window_label: DELIVERY_WINDOWS[pickup.window] ?? null } : null;

export const applyChangeDelivery = (order, elig, request, ctx) => {
  const changeId = ctx.newId("DC");
  const sids = new Set(elig.item_ids.map((id) => findItem(order, id).shipment_id));
  for (const s of order.shipments.filter((x) => sids.has(x.shipment_id))) {
    const before = JSON.stringify([s.edd, s.window]);
    if (request.date) {
      s.edd = request.date;
      s.edd_type = "confirmed";
      s.is_delayed = false;
      s.delay_reason = null;
    }
    if (request.window) s.window = request.window;
    if (JSON.stringify([s.edd, s.window]) !== before) {
      if (s.status === "in_transit" || s.status === "out_for_delivery") s.status = "rescheduled";
      s.events = [
        ...(s.events ?? []),
        { time: ctx.nowIso, text: `Delivery moved to ${displayDate(s.edd)}${s.window ? `, ${DELIVERY_WINDOWS[s.window]}` : ""} at the customer's request` },
      ];
    }
  }
  if (request.address_id) order.address = { ...ADDRESS_BOOK.find((a) => a.address_id === request.address_id) };
  const delivery = deliveryView(order);
  const result = writeResult(
    {
      outcome: "completed",
      reference_id: changeId,
      display_text: `Done: ${delivery.display_text}.`,
      next_step: "Nothing else to do.",
      completion_signal: "none",
    },
    ctx.nowIso,
    { delivery },
  );
  return { order, result };
};

// Exchange in chat. -> { order, result } or { problem } (variant missing or out of
// stock). A variant with a price difference is finished on the business's site:
// outcome link, nothing changes here, never described as done.
export const applyExchange = (order, item, elig, request, ctx) => {
  const variant = (item.exchange_variants ?? []).find((v) => v.variant_id === request.variant_id);
  if (!variant) return { problem: problem("VARIANT_INVALID") };
  if (!variant.in_stock) return { problem: problem("VARIANT_UNAVAILABLE") };
  if (variant.price_difference_minor) {
    const diff = money(variant.price_difference_minor, order.currency).display_text;
    const linkUrl = `https://shop.example/account/orders/${order.order_number}/exchange?item=${item.item_id}&variant=${variant.variant_id}`;
    const result = writeResult(
      {
        outcome: "link",
        reference_id: null,
        display_text: `${variant.label} costs ${diff} more, so this exchange is finished on our website, where the difference is paid: ${linkUrl}`,
        next_step: "Send the link and say the exchange is completed there once the difference is paid. Do not say it is exchanged.",
        completion_signal: "agent_event",
      },
      ctx.nowIso,
      { link_url: linkUrl },
    );
    return { order, result };
  }
  const exchangeId = ctx.newId("EX");
  const pickup = { date: addDays(ctx.today, 1), window: "morning" };
  const arrives = addDays(pickup.date, EXCHANGE_NEW_ITEM_DAYS);
  item.exchange = {
    exchange_id: exchangeId,
    status: "requested",
    variant_id: variant.variant_id,
    variant_label: variant.label,
    reason_id: request.reason_id,
    evidence_ids: request.evidence_ids,
    created_on: ctx.today,
    pickup,
    new_item_edd: arrives,
  };
  const result = writeResult(
    {
      outcome: "accepted",
      reference_id: exchangeId,
      display_text: `Exchange ${exchangeId} is confirmed: ${item.name} for ${variant.label}. A courier collects the current one on ${displayDate(pickup.date)}, ${DELIVERY_WINDOWS[pickup.window]}, from ${order.address.summary}, and ${variant.label} arrives by ${displayDate(arrives)}.`,
      next_step: "Ask the customer to pack the item in its original packaging. Nothing else to do.",
      completion_signal: "none",
    },
    ctx.nowIso,
    { exchange_id: exchangeId, pickup: pickupView(pickup), new_item_edd: arrives },
  );
  return { order, result };
};

export const applyWarrantyClaim = (order, item, request, ctx) => {
  const claimId = ctx.newId("WC");
  const claim = {
    claim_id: claimId,
    status: "submitted",
    issue_type: request.issue_type,
    description: request.description,
    evidence_ids: request.evidence_ids,
    created_on: ctx.today,
    updated_at: ctx.nowIso,
    reason_text: null,
    resolution: null,
    scheduled_on: null,
  };
  item.warranty_claims = [...(item.warranty_claims ?? []), claim];
  const result = writeResult(
    {
      outcome: "accepted",
      reference_id: claimId,
      display_text: `Warranty claim ${claimId} is filed for ${item.name} (${WARRANTY_ISSUES[request.issue_type].label}). Our team inspects it within ${WARRANTY_INSPECTION_WORKING_DAYS} working days and gets back to you here.`,
      next_step: "Share the reference. Call warranty_claim_status when the customer asks how it's going.",
      completion_signal: "poll",
    },
    ctx.nowIso,
    { claim_id: claimId },
  );
  return { order, result };
};

// -> null when the return can be cancelled, else a problem body.
export const cancelReturnConflict = (item) => {
  const ret = item.return;
  if (ret.status === "requested") return null;
  const text =
    ret.status === "cancelled"
      ? `Return ${ret.return_id} is already cancelled.`
      : `The courier has already collected return ${ret.return_id}, so it can't be cancelled.`;
  return problem("ACTION_NOT_ALLOWED", {
    display_text: text,
    not_allowed_reason: ret.status === "cancelled" ? "ALREADY_CANCELLED" : "ALREADY_PICKED_UP",
  });
};

export const applyCancelReturn = (order, item, ctx) => {
  item.return.status = "cancelled";
  item.return.refund = noRefund("The return was cancelled, so there's no refund.");
  const result = writeResult(
    {
      outcome: "completed",
      reference_id: item.return.return_id,
      display_text: `Return ${item.return.return_id} is cancelled, so the courier won't come. Keep ${item.name}.`,
      next_step: "Nothing else to do.",
      completion_signal: "none",
    },
    ctx.nowIso,
  );
  return { order, result };
};

// Demo-only: mark every open shipment of an order delivered (home) or
// collected (pickup) today.
export const applyDelivered = (order, today, nowIso) => {
  for (const s of order.shipments) {
    if (s.status === "cancelled" || RECEIVED.has(s.status)) continue;
    s.status = s.type === "pickup" ? "collected" : "delivered";
    s.delivered_on = today;
    s.edd = null;
    s.edd_type = null;
    s.is_delayed = false;
    s.delay_reason = null;
    s.events = [...(s.events ?? []), { time: nowIso, text: s.type === "pickup" ? "Collected from store" : "Delivered" }];
  }
  return order;
};
export const isFullyReceivedOrCancelled = (order) =>
  order.shipments.every((s) => s.status === "cancelled" || RECEIVED.has(s.status));
export const isFullyCancelled = (order) => order.shipments.length > 0 && order.shipments.every((s) => s.status === "cancelled");

// ===========================================================================
// Rendering (stored order -> API shapes)
// ===========================================================================
const subtotalMinor = (order) => (order.items ?? []).reduce((s, i) => s + lineMinor(i), 0);
export const totalMoney = (order) => money(subtotalMinor(order) + (order.shipping_minor ?? 0), order.currency);

const OPEN = new Set(["processing", "in_transit", "out_for_delivery", "rescheduled"]);

// The order-level delivery summary: the next open home delivery, else a
// pickup waiting at the store, else the latest delivery, else cancelled.
export const deliveryView = (order) => {
  const ss = order.shipments ?? [];
  const address_summary = order.address?.summary ?? null;
  const open = ss.filter((s) => s.type === "home" && OPEN.has(s.status)).sort((a, b) => (a.edd ?? "").localeCompare(b.edd ?? ""));
  if (open.length) {
    const s = open[0];
    const label = DELIVERY_WINDOWS[s.window] ?? null;
    const when = s.edd ? `${displayDate(s.edd)}${label ? `, ${label}` : ""}` : "date to be confirmed";
    const prefix = s.edd_type === "confirmed" ? "Arriving" : "Expected";
    return { edd: s.edd, edd_type: s.edd_type, window: s.window, window_label: label, delivered_on: null, address_summary, display_text: `${prefix} ${when} at ${address_summary}` };
  }
  const pickup = ss.find((s) => s.type === "pickup" && s.status === "ready_for_pickup");
  if (pickup) {
    return { edd: null, edd_type: null, window: null, window_label: null, delivered_on: null, address_summary: pickup.pickup.store, display_text: `Ready for pickup at ${pickup.pickup.store}` };
  }
  const received = ss.filter((s) => RECEIVED.has(s.status)).sort((a, b) => (b.delivered_on ?? "").localeCompare(a.delivered_on ?? ""));
  if (received.length) {
    const s = received[0];
    const verb = s.type === "pickup" ? "Collected" : "Delivered";
    return { edd: null, edd_type: null, window: null, window_label: null, delivered_on: s.delivered_on, address_summary: s.type === "pickup" ? s.pickup.store : address_summary, display_text: `${verb} ${displayDate(s.delivered_on)}` };
  }
  return { edd: null, edd_type: null, window: null, window_label: null, delivered_on: null, address_summary, display_text: "Cancelled" };
};

const itemView = (order, item, today, full) => {
  const v = {
    item_id: item.item_id,
    title: item.name,
    qty: item.qty,
    status_label: itemStatusLabel(order, item),
    actions: itemActions(order, item, today),
  };
  if (full) v.line_total = money(lineMinor(item), order.currency);
  return v;
};

export const orderSummaryView = (order, today) => ({
  order_number: order.order_number,
  placed_at: order.placed_at,
  status_label: orderStatusLabel(order),
  total: totalMoney(order),
  items: order.items.map((i) => itemView(order, i, today, false)),
});

export const orderDetailView = (order, today, asOf) => ({
  as_of: asOf,
  order_number: order.order_number,
  placed_at: order.placed_at,
  status_label: orderStatusLabel(order),
  total: totalMoney(order),
  shipping: money(order.shipping_minor ?? 0, order.currency),
  payment_method: { id: order.payment.method, label: order.payment.label },
  delivery: deliveryView(order),
  items: order.items.map((i) => itemView(order, i, today, true)),
});

export const sortOrders = (orders) =>
  [...orders].sort((a, b) => b.placed_at.localeCompare(a.placed_at) || b.order_number.localeCompare(a.order_number));

export const orderListView = (orders, page, today, asOf) => {
  const sorted = sortOrders(orders);
  const start = (page - 1) * PAGE_SIZE;
  const shown = sorted.slice(start, start + PAGE_SIZE);
  const hasMore = sorted.length > start + PAGE_SIZE;
  return {
    as_of: asOf,
    page,
    page_size: PAGE_SIZE,
    has_more: hasMore,
    next_page: hasMore ? page + 1 : null,
    orders: shown.map((o) => orderSummaryView(o, today)),
  };
};

const lastEvent = (s) => {
  const e = (s.events ?? []).at(-1);
  return e ? { time: e.time, text: e.text } : null;
};

export const shipmentView = (order, s) => ({
  shipment_id: s.shipment_id,
  item_ids: order.items.filter((i) => i.shipment_id === s.shipment_id).map((i) => i.item_id),
  status_label: shipmentLabel(s),
  edd: s.edd ?? null,
  edd_type: s.edd ? s.edd_type : null,
  window: s.window ?? null,
  window_label: DELIVERY_WINDOWS[s.window] ?? null,
  delivered_on: s.delivered_on ?? null,
  is_delayed: s.is_delayed === true,
  delay_reason: s.is_delayed ? s.delay_reason ?? null : null,
  last_event: lastEvent(s),
  carrier: s.carrier ?? null,
  tracking_url: s.tracking_url ?? null,
  pickup: s.type === "pickup" && s.pickup ? { store: s.pickup.store, ready_at: s.pickup.ready_at ?? null } : null,
});

export const trackingView = (order, item, asOf) => {
  const ships = item ? [shipmentOf(order, item)].filter(Boolean) : order.shipments;
  return { as_of: asOf, order_number: order.order_number, shipments: ships.map((s) => shipmentView(order, s)) };
};

export const eligibilityView = (order, action, elig, token, asOf) => ({
  as_of: asOf,
  order_number: order.order_number,
  action,
  item_ids: elig.item_ids,
  allowed: elig.allowed,
  reason_code: elig.reason_code,
  reason_text: elig.reason_text,
  deadline: elig.deadline,
  fee: elig.fee_minor > 0 ? { ...money(elig.fee_minor, order.currency) } : null,
  reasons: elig.reasons,
  refund_modes: elig.refund_modes,
  options: elig.options,
  method: elig.method,
  link_url: elig.link_url,
  exchange_options: elig.exchange_options ?? null,
  issue_types: elig.issue_types ?? null,
  covered_until: elig.covered_until ?? null,
  needs: elig.needs ?? [],
  confirmation_token: token?.token ?? null,
  token_expires_at: token?.expiresAt ?? null,
});

const refundView = (order, r) => ({
  state: r.state,
  amount: r.state === "none" ? null : money(r.amount_minor, order.currency),
  destination_label: r.destination_label,
  eta: r.eta,
  eta_type: r.eta_type,
  breakdown: (r.breakdown ?? []).map((b) => ({ label: b.label, amount: money(b.amount_minor, order.currency) })),
  no_refund_reason: r.no_refund_reason ?? null,
});

const NOTHING_REQUESTED = "No return or cancellation has been requested for this item, so there's no refund.";

// One item's refund picture: its return if any, else its cancellation, else none.
export const itemRefundView = (order, item) => {
  if (item.return) {
    return {
      order_number: order.order_number,
      item_id: item.item_id,
      title: item.name,
      return_id: item.return.return_id,
      return_state: returnState(item.return),
      pickup: item.return.status === "requested" ? pickupView(item.return.pickup) : null,
      refund: refundView(order, item.return.refund),
    };
  }
  const r = item.cancel ? item.cancel.refund : noRefund(NOTHING_REQUESTED);
  return { order_number: order.order_number, item_id: item.item_id, title: item.name, return_id: null, return_state: null, pickup: null, refund: refundView(order, r) };
};

// refund_status. `entries` are { order, item } pairs that have a return or a
// cancellation (or the one item asked about). The top-level return_state and
// refund describe the single entry when there is exactly one; with several,
// they are null and refunds[] lists each (ask the customer which item).
export const refundStatusView = (entries, asOf) => {
  const refunds = entries.slice(0, PAGE_SIZE).map(({ order, item }) => itemRefundView(order, item));
  const one = refunds.length === 1 ? refunds[0] : null;
  return {
    as_of: asOf,
    order_number: one?.order_number ?? entries[0]?.order.order_number ?? null,
    item_id: one?.item_id ?? null,
    return_id: one?.return_id ?? null,
    return_state: one?.return_state ?? null,
    refund: one?.refund ?? null,
    refunds,
  };
};

// ===========================================================================
// Invoice (get_invoice) and warranty claims (warranty_claim_status)
// ===========================================================================
export const invoiceNumber = (order) => `INV-${order.order_number.slice(3)}`;

export const invoiceView = (order, asOf) => {
  const base = { as_of: asOf, order_number: order.order_number };
  const ss = order.shipments ?? [];
  const shipped = ss.some((s) => s.status !== "processing" && s.status !== "cancelled");
  if (!shipped) {
    const cancelled = ss.length > 0 && ss.every((s) => s.status === "cancelled");
    const reason = cancelled
      ? "This order was cancelled before it shipped, so no invoice was issued. The refund confirmation is the record of the payment."
      : "The invoice is issued when the order ships. Ask again once it's on its way.";
    return { ...base, available: false, reason_text: reason, invoice_number: null, issued_on: null, total: null, document_url: null, display_text: reason };
  }
  const number = invoiceNumber(order);
  const issued = order.placed_at.slice(0, 10);
  const total = totalMoney(order);
  return {
    ...base,
    available: true,
    reason_text: null,
    invoice_number: number,
    issued_on: issued,
    total,
    document_url: `https://docs.shop.example/invoices/${number}.pdf`,
    display_text: `Invoice ${number}, issued ${displayDate(issued)}, total ${total.display_text}.`,
  };
};

export const claimView = (order, item, c) => ({
  claim_id: c.claim_id,
  order_number: order.order_number,
  item_id: item.item_id,
  item_name: item.name,
  issue_label: WARRANTY_ISSUES[c.issue_type]?.label ?? null,
  status: c.status,
  reason_text: c.reason_text ?? null,
  resolution: c.resolution ?? null,
  scheduled_on: c.scheduled_on ?? null,
  created_on: c.created_on,
  updated_at: c.updated_at,
});

// `entries` are { order, item, claim } triples, newest first.
export const warrantyStatusView = (entries, asOf) => ({
  as_of: asOf,
  claims: entries.slice(0, PAGE_SIZE).map(({ order, item, claim }) => claimView(order, item, claim)),
});
