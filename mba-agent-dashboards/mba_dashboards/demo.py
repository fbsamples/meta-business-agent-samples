# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Synthetic data served through a fake transport, so the whole pipeline runs with no
token. The brands are fictional and every ID and phone number is fake (15550100xxxx,
from the reserved 555-01xx range)."""

from __future__ import annotations

import json
import random
import urllib.parse
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

OK = '{"data":{"success":true,"results":[{"orderNo":"EX0000000001","status":"Shipped"}]}}'
# (weight, customer text, steps per turn, reply text). "{contact}" becomes the profile's example care contact.
# The scenario at BLOCKED[set] turns into the one at FIXED[set] more often over the fortnight (fixes landing).
BLOCKED = {"retail": 3, "food": 3}
FIXED = {"retail": 2, "food": 0}
SCENARIOS = {
    "retail": [
        (
            22,
            "where is my order",
            [
                [("list_orders", OK, "SUCCESS", 1800)],
                [("track_shipment", OK, "SUCCESS", 1400)],
            ],
            "Your order is on its way.",
        ),
        (
            10,
            "my order is late, I want to talk to someone",
            [
                [("list_orders", OK, "SUCCESS", 1900)],
                [
                    (
                        "create_support_ticket",
                        '{"data":{"success":true,"case_number":"124214"}}',
                        "SUCCESS",
                        2600,
                    )
                ],
            ],
            "I've raised a case for you.",
        ),
        (
            7,
            "I want to return my shirt",
            [
                [
                    ("list_orders", OK, "SUCCESS", 1700),
                    ("get_return_reasons", OK, "SUCCESS", 900),
                ],
                [
                    (
                        "create_return",
                        '{"data":{"success":true,"booked":true,"returnId":"R1"}}',
                        "SUCCESS",
                        3100,
                    )
                ],
            ],
            "Your return is booked.",
        ),
        (
            3,
            "return my jeans please",
            [
                [("list_orders", OK, "SUCCESS", 1700)],
                [("create_return", "blocked: readback_order_mismatch", "ERROR", 40)],
            ],
            "Sorry, I couldn't book that return.",
        ),
        (
            3,
            "exchange for a bigger size",
            [
                [("list_orders", OK, "SUCCESS", 1600)],
                [
                    (
                        "exchange_order_item",
                        '{"data":{"success":true,"booked":true}}',
                        "SUCCESS",
                        12800,
                    )
                ],
            ],
            "Your exchange is booked.",
        ),
        (
            2,
            "please cancel my order",
            [
                [("list_orders", OK, "SUCCESS", 1600)],
                [
                    (
                        "cancel_order",
                        '{"data":{"success":true,"booked":true}}',
                        "SUCCESS",
                        2100,
                    )
                ],
            ],
            "Your order is cancelled.",
        ),
        (
            14,
            "show me formal shirts",
            [
                [("search_products", OK, "SUCCESS", 2200)],
                [
                    ("add_to_cart", '{"data":{"success":true}}', "SUCCESS", 1300),
                    (
                        "get_checkout_link",
                        '{"data":{"success":true,"url":"https://example.com/c"}}',
                        "SUCCESS",
                        900,
                    ),
                ],
            ],
            "Here's your checkout link.",
        ),
        (
            4,
            "polo t-shirts for men",
            [
                [
                    (
                        "search_products",
                        '{"data":{"success":false,"msg":"SEARCH_TIMEOUT"}}',
                        "SUCCESS",
                        6100,
                    )
                ]
            ],
            "I couldn't find that right now.",
        ),
        (
            8,
            "when will I get my refund",
            [[]],
            "Your refund takes 3-5 working days. If nothing arrives after 7 business days, contact us at {contact}.",
        ),
        (5, "I need my invoice", [[]], "For an invoice please contact {contact}."),
        (
            6,
            "what is your return policy",
            [[]],
            "You can return within 15 days of delivery.",
        ),
        (
            4,
            "store near me",
            [[("list_nearby_stores", OK, "SUCCESS", 1100)]],
            "Here are stores near you.",
        ),
        (
            2,
            "order status",
            [
                [
                    (
                        "list_orders",
                        '{"data":{"success":false,"msg":"CUSTOMER_NOT_FOUND"}}',
                        "SUCCESS",
                        1500,
                    )
                ]
            ],
            "I couldn't find orders on this number.",
        ),
        (2, "hello?", None, ""),  # no reply
    ],
    "food": [
        (
            18,
            "I want to order a pizza",
            [
                [
                    ("find_store", OK, "SUCCESS", 900),
                    ("browse_menu", OK, "SUCCESS", 1600),
                ],
                [
                    (
                        "add_to_cart",
                        '{"data":{"success":true,"cart_id":"C1"}}',
                        "SUCCESS",
                        1200,
                    )
                ],
                [
                    (
                        "place_order",
                        '{"data":{"success":true,"order_placed":true,"orderId":"O1"}}',
                        "SUCCESS",
                        2800,
                    )
                ],
            ],
            "Your order is placed. It will reach you in 30 minutes.",
        ),
        (
            12,
            "show me the menu",
            [
                [
                    ("find_store", OK, "SUCCESS", 900),
                    ("browse_menu", OK, "SUCCESS", 1500),
                ]
            ],
            "Here is today's menu.",
        ),
        (
            9,
            "add two burgers and send me the payment link",
            [
                [("browse_menu", OK, "SUCCESS", 1400)],
                [
                    ("add_to_cart", '{"data":{"success":true}}', "SUCCESS", 1100),
                    (
                        "create_payment_link",
                        '{"data":{"success":true,"url":"https://example.com/pay"}}',
                        "SUCCESS",
                        1300,
                    ),
                ],
            ],
            "Here's your payment link.",
        ),
        (
            3,
            "place my order now",
            [
                [("view_cart", OK, "SUCCESS", 800)],
                [
                    (
                        "place_order",
                        '{"data":{"success":false,"msg":"STORE_CLOSED_FOR_DELIVERY"}}',
                        "SUCCESS",
                        2400,
                    )
                ],
            ],
            "Sorry, I couldn't place that order.",
        ),
        (
            14,
            "where is my food",
            [
                [("get_order_status", OK, "SUCCESS", 1200)],
                [("track_delivery", OK, "SUCCESS", 1500)],
            ],
            "Your rider is 5 minutes away.",
        ),
        (
            5,
            "my order was cold, I want a refund",
            [
                [("get_order_status", OK, "SUCCESS", 1200)],
                [
                    (
                        "create_support_ticket",
                        '{"data":{"success":true,"case_number":"88231"}}',
                        "SUCCESS",
                        2500,
                    )
                ],
            ],
            "I've raised a complaint for you.",
        ),
        (
            3,
            "cancel my order please",
            [
                [("get_order_status", OK, "SUCCESS", 1100)],
                [
                    (
                        "cancel_order",
                        '{"data":{"success":true,"booked":true}}',
                        "SUCCESS",
                        1900,
                    )
                ],
            ],
            "Your order is cancelled.",
        ),
        (
            4,
            "apply coupon SAVE20",
            [
                [
                    (
                        "apply_coupon",
                        '{"data":{"success":false,"msg":"COUPON_INVALID"}}',
                        "SUCCESS",
                        1100,
                    )
                ]
            ],
            "That coupon isn't valid for this order.",
        ),
        (6, "do you have vegan options", [[]], "Yes, several of our dishes are vegan."),
        (
            5,
            "I was charged twice",
            [[]],
            "Sorry about that. Please contact {contact} with your order number.",
        ),
        (2, "hello?", None, ""),  # no reply
    ],
}
NOT_ELIGIBLE = [
    "STOP",
    "Thank you for contacting us. We will get back to you shortly.",
    "ok",
    "https://example.com/promo",
]


class DemoData:
    def __init__(
        self,
        tz: str = "UTC",
        seed: int = 7,
        scenarios: str = "retail",
        contact: str = "help@example.com",
    ):
        if scenarios not in SCENARIOS:
            raise SystemExit(
                f"unknown demo_scenarios {scenarios!r}; use one of {', '.join(SCENARIOS)}"
            )
        self.tz = ZoneInfo(tz)
        self.seed = seed
        self.scenarios = [
            (w, text, plan, reply.replace("{contact}", contact))
            for w, text, plan, reply in SCENARIOS[scenarios]
        ]
        self.blocked = self.scenarios[BLOCKED[scenarios]]
        self.unblocked = self.scenarios[FIXED[scenarios]]
        self._days: dict[str, dict] = {}

    def day(self, d: str) -> dict:
        if d in self._days:
            return self._days[d]
        day = date.fromisoformat(d)
        rnd = random.Random(f"{self.seed}-{d}")
        start = int(
            datetime.combine(day, time(9, 0), tzinfo=self.tz).timestamp() * 1000
        )
        trend = (day.toordinal() % 14) / 14  # gentle improvement over the fortnight
        n_customers = rnd.randint(55, 80)
        customers, turns_by = [], {}
        weights = [w for w, *_ in self.scenarios]
        for i in range(n_customers):
            cid = f"15550100{day.toordinal() % 100:02d}{i:02d}"
            ts0 = start + rnd.randint(0, 12 * 3600 * 1000)
            reached = rnd.random() < 0.72 + 0.1 * trend
            if rnd.random() < 0.18:
                text, scen = (
                    rnd.choice(NOT_ELIGIBLE),
                    (0, "", [[]], "Okay! Let me know if you need anything."),
                )
            else:
                scen = rnd.choices(self.scenarios, weights)[0]
                if (
                    scen is self.blocked and rnd.random() < trend
                ):  # fewer blocked actions as fixes land
                    scen = self.unblocked
                text = scen[1]
            customers.append({"id": cid, "ts": ts0, "text": text})
            if not reached:
                continue
            conv_id = f"conv_{d.replace('-', '')}_{i:03d}"
            turns = []
            plan = scen[2]
            if plan is None:
                turns.append(
                    self._turn(conv_id, ts0 + 2000, [], "", rnd, failed_llm=True)
                )
            else:
                for k, tools in enumerate(plan):
                    reply = scen[3] if k == len(plan) - 1 else "Let me check that."
                    turns.append(
                        self._turn(
                            conv_id,
                            ts0 + 2000 + k * 60000,
                            tools,
                            reply,
                            rnd,
                            trend=trend,
                        )
                    )
            turns_by[cid] = turns
        extra_threads = rnd.randint(0, 4)
        data = {
            "customers": customers,
            "turns": turns_by,
            "threads": len(turns_by) + extra_threads,
            "handoffs": rnd.randint(0, 3),
            "cost": round(len(turns_by) * rnd.uniform(1.6, 2.1), 2),
        }
        self._days[d] = data
        return data

    def _turn(self, conv_id, ts, tools, reply, rnd, failed_llm=False, trend=0.0):
        steps = []
        for name, output, status, lat in tools:
            steps.append(
                {
                    "type": "LLM_CALL",
                    "latency_ms": rnd.randint(2500, 5500),
                    "status": "SUCCESS",
                    "llm_output_preview": "",
                }
            )
            steps.append(
                {
                    "type": "TOOL_CALL",
                    "tool_name": name,
                    "latency_ms": int(lat * rnd.uniform(0.8, 1.3)),
                    "status": status,
                    "tool_input": '{"phone":"15550100000"}',
                    "tool_output": output,
                }
            )
        steps.append(
            {
                "type": "LLM_CALL",
                "latency_ms": rnd.randint(2500, 6500 - int(1500 * trend)),
                "status": "ERROR" if failed_llm else "SUCCESS",
                "llm_output_preview": reply[:200],
            }
        )
        e2e = sum(s["latency_ms"] for s in steps) + rnd.randint(300, 1500)
        return {
            "turn_id": f"{conv_id}_{ts}",
            "conversation_id": conv_id,
            "timestamp": ts,
            "message_id": f"wamid.FAKE{ts}",
            "e2e_latency_ms": e2e,
            "steps": steps,
        }

    def webhooks_jsonl(self, d: str) -> str:
        lines = []
        for c in self.day(d)["customers"]:
            lines.append(
                json.dumps(
                    {
                        "object": "whatsapp_business_account",
                        "entry": [
                            {
                                "changes": [
                                    {
                                        "value": {
                                            "messages": [
                                                {
                                                    "from": c["id"],
                                                    "id": f"wamid.FAKE{c['ts']}",
                                                    "timestamp": str(c["ts"] // 1000),
                                                    "type": "text",
                                                    "text": {"body": c["text"]},
                                                }
                                            ]
                                        }
                                    }
                                ]
                            }
                        ],
                    }
                )
            )
        return "\n".join(lines) + "\n"

    # ------------------------------------------------------------ transport
    def transport(self, method: str, url: str, headers: dict):
        parts = urllib.parse.urlsplit(url)
        q = dict(urllib.parse.parse_qsl(parts.query))
        path = parts.path
        if "/insights/conversations/turns" in path:
            user = q["user_phone_number"]
            lo, hi = (
                int(q.get("start_timestamp_ms", 0)),
                int(q.get("end_timestamp_ms", 2**62)),
            )
            d = datetime.fromtimestamp(lo / 1000, self.tz).date().isoformat()
            turns = [
                t
                for t in self.day(d)["turns"].get(user, [])
                if lo <= t["timestamp"] <= hi
            ]
            # Mirrors the live endpoint: limit above 100 is a 400, an unknown consumer is a
            # 404, and cursors.after is present only while more turns remain.
            if int(q.get("limit", "25")) > 100:
                return (
                    400,
                    {},
                    b'{"error":{"title":"Bad request","detail":"limit must be at most 100"}}',
                )
            if not any(c["id"] == user for c in self.day(d)["customers"]):
                return (
                    404,
                    {},
                    b'{"error":{"title":"Not found","detail":"No conversation found between this business and the given phone number"}}',
                )
            page_size = 2
            offset = int(q.get("after", "0"))
            page = turns[offset : offset + page_size]
            cursors = {"before": str(offset)}
            if offset + page_size < len(turns):
                cursors["after"] = str(offset + page_size)
            return (
                200,
                {},
                json.dumps({"data": page, "paging": {"cursors": cursors}}).encode(),
            )
        if path.endswith("/insights/conversations"):
            d = self.day(q["start_date"])
            return (
                200,
                {},
                json.dumps(
                    {
                        "data": [
                            {
                                "ai_threads": {"count": d["threads"]},
                                "ai_handoffs": {"count": d["handoffs"]},
                            }
                        ]
                    }
                ).encode(),
            )
        if path.endswith("/insights/tool_calls"):
            agg = {}
            for turns in self.day(q["start_date"])["turns"].values():
                seen = set()
                for t in turns:
                    for s in t["steps"]:
                        if s["type"] != "TOOL_CALL":
                            continue
                        a = agg.setdefault(
                            s["tool_name"], {"threads": 0, "lat": [], "err": 0, "n": 0}
                        )
                        if s["tool_name"] not in seen:
                            a["threads"] += 1
                            seen.add(s["tool_name"])
                        a["lat"].append(s["latency_ms"])
                        a["n"] += 1
                        a["err"] += s["status"] != "SUCCESS"
            rows = [
                {
                    "tool_name": k,
                    "thread_count": v["threads"],
                    "avg_latency_ms": sum(v["lat"]) / len(v["lat"]),
                    "success_rate": 1 - v["err"] / v["n"],
                    "error_rate": v["err"] / v["n"],
                    "timeout_rate": 0.0,
                }
                for k, v in sorted(agg.items(), key=lambda kv: -kv[1]["threads"])
            ]
            return 200, {}, json.dumps({"data": rows}).encode()
        if path.endswith("/insights/agent_events"):
            return 200, {}, b'{"data":[],"avg_e2e_latency_ms":null}'
        if "/agent_config/insights/top/" in path:
            return (
                200,
                {},
                json.dumps(
                    [
                        {
                            "insight_id": "demo-1",
                            "metadata": {
                                "title": "Customers ask why a delivery failed",
                                "type": "knowledge_gap",
                            },
                        },
                        {
                            "insight_id": "demo-2",
                            "metadata": {
                                "title": "Invoice requests are rising",
                                "type": "trending_topic",
                            },
                        },
                        {
                            "insight_id": "demo-3",
                            "metadata": {
                                "title": "Questions about exchange stock go unanswered",
                                "type": "unanswered_question",
                            },
                        },
                    ]
                ).encode(),
            )
        if path.endswith("/business_agent_insights"):
            d = datetime.fromtimestamp(int(q["start"]), self.tz).date().isoformat()
            dd = self.day(d)
            return (
                200,
                {},
                json.dumps(
                    {
                        "usage": [
                            {
                                "start": int(q["start"]),
                                "end": int(q["end"]),
                                "billable_messages": len(dd["turns"]) * 3,
                                "billable_tokens": len(dd["turns"]) * 310000,
                                "cost": dd["cost"],
                            }
                        ]
                    }
                ).encode(),
            )
        if path.endswith("/summary"):
            return (
                200,
                {},
                b'{"request_id":"demo","summary":"Synthetic summary: the customer asked about an order; the agent could not complete the action."}',
            )
        return (
            404,
            {},
            b'{"error":{"title":"Not found","detail":"demo transport has no route"}}',
        )


def demo_days(end: date, n: int = 14) -> list[date]:
    return [end - timedelta(days=i) for i in range(n - 1, -1, -1)]
