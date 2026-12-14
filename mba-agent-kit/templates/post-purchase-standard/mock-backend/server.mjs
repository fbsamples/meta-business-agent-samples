// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// Mock order API implementing the post-purchase tool contract (openapi.yaml), for development only.
// Serves synthetic demo orders: every caller phone gets the same 8 order stories on first contact.
// Never load real orders or customer data into it.
//
//   MOCK_API_KEY=<value of ORDERS_API_KEY> node server.mjs [--port 8080] [--demo-phone +15555550100] [--allow-non-loopback]
//   cloudflared tunnel --url http://localhost:8080
//
// Every request must send MOCK_API_KEY in the X-API-Key header. Routes live under /api/v1:
//   GET  /orders, /orders/{order_number}/tracking, /orders/{order_number}/eligibility, /refunds
//   POST /orders/{order_number}/cancel, /orders/{order_number}/items/{item_id}/return, /support-requests
//   POST /orders/reset (re-seed the caller's orders)
// --demo-phone fills a missing phone, for agent test runs whose synthetic consumer has none. Never use it
// behind an agent that real customers can reach.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createHandlers } from "./src/handlers.mjs";
import { createMemoryStore } from "./src/store_memory.mjs";
import { todayIn } from "./src/rules.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const apiKey = process.env.MOCK_API_KEY;
if (!apiKey || apiKey.length < 16) {
  console.error("Set MOCK_API_KEY (at least 16 characters) to the value of ORDERS_API_KEY.");
  process.exit(2);
}
const port = Number(opt("--port", "8080"));
const host = flag("--allow-non-loopback") ? "0.0.0.0" : "127.0.0.1";
const demoPhone = opt("--demo-phone", "");
const timeZone = process.env.BUSINESS_TIMEZONE || "UTC";
const BASE = "/api/v1";

const routes = createHandlers({
  store: createMemoryStore(),
  salt: process.env.MOCK_SCOPE_SALT || randomBytes(24).toString("hex"),
  today: () => process.env.DEMO_TODAY || todayIn(timeZone, Date.now()),
  currency: process.env.CURRENCY || "USD",
});

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const server = createServer(async (req, res) => {
  try {
    if (req.headers["x-api-key"] !== apiKey) return send(res, 401, { title: "Missing or wrong X-API-Key" });
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === `${BASE}/health` || url.pathname === "/health") return send(res, 200, { ok: true });
    if (!url.pathname.startsWith(BASE)) return send(res, 404, { title: "Not found" });
    const query = Object.fromEntries(url.searchParams);
    if (!query.phone && demoPhone) query.phone = demoPhone;
    const method = req.method.toUpperCase();
    const event = {
      httpMethod: method,
      path: url.pathname.slice(BASE.length) || "/",
      queryStringParameters: Object.keys(query).length ? query : null,
      body: method === "GET" ? null : await readBody(req),
    };
    const out = await (method === "GET" ? routes.read : routes.write)(event);
    send(res, out.statusCode, out.body, out.headers);
  } catch (e) {
    send(res, 500, { title: "Mock server error" });
  }
});

server.listen(port, host, () => console.log(`mock order API on http://${host}:${port}${BASE}`));
