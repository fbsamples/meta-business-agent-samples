# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

import csv
import json
import tempfile
import unittest
from datetime import date
from pathlib import Path
from zoneinfo import ZoneInfo

from mba_dashboards import cli, metrics
from mba_dashboards.api import ApiError, InsightsClient, redact
from mba_dashboards.config import Profile
from mba_dashboards.customers import load_customers, TextRules
from mba_dashboards.outcomes import (
    classify_conversation,
    resolution_bucket,
    Rules,
    sanitise_turn,
)

ROOT = Path(__file__).resolve().parent.parent
# The public example profile. tests/test_profiles.py also checks every private profile it finds.
PROFILE = Profile.load(ROOT / "profiles" / "example-retail-post-purchase.json")
RULES = Rules(PROFILE)
TZ = ZoneInfo("UTC")
EMAIL, PHONE = "help@example.com", "+1 555 0100"


def tool(name, output="", status="SUCCESS", lat=1000):
    return {
        "type": "TOOL_CALL",
        "tool_name": name,
        "tool_output": output,
        "status": status,
        "latency_ms": lat,
    }


def llm(text="ok", status="SUCCESS"):
    return {
        "type": "LLM_CALL",
        "llm_output_preview": text,
        "status": status,
        "latency_ms": 3000,
    }


def conv(*turn_steps):
    turns = [
        sanitise_turn(
            {"turn_id": str(i), "conversation_id": "c1", "timestamp": i, "steps": s},
            RULES,
        )
        for i, s in enumerate(turn_steps)
    ]
    c = classify_conversation(turns)
    return c, resolution_bucket(c, PROFILE)


class VerdictTest(unittest.TestCase):
    def v(self, **kw):
        return RULES.verdict({"type": "TOOL_CALL", "tool_name": "x", **kw})

    def test_verdicts(self):
        self.assertEqual(
            self.v(tool_output="blocked: readback_order_mismatch", status="ERROR"),
            "blocked",
        )
        self.assertEqual(
            self.v(tool_output='{"data":{"success":false,"msg":"CUSTOMER_NOT_FOUND"}}'),
            "benign",
        )
        self.assertEqual(
            self.v(tool_output='{"data":{"success":true,"booked":true}}'), "booked"
        )
        self.assertEqual(
            self.v(tool_output='{"data":{"success":false,"msg":"BAD"}}'), "fail"
        )
        self.assertEqual(self.v(tool_output="", status="TIMEOUT"), "timeout")
        self.assertEqual(self.v(tool_output="", status="ERROR"), "fail")
        self.assertEqual(
            self.v(tool_output='{"errors":["DROPPED_UNKNOWN_EVENTS"]}'), "dropped"
        )
        self.assertEqual(self.v(tool_output='{"data":{"success":true}}'), "ok")

    def test_contact_kind(self):
        self.assertEqual(
            RULES.contact_kind(f"For an invoice please email {EMAIL}."), "handoff"
        )
        self.assertEqual(
            RULES.contact_kind(
                f"Your refund takes 3-5 working days. If nothing arrives after 7 business days, email {EMAIL} or call {PHONE}."
            ),
            "closing",
        )
        self.assertIsNone(RULES.contact_kind("Your order ships tomorrow."))

    def test_tool_spec_internal(self):
        self.assertEqual(RULES.tool_spec("send_chat_summary")["kind"], "internal")
        self.assertEqual(
            RULES.tool_spec("membrane__x__create_return")["outcome"], "return_booked"
        )


class BucketTest(unittest.TestCase):
    def test_booked_wins(self):
        c, b = conv(
            [tool("list_orders", "{}"), llm()],
            [tool("create_return", '{"booked":true}'), llm()],
        )
        self.assertEqual(b, "booked")
        self.assertEqual(c["outcomes"], {"order_status": 1, "return_booked": 1})

    def test_failed_write_beats_lookup(self):
        _, b = conv(
            [
                tool("list_orders", "{}"),
                tool("create_return", "blocked: x", "ERROR"),
                llm(),
            ]
        )
        self.assertEqual(b, "attempt_failed")

    def test_failed_then_booked_is_booked(self):
        _, b = conv(
            [tool("create_return", "blocked: x", "ERROR"), llm()],
            [tool("create_return", '{"booked":true}'), llm()],
        )
        self.assertEqual(b, "booked")

    def test_case(self):
        _, b = conv(
            [
                tool(
                    "create_support_ticket",
                    '{"data":{"success":true,"case_number":"1"}}',
                ),
                llm(),
            ]
        )
        self.assertEqual(b, "case")

    def test_contact_only_vs_closing(self):
        _, b = conv([llm(f"For your invoice, call {PHONE}.")])
        self.assertEqual(b, "contact_only")
        _, b = conv(
            [llm(f"Refund in 3-5 days. If nothing arrives in 7 days, call {PHONE}.")]
        )
        self.assertEqual(b, "answered_no_tool")

    def test_benign_lookup_is_not_failure(self):
        _, b = conv(
            [tool("list_orders", '{"success":false,"msg":"CUSTOMER_NOT_FOUND"}'), llm()]
        )
        self.assertEqual(b, "answered_no_tool")

    def test_no_reply(self):
        _, b = conv([llm("", "ERROR")])
        self.assertEqual(b, "no_reply")

    def test_internal_tools_ignored(self):
        c, _ = conv(
            [tool("send_chat_summary", '{"errors":["DROPPED_UNKNOWN_EVENTS"]}'), llm()]
        )
        self.assertEqual(c["tool_calls"], 0)


class TextTest(unittest.TestCase):
    def setUp(self):
        self.t = TextRules(PROFILE.eligibility, PROFILE.intents)

    def test_eligibility(self):
        self.assertEqual(self.t.eligibility([(1, "STOP")]), (False, "stop"))
        self.assertEqual(
            self.t.eligibility(
                [(1, "Thank you for contacting us, we will get back to you")]
            )[0],
            False,
        )
        self.assertEqual(
            self.t.eligibility([(1, "ok"), (2, "where is my order")]),
            (True, "real request"),
        )
        self.assertEqual(self.t.eligibility([]), (None, "no text"))

    def test_intent(self):
        self.assertEqual(
            self.t.intent([(1, "hi"), (2, "I want to return my shirt")]),
            "Order / delivery / return / exchange",
        )
        self.assertEqual(
            self.t.intent([(1, "need my invoice")]), "Bill / payment / refund"
        )
        self.assertEqual(
            self.t.intent([(1, "connect me to an agent")]),
            "Asked for a person / complaint",
        )
        self.assertEqual(self.t.intent([(1, "STOP")]), "Not a real request")


class CustomersTest(unittest.TestCase):
    def test_webhooks_day_window_and_bsuid(self):
        day = date(2026, 12, 7)
        from mba_dashboards.customers import day_window_ms

        lo, hi = day_window_ms(day, TZ)
        lines = [
            {
                "entry": [
                    {
                        "changes": [
                            {
                                "value": {
                                    "messages": [
                                        {
                                            "from": "15550100001",
                                            "from_user_id": "US.555",
                                            "timestamp": str(lo // 1000 + 60),
                                            "type": "text",
                                            "text": {"body": "hi"},
                                        }
                                    ]
                                }
                            }
                        ]
                    }
                ]
            },
            {
                "from": "15550100002",
                "timestamp": str(lo // 1000 - 60),
                "type": "text",
                "text": {"body": "yesterday"},
            },
            {
                "from": "+1 555 010 0003",
                "timestamp": str(hi // 1000 - 60),
                "type": "button",
                "button": {"text": "Track my order"},
            },
        ]
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "w.jsonl"
            p.write_text("\n".join(json.dumps(x) for x in lines))
            cust, src = load_customers(p, day, TZ)
        self.assertEqual(src, "webhooks")
        self.assertEqual(sorted(cust), ["15550100003", "US.555"])
        self.assertEqual(cust["15550100003"].messages[0][1], "Track my order")

    def test_csv_ids(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "ids.csv"
            p.write_text("name,phone\na,+1 555 010 0001\nb,US.42\nc,\n")
            cust, src = load_customers(p, date(2026, 12, 7), TZ)
        self.assertEqual((sorted(cust), src), (["15550100001", "US.42"], "ids"))


class ClientTest(unittest.TestCase):
    def test_paging_and_retry(self):
        calls = []
        pages = [
            (429, {"Retry-After": "7"}, b"{}"),
            (
                200,
                {},
                json.dumps(
                    {
                        "data": [{"turn_id": "1"}],
                        "paging": {"cursors": {"after": "A"}},
                    }
                ).encode(),
            ),
            (
                200,
                {},
                json.dumps(
                    {"data": [], "paging": {"cursors": {"after": "B"}}}
                ).encode(),
            ),
            (
                200,
                {},
                json.dumps(
                    {"data": [{"turn_id": "2"}], "paging": {"cursors": {"before": "B"}}}
                ).encode(),
            ),
        ]

        def transport(m, url, h):
            calls.append(url)
            return pages.pop(0)

        slept = []
        c = InsightsClient("t", "123", transport=transport, sleep=slept.append)
        turns = list(c.conversation_turns("15550100001", 1, 2))
        self.assertEqual(
            [t["turn_id"] for t in turns], ["1", "2"]
        )  # an empty page that still carries a cursor is not the end
        self.assertEqual(slept, [7.0])
        self.assertIn("after=B", calls[-1])

    def test_error_and_redact(self):
        c = InsightsClient(
            "t",
            "123",
            transport=lambda m, u, h: (
                403,
                {},
                b'{"error":{"title":"Forbidden","detail":"no access"}}',
            ),
        )
        with self.assertRaises(ApiError) as e:
            c.tool_call_insights("2026-12-07", "2026-12-07")
        self.assertIn("no access", str(e.exception))
        self.assertNotIn(
            "155501", redact("https://x/turns?user_phone_number=15550100001&limit=2")
        )

    def test_budget(self):
        t = [0.0]
        slept = []
        c = InsightsClient(
            "t",
            "1",
            hourly_budget=2,
            transport=lambda m, u, h: (200, {}, b'{"data":[]}'),
            sleep=lambda s: (slept.append(s), t.__setitem__(0, t[0] + s)),
            clock=lambda: t[0],
        )
        for _ in range(3):
            c.tool_call_insights("2026-12-07", "2026-12-07")
        self.assertEqual(len(slept), 1)


class EndToEndTest(unittest.TestCase):
    def test_demo_two_days(self):
        with tempfile.TemporaryDirectory() as d:
            prof = str(ROOT / "profiles" / "example-retail-post-purchase.json")
            rc = cli.main(
                [
                    "demo",
                    "--profile",
                    prof,
                    "--end",
                    "2026-12-07",
                    "--out",
                    d,
                    "--data",
                    f"{d}/data",
                    "--history",
                    f"{d}/h.csv",
                ]
            )
            self.assertEqual(rc, 0)
            for name in (
                "operations.html",
                "outcomes.html",
                "tools.csv",
                "conversations.csv",
            ):
                self.assertTrue((Path(d) / "2026-12-07" / name).exists(), name)
            rows = list(csv.DictReader(Path(f"{d}/h.csv").read_text().splitlines()))
            self.assertEqual(len(rows), 14)
            last = rows[-1]
            self.assertLessEqual(int(last["eligible"]), int(last["conversations"]))
            self.assertGreater(float(last["resolved_in_chat_rate"]), 0)
            bundle = json.loads(
                (Path(d) / "data" / "2026-12-07" / "day.json").read_text()
            )
            raw = json.dumps(bundle)
            self.assertNotIn("tool_output", raw)  # payloads never saved
            self.assertNotIn("15550100", raw)  # customer IDs masked
            html = (Path(d) / "2026-12-07" / "outcomes.html").read_text()
            self.assertIn("Resolved in chat", html)
            self.assertIn("Example Apparel", html)
            self.assertIn(
                "Given the care phone/email only", html
            )  # profile labels reach the page
            # rebuild re-renders from bundles with no API
            self.assertEqual(
                cli.main(
                    [
                        "rebuild",
                        "--profile",
                        prof,
                        "--out",
                        d,
                        "--data",
                        f"{d}/data",
                        "--history",
                        f"{d}/h2.csv",
                    ]
                ),
                0,
            )
            self.assertEqual(
                len(list(csv.DictReader(Path(f"{d}/h2.csv").read_text().splitlines()))),
                14,
            )

    def test_history_row_fields(self):
        row = metrics.history_row("2026-12-07", {"threads": 3}, {"eligible": 2})
        self.assertEqual(row["threads"], 3)
        self.assertIn("containment_strict", row)


if __name__ == "__main__":
    unittest.main()
