// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// Confirmation tokens and idempotency fingerprints (contract v0.1).
//
// eligibility_check mints a short-lived confirmation_token bound to what it
// showed the customer: the caller (scope_hash), the action, the order, the
// item set, the fee and the refund-option set, plus an expiry. Every write
// requires the token and re-derives that binding from the current order, so a
// write cannot happen without a check, and a changed fee, item or refund
// option invalidates it.
//
// Format: "ct1.<base64url(payload JSON)>.<base64url(HMAC-SHA256(key, scope + "." + payload))>".
// The payload is readable (it holds no secret and no phone); the MAC covers it
// and the caller's scope_hash, so a token minted for one caller is invalid for
// any other, and any edit to the payload (for example a later expiry) is too.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TOKEN_TTL_MS = 15 * 60 * 1000;
const PREFIX = "ct1";

// Derived from SCOPE_SALT so the stratum needs no second secret. Separate
// labels keep the token key independent of the scope hash.
export const tokenKey = (salt) => createHmac("sha256", salt).update("post-purchase-mock confirmation token v1").digest();

const mac = (key, scope, body) => createHmac("sha256", key).update(`${scope}.${body}`).digest();

// What a token is bound to. Sorted so the order of items or modes never matters.
export const binding = ({ action, orderNumber, itemIds, feeMinor, currency, refundModeIds }) => ({
  a: action,
  o: orderNumber,
  i: [...itemIds].sort(),
  f: feeMinor,
  c: currency,
  r: [...refundModeIds].sort(),
});

// -> { token, expiresAt (ISO) }
export const mintToken = (key, scope, bind, nowMs, ttlMs = TOKEN_TTL_MS) => {
  const payload = { v: 1, ...bind, x: Math.floor((nowMs + ttlMs) / 1000), n: randomBytes(6).toString("base64url") };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return {
    token: `${PREFIX}.${body}.${mac(key, scope, body).toString("base64url")}`,
    expiresAt: new Date(payload.x * 1000).toISOString(),
  };
};

// -> { ok: true, payload } | { ok: false, code: CONFIRMATION_INVALID | CONFIRMATION_EXPIRED }
// The MAC is checked before the expiry, so a forged or foreign token is
// INVALID whatever expiry it claims.
export const verifyToken = (key, scope, token, nowMs) => {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, code: "CONFIRMATION_INVALID" };
  const [, body, sig] = parts;
  const expected = mac(key, scope, body);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, code: "CONFIRMATION_INVALID" };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, code: "CONFIRMATION_INVALID" };
  }
  if (payload?.v !== 1 || !Number.isInteger(payload.x) || !Array.isArray(payload.i) || !Array.isArray(payload.r)) {
    return { ok: false, code: "CONFIRMATION_INVALID" };
  }
  if (nowMs >= payload.x * 1000) return { ok: false, code: "CONFIRMATION_EXPIRED" };
  return { ok: true, payload };
};

// -> null when the token's binding equals `bind`, else the name of the first
// field that differs (for the problem detail).
const FIELD_NAMES = { a: "action", o: "order", i: "items", f: "fee", c: "currency", r: "refund options" };
export const bindingMismatch = (payload, bind) => {
  for (const k of Object.keys(FIELD_NAMES)) {
    if (JSON.stringify(payload[k]) !== JSON.stringify(bind[k])) return FIELD_NAMES[k];
  }
  return null;
};

// Idempotency: a repeat with the same key must be the same request. The
// fingerprint covers the operation, the path parameters and the body without
// idempotency_key and confirmation_token, so a retry with a re-minted token
// still replays the first result.
const canonical = (v) => {
  if (Array.isArray(v)) return v.map(canonical);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, canonical(v[k])]),
  );
};
export const fingerprint = (operation, params, body) => {
  const { idempotency_key: _k, confirmation_token: _t, ...rest } = body ?? {};
  return createHash("sha256").update(JSON.stringify(canonical({ operation, params, body: rest }))).digest("hex");
};

// The idempotency key for a write that sent none: the operation plus a hash of
// the request fingerprint and, for confirmed writes, the single-use
// confirmation_token. A retry of the same request (same token) replays the
// first result; a new action carries a new token and so gets a new key; a
// support request repeated with the same details returns the same case.
// Nothing here comes from the model, so a declarative connector needs no
// binding for it.
export const derivedIdempotencyKey = (operation, fp, confirmationToken) =>
  `${operation}:${createHash("sha256").update(`${fp}:${confirmationToken ?? ""}`).digest("hex").slice(0, 40)}`;
