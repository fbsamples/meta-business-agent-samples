# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Robustness: network errors retry, bad payloads are recorded not fatal, customer keys are salted,
odd CSV headers fail clearly, and trends never run past the rendered day."""

import os
import tempfile
import unittest
import urllib.error
from pathlib import Path

from mba_dashboards import collect, render
from mba_dashboards.api import ApiError, InsightsClient
from mba_dashboards.profile_init import read_tool_names


def client(responses):
    calls = iter(responses)

    def transport(method, url, headers):
        r = next(calls)
        if isinstance(r, Exception):
            raise r
        return r

    return InsightsClient("t", "1", transport=transport, sleep=lambda s: None)


class ApiHardeningTest(unittest.TestCase):
    def test_network_error_is_retried(self):
        c = client(
            [
                urllib.error.URLError("reset"),
                TimeoutError("slow"),
                (200, {}, b'{"data": []}'),
            ]
        )
        self.assertEqual(c.get("x"), {"data": []})
        self.assertEqual(c.requests_made, 3)

    def test_network_error_gives_up_as_api_error(self):
        c = client([ConnectionError("down")] * 6)
        with self.assertRaises(ApiError) as e:
            c.get("x")
        self.assertEqual(e.exception.status, 0)

    def test_invalid_json_is_an_api_error(self):
        with self.assertRaises(ApiError):
            client([(200, {}, b"<html>oops</html>")]).get("x")
        with self.assertRaises(ApiError):
            client([(200, {}, b'"just a string"')]).get("x")

    def test_bad_payload_is_recorded_not_fatal(self):
        errors = []
        out = collect._safe(errors, "insights/tool_calls", lambda: [].get("data"), [])
        self.assertEqual(out, [])
        self.assertEqual(errors[0]["endpoint"], "insights/tool_calls")


class SaltedHashTest(unittest.TestCase):
    def setUp(self):
        self._env = os.environ.pop("MBA_HASH_SALT", None)

    def tearDown(self):
        collect._SALT = None
        if self._env is not None:
            os.environ["MBA_HASH_SALT"] = self._env

    def test_salt_file_is_created_once_and_private(self):
        with tempfile.TemporaryDirectory() as d:
            collect.set_hash_salt(Path(d))
            first = collect.customer_hash("919000000001")
            mode = (Path(d) / ".hash_salt").stat().st_mode & 0o777
            self.assertEqual(mode, 0o600)
            collect.set_hash_salt(Path(d))
            self.assertEqual(collect.customer_hash("919000000001"), first)

    def test_different_installations_get_different_keys(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            collect.set_hash_salt(Path(a))
            ka = collect.customer_hash("919000000001")
            collect.set_hash_salt(Path(b))
            self.assertNotEqual(collect.customer_hash("919000000001"), ka)

    def test_env_salt_wins(self):
        os.environ["MBA_HASH_SALT"] = "s3cret"
        try:
            with tempfile.TemporaryDirectory() as d:
                collect.set_hash_salt(Path(d))
                self.assertFalse((Path(d) / ".hash_salt").exists())
        finally:
            del os.environ["MBA_HASH_SALT"]

    def test_library_use_without_setup_still_hashes(self):
        collect._SALT = None
        a = collect.customer_hash("919000000001")
        self.assertEqual(len(a), 16)
        self.assertEqual(collect.customer_hash("919000000001"), a)


class ProfileInitCsvTest(unittest.TestCase):
    def test_odd_header_fails_clearly(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "tools.csv"
            p.write_text("tool_name_v2,count\ncreate_return,3\n")
            with self.assertRaises(ValueError) as e:
                read_tool_names(p)
            self.assertIn("tool_name", str(e.exception))


class TrendWindowTest(unittest.TestCase):
    def test_rebuilt_day_shows_no_later_points(self):
        history = [{"date": f"2026-12-0{i}", "threads": i * 10} for i in range(1, 8)]
        html = render.line_chart(
            "Conversations",
            "threads",
            "int",
            [h for h in history if h["date"] <= "2026-12-03"],
        )
        self.assertIn("2026-12-03", html)
        self.assertNotIn("2026-12-04", html)


class LiveApiShapeTest(unittest.TestCase):
    """Behaviour the live endpoints showed in validation."""

    def test_turns_limit_capped_at_100(self):
        seen = []

        def transport(method, url, headers):
            seen.append(url)
            return 200, {}, b'{"data": [], "paging": {"cursors": {}}}'

        c = InsightsClient("t", "1", transport=transport, sleep=lambda s: None)
        list(c.conversation_turns("919000000001", 0, 1, limit=500))
        self.assertIn("limit=100", seen[0])

    def test_tool_key_joins_turn_and_insight_names(self):
        from mba_dashboards.metrics import tool_key

        self.assertEqual(
            tool_key("integration_123_orders__create_return"), "create_return"
        )
        self.assertEqual(tool_key("123_orders__create_return"), "create_return")
        self.assertEqual(tool_key("create_return"), "create_return")

    def test_global_booked_patterns_skip_lookups(self):
        from pathlib import Path as P

        from mba_dashboards.config import Profile
        from mba_dashboards.outcomes import Rules

        prof = Profile.load(
            P(__file__).resolve().parent.parent
            / "profiles"
            / "example-retail-post-purchase.json"
        )
        r = Rules(prof)
        step = {"status": "SUCCESS", "tool_output": '{"booked": true}'}
        self.assertEqual(r.verdict(step, {"kind": "lookup"}), "ok")
        self.assertEqual(r.verdict(step, {"kind": "write"}), "booked")
        own = {"kind": "lookup", "booked_patterns": ["CONFIRMED"]}
        self.assertEqual(
            r.verdict({"status": "SUCCESS", "tool_output": "CONFIRMED"}, own), "booked"
        )


if __name__ == "__main__":
    unittest.main()
