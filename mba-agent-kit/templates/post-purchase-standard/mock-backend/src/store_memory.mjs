// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// In-memory store with the same contract and semantics as store_aurora.mjs:
// a fresh random rev on every write, writes conditional on the rev read,
// an idempotency record written atomically with its order (or support
// request), per-row retention (expires_at refreshed on every write of that
// row), and expired rows invisible to every read and condition until a purge
// removes them. Used by the tests; also handy for local experiments.
import { randomUUID } from "node:crypto";
import { checkKey } from "./store_keys.mjs";

const clone = (v) => JSON.parse(JSON.stringify(v));
const DAY_MS = 86400 * 1000;

// ttlDays: days after its last write before a row expires (SEED_TTL_DAYS).
// now: clock in epoch milliseconds, injectable so tests can move time.
export const createMemoryStore = ({ ttlDays = 30, now = Date.now } = {}) => {
  const tables = { orders: new Map(), idempotency: new Map(), support: new Map() }; // scope -> Map(key -> rec)
  const partition = (table, scope) => {
    const t = tables[table];
    if (!t.has(scope)) t.set(scope, new Map());
    return t.get(scope);
  };
  // Mirrors `expires_at > now()` on every Aurora read and condition.
  const live = (rec) => (rec && rec.expiresAt > now() ? rec : null);
  const expiry = () => now() + ttlDays * DAY_MS;
  const view = ({ order, rev }) => clone({ order, rev });
  const checkIdem = (idem) => {
    checkKey("idempotency_key", idem.key);
  };

  return {
    async list(scope) {
      checkKey("scope_hash", scope);
      return [...partition("orders", scope).values()].filter((rec) => live(rec)).map(view);
    },
    async get(scope, orderNumber) {
      checkKey("scope_hash", scope);
      checkKey("order_number", orderNumber);
      const rec = live(partition("orders", scope).get(orderNumber));
      return rec ? view(rec) : null;
    },
    async put(scope, order, { ifAbsent = false, expectedRev, idempotency } = {}) {
      checkKey("scope_hash", scope);
      checkKey("order_number", order.order_number);
      if (idempotency) checkIdem(idempotency);
      const p = partition("orders", scope);
      // An expired order that no purge has removed yet counts as absent, as in
      // the Aurora store's INSERT ... ON CONFLICT ... WHERE expires_at <= now().
      const current = live(p.get(order.order_number));
      if (ifAbsent && current) return false;
      if (expectedRev !== undefined && (!current || current.rev !== expectedRev)) return false;
      const idem = partition("idempotency", scope);
      if (idempotency && live(idem.get(idempotency.key))) return false;
      p.set(order.order_number, { order: clone(order), rev: randomUUID(), expiresAt: expiry() });
      if (idempotency) idem.set(idempotency.key, { record: clone(idempotency), expiresAt: expiry() });
      return true;
    },
    async getIdempotency(scope, key) {
      checkKey("scope_hash", scope);
      checkKey("idempotency_key", key);
      const rec = live(partition("idempotency", scope).get(key));
      if (!rec) return null;
      const { operation, fingerprint, status, body } = clone(rec.record);
      return { operation, fingerprint, status, body };
    },
    async createSupportRequest(scope, ticket, idempotency) {
      checkKey("scope_hash", scope);
      checkKey("reference_id", ticket.reference_id);
      checkIdem(idempotency);
      const idem = partition("idempotency", scope);
      if (live(idem.get(idempotency.key))) return false;
      partition("support", scope).set(ticket.reference_id, { ticket: clone(ticket), expiresAt: expiry() });
      idem.set(idempotency.key, { record: clone(idempotency), expiresAt: expiry() });
      return true;
    },
    async deleteAll(scope) {
      checkKey("scope_hash", scope);
      for (const t of Object.values(tables)) t.delete(scope);
    },
    // Delete every expired row, as the daily purge does. -> number deleted
    async purgeExpired() {
      let deleted = 0;
      for (const t of Object.values(tables)) {
        for (const p of t.values()) {
          for (const [k, rec] of p) {
            if (!live(rec)) {
              p.delete(k);
              deleted++;
            }
          }
        }
      }
      return deleted;
    },
    // Test helpers: every partition key currently held (never raw phones), and
    // a caller's support requests.
    _scopes() {
      return [...new Set(Object.values(tables).flatMap((t) => [...t.keys()]))];
    },
    _supportRequests(scope) {
      return [...partition("support", scope).values()].filter((r) => live(r)).map((r) => clone(r.ticket));
    },
  };
};
