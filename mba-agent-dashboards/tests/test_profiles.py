# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Profiles: every profile loads and passes its own examples; the public tree stays client-neutral;
profile-init drafts sensible profiles; the demo renders with each public example."""

import contextlib
import io
import json
import re
import tempfile
import unittest
from pathlib import Path

from mba_dashboards import cli
from mba_dashboards.config import Profile
from mba_dashboards.customers import TextRules
from mba_dashboards.outcomes import RESOLUTION_LABELS, Rules
from mba_dashboards.profile_init import (
    classify,
    draft_profile,
    read_tool_names,
    short_name,
)

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = sorted((ROOT / "profiles").glob("*.json"))
PRIVATE = sorted(
    (ROOT / "profiles-private").glob("*.json")
)  # git-ignored; absent on a public checkout
KINDS = {"write", "support", "shopping", "lookup", "internal"}
GROUPS = {"booked", "cart", "case", "answered_with_data"}
VERDICTS = {"blocked", "benign", "dropped", "booked", "fail", "ok", "timeout"}

# Strings that must never appear in the public tree: each private profile's name plus its optional
# "forbidden_in_public" list. They live only in the git-ignored profiles-private/, so the public
# tree never names a client, not even in this test.
FORBIDDEN = sorted(
    {
        w
        for path in PRIVATE
        for w in [json.loads(path.read_text()).get("name", "")]
        + json.loads(path.read_text()).get("forbidden_in_public", [])
        if w
    }
)
SKIP_DIRS = {
    ".git",
    "profiles-private",
    "out",
    "out-demo",
    "data",
    "history",
    "__pycache__",
    ".venv",
    "venv",
    "build",
    "dist",
}


def quiet():
    return contextlib.redirect_stderr(io.StringIO())


class EveryProfileTest(unittest.TestCase):
    def test_public_examples_exist(self):
        names = {p.name for p in PUBLIC}
        self.assertEqual(
            names, {"example-retail-post-purchase.json", "example-food-ordering.json"}
        )

    def check(self, path: Path):
        data = json.loads(path.read_text())
        prof = Profile.load(path)
        rules = Rules(prof)
        self.assertTrue(prof.name)
        self.assertEqual(
            prof.tools[-1]["match"], ".*", "last tool entry must be the catch-all"
        )
        for t in prof.tools:
            self.assertIn(t["kind"], KINDS, t)
            if t.get("outcome"):
                self.assertIn(
                    t["outcome"], prof.outcomes, f"{t['match']} -> unknown outcome"
                )
                self.assertTrue(set(t.get("on", [])) <= VERDICTS, t)
        for key, spec in prof.outcomes.items():
            if not key.startswith("_"):
                self.assertTrue(spec.get("label"), key)
        for key in prof.labels.get("buckets") or {}:
            self.assertIn(key, RESOLUTION_LABELS)
        for p in prof.contact_patterns + prof.contact_closing_patterns:
            re.compile(p)
        text = TextRules(prof.eligibility, prof.intents)
        self.assertIn(prof.demo_scenarios, ("retail", "food"))

        ex = data.get("examples") or {}
        for sentence in ex.get("contact_handoff", []):
            self.assertEqual(rules.contact_kind(sentence), "handoff", sentence)
        for sentence in ex.get("contact_closing", []):
            self.assertEqual(rules.contact_kind(sentence), "closing", sentence)
        for want, outputs in (ex.get("verdicts") or {}).items():
            for out in outputs:
                status = "ERROR" if want == "blocked" else "SUCCESS"
                got = rules.verdict(
                    {
                        "type": "TOOL_CALL",
                        "tool_name": "x",
                        "tool_output": out,
                        "status": status,
                    }
                )
                self.assertEqual(got, want, out)
        for tool, kind in (ex.get("tools") or {}).items():
            self.assertEqual(rules.tool_spec(tool)["kind"], kind, tool)
        for message, intent in (ex.get("intents") or {}).items():
            self.assertEqual(text.intent([(1, message)]), intent, message)

    def test_public_profiles(self):
        for p in PUBLIC:
            with self.subTest(profile=p.name):
                self.check(p)

    def test_private_profiles_if_present(self):
        if not PRIVATE:
            self.skipTest("no profiles-private/ on this checkout")
        for p in PRIVATE:
            with self.subTest(profile=p.name):
                self.check(p)


class NeutralTreeTest(unittest.TestCase):
    def test_no_client_strings_in_public_tree(self):
        if not FORBIDDEN:
            self.skipTest("no profiles-private/ word list on this checkout")
        hits = []
        for f in ROOT.rglob("*"):
            rel = f.relative_to(ROOT)
            if not f.is_file() or set(rel.parts) & SKIP_DIRS or f.name == ".env":
                continue
            try:
                text = f.read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                continue  # binary (screenshots): regenerate them from the demo instead
            low = text.lower()
            hits += [f"{rel}: {w}" for w in FORBIDDEN if w.lower() in low]
        self.assertEqual(hits, [], "client-specific strings in the public tree")

    def test_private_dir_is_ignored(self):
        self.assertIn("profiles-private/", (ROOT / ".gitignore").read_text().split())

    def test_neutral_defaults(self):
        from mba_dashboards import config

        self.assertEqual(config.DEFAULT_TIMEZONE, "UTC")
        self.assertTrue((ROOT / config.DEFAULT_PROFILE).exists())


class ProfileInitTest(unittest.TestCase):
    def test_classify(self):
        k = lambda n: classify(n)["entry"]["kind"]
        self.assertEqual(k("create_return"), "write")
        self.assertEqual(k("membrane__integration_1_orders__cancel_order"), "write")
        self.assertEqual(k("initiate_refund"), "write")
        self.assertEqual(k("raise_dispute"), "write")
        self.assertEqual(k("create_support_ticket"), "support")
        self.assertEqual(k("log_complaint"), "support")
        self.assertEqual(k("get_ticket_status"), "lookup")
        self.assertEqual(k("add_to_cart"), "shopping")
        self.assertEqual(k("create_payment_link"), "shopping")
        self.assertEqual(k("get_existing_cart"), "shopping")
        self.assertEqual(k("list_orders"), "lookup")
        self.assertEqual(k("track_shipment"), "lookup")
        self.assertEqual(k("search_products"), "shopping")
        self.assertEqual(k("bash"), "internal")
        self.assertEqual(k("get_business_instructions_enrichment"), "internal")
        self.assertEqual(k("frobnicate"), "lookup")
        self.assertEqual(
            short_name("membrane__integration_1_api__track_return"), "track_return"
        )

    def test_draft_loads_and_lists_todos(self):
        names = [
            "list_orders",
            "create_return",
            "create_support_ticket",
            "add_to_cart",
            "frobnicate",
            "bash",
            "list_orders",
        ]
        d = draft_profile(names, "Test Brand")
        self.assertEqual(d["tools"][-1], {"match": ".*", "kind": "lookup"})
        self.assertEqual(len(d["tools"]), 7)  # 6 distinct names + catch-all
        todo = " ".join(d["_todo"])
        for word in (
            "create_return",
            "create_support_ticket",
            "frobnicate",
            "contact_patterns",
            "verdicts",
        ):
            self.assertIn(word, todo)
        self.assertNotIn("list_orders", todo)
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "p.json"
            p.write_text(json.dumps(d))
            prof = Profile.load(p)
            rules = Rules(prof)
            self.assertEqual(
                rules.tool_spec("membrane__x__create_return")["outcome"],
                "create_return_done",
            )
            self.assertEqual(prof.outcomes["case_raised"]["group"], "case")

    def test_cli_from_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            tools = Path(tmp) / "tools.txt"
            tools.write_text(
                "# my tools\nlist_orders\ncreate_return  # writes\n\ncancel_order\n"
            )
            self.assertEqual(
                read_tool_names(tools), ["list_orders", "create_return", "cancel_order"]
            )
            csvf = Path(tmp) / "tools.csv"
            csvf.write_text("tool_name,thread_count\ntrack_order,4\nplace_order,2\n")
            self.assertEqual(read_tool_names(csvf), ["track_order", "place_order"])
            out = Path(tmp) / "draft.json"
            with quiet():
                self.assertEqual(
                    cli.main(
                        [
                            "profile-init",
                            "--tools",
                            str(tools),
                            "--name",
                            "Acme",
                            "--out",
                            str(out),
                        ]
                    ),
                    0,
                )
                self.assertEqual(
                    cli.main(
                        ["profile-init", "--tools", str(tools), "--out", str(out)]
                    ),
                    1,
                )  # no overwrite
            d = json.loads(out.read_text())
            self.assertEqual(d["name"], "Acme")
            self.assertTrue(d["_todo"])
            with quiet():
                rc = cli.main(
                    [
                        "demo",
                        "--profile",
                        str(out),
                        "--end",
                        "2026-12-07",
                        "--out",
                        f"{tmp}/o",
                        "--data",
                        f"{tmp}/o/data",
                        "--history",
                        f"{tmp}/o/h.csv",
                    ]
                )
            self.assertEqual(rc, 0)

    def test_from_api(self):
        from mba_dashboards import profile_init
        from mba_dashboards.config import Settings

        class FakeClient:
            def tool_call_insights(self, start, end):
                self.window = (start, end)
                return [
                    {"tool_name": "list_orders", "thread_count": 3},
                    {"tool_name": "create_return", "thread_count": 9},
                ]

        c = FakeClient()
        s = Settings("t", "1", None, "x", "UTC", 900)
        self.assertEqual(
            profile_init.tool_names_from_api(c, s, 7), ["create_return", "list_orders"]
        )
        self.assertLess(c.window[0], c.window[1])


class DemoPerProfileTest(unittest.TestCase):
    def test_demo_renders_with_each_public_profile(self):
        for p in PUBLIC:
            with self.subTest(profile=p.name), tempfile.TemporaryDirectory() as d:
                prof = Profile.load(p)
                with quiet():
                    rc = cli.main(
                        [
                            "demo",
                            "--profile",
                            str(p),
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
                html = (Path(d) / "2026-12-07" / "outcomes.html").read_text()
                self.assertIn(prof.name.replace("'", "&#x27;"), html)
                bundle = json.loads(
                    (Path(d) / "data" / "2026-12-07" / "day.json").read_text()
                )
                outcomes = {
                    s.get("outcome") for t in bundle["turns"] for s in t["steps"]
                } - {None}
                booked = {
                    k
                    for k, v in prof.outcomes.items()
                    if not k.startswith("_") and v.get("group") == "booked"
                }
                self.assertTrue(
                    outcomes & booked, f"demo never books anything for {p.name}"
                )
                ops = (Path(d) / "2026-12-07" / "operations.html").read_text()
                self.assertNotIn("IST", ops)


if __name__ == "__main__":
    unittest.main()
