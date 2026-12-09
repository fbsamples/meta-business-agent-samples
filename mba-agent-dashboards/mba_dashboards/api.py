# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Read-only client for the Meta Business Agent Insights + Observability APIs.

Endpoints (all GET, Bearer token):
  /{entity_id}/insights/conversations             ai_threads, ai_handoffs (v2.0.0, <= 90 days)
  /{entity_id}/insights/tool_calls                per-tool volume, latency, health (v2.0.0, <= 30 days)
  /{entity_id}/insights/agent_events              per-event-type volume and completion (v2.0.0, Pacific Time)
  /{entity_id}/insights/conversations/turns       per-turn latency and LLM/tool steps (v2.0.0, cursor paged)
  /{entity_id}/insights/conversation_history/{id}/summary   AI summary of one conversation (v2.0.0)
  /{entity_id}/agent_config/insights/top/{n}      top AI-generated insights (v2.0.0)
  /{billable_account_id}/business_agent_insights  billable messages, tokens, cost (v3.0.0)

Every endpoint allows 1,000 requests per hour per app and entity. The client keeps
itself under a configurable hourly budget and backs off on 429.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from typing import Callable, Iterator

# transport(method, url, headers) -> (status, response_headers, body_bytes)
Transport = Callable[[str, str, dict], tuple[int, dict, bytes]]


class ApiError(RuntimeError):
    def __init__(self, status: int, url: str, body: str):
        self.status = status
        self.url = url
        self.body = body
        detail = body
        try:
            j = json.loads(body)
            err = j.get("error", j)
            detail = err.get("detail") or err.get("message") or body
        except (ValueError, AttributeError):
            pass
        super().__init__(f"HTTP {status} for {redact(url)}: {str(detail)[:300]}")


def redact(url: str) -> str:
    """Drop query values that identify a consumer before logging a URL."""
    parts = urllib.parse.urlsplit(url)
    q = urllib.parse.parse_qsl(parts.query)
    q = [
        (k, "…" if k in ("user_phone_number", "user_id", "access_token") else v)
        for k, v in q
    ]
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(q)))


def urllib_transport(method: str, url: str, headers: dict) -> tuple[int, dict, bytes]:
    req = urllib.request.Request(url, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers or {}), e.read() or b""


class InsightsClient:
    def __init__(
        self,
        token: str,
        entity_id: str,
        api_base: str = "https://api.facebook.com",
        hourly_budget: int = 900,
        transport: Transport | None = None,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
        log: Callable[[str], None] = lambda m: None,
    ):
        self.token = token
        self.entity_id = str(entity_id)
        self.api_base = api_base.rstrip("/")
        self.hourly_budget = max(1, hourly_budget)
        self.transport = transport or urllib_transport
        self.sleep = sleep
        self.clock = clock
        self.log = log
        self._sent: deque[float] = deque()
        self.requests_made = 0

    # ---------------------------------------------------------------- plumbing
    def _throttle(self) -> None:
        now = self.clock()
        while self._sent and now - self._sent[0] > 3600:
            self._sent.popleft()
        if len(self._sent) >= self.hourly_budget:
            wait = 3600 - (now - self._sent[0]) + 1
            self.log(
                f"hourly budget of {self.hourly_budget} requests reached; waiting {wait:.0f}s"
            )
            self.sleep(wait)
        self._sent.append(self.clock())

    def get(
        self,
        path: str,
        params: dict | None = None,
        version: str = "2.0.0",
        url: str | None = None,
    ) -> dict | list:
        if url is None:
            query = urllib.parse.urlencode(
                [(k, v) for k, v in (params or {}).items() if v is not None], doseq=True
            )
            url = f"{self.api_base}/{path.lstrip('/')}" + (f"?{query}" if query else "")
        headers = {
            "Authorization": f"Bearer {self.token}",
            "X-API-Version": version,
            "Accept": "application/json",
        }
        backoff = 30.0
        for attempt in range(6):
            self._throttle()
            try:
                status, rheaders, body = self.transport("GET", url, headers)
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                # Network trouble (timeout, reset, DNS): retry like a 5xx, then give up as status 0.
                status, rheaders, body = 0, {}, f"network error: {e}".encode()
            self.requests_made += 1
            if status == 200:
                try:
                    data = json.loads(body or b"{}")
                except ValueError:
                    raise ApiError(200, url, "response was not valid JSON") from None
                if not isinstance(data, (dict, list)):
                    raise ApiError(
                        200, url, f"unexpected response type {type(data).__name__}"
                    )
                return data
            text = body.decode("utf-8", "replace")
            if status == 0 or status == 429 or status >= 500:
                retry_after = rheaders.get("Retry-After") or rheaders.get("retry-after")
                wait = (
                    float(retry_after)
                    if retry_after and str(retry_after).isdigit()
                    else backoff
                )
                self.log(
                    f"HTTP {status} on {redact(url)}; retry {attempt + 1} in {wait:.0f}s"
                )
                self.sleep(wait)
                backoff = min(backoff * 2, 900)
                continue
            raise ApiError(status, url, text)
        raise ApiError(status, url, text)

    def _get_object(
        self, path: str, params: dict | None = None, version: str = "2.0.0"
    ) -> dict:
        response = self.get(path, params, version=version)
        if not isinstance(response, dict):
            raise ValueError("Expected a JSON object from the Insights API")
        return response

    # --------------------------------------------------------------- endpoints
    def conversation_insights(
        self,
        start_date: str,
        end_date: str,
        metrics=("ai_threads", "ai_handoffs"),
        include_handed_off: bool | None = None,
    ) -> dict:
        r = self._get_object(
            f"{self.entity_id}/insights/conversations",
            {
                "start_date": start_date,
                "end_date": end_date,
                "metrics": ",".join(metrics),
                "include_handed_off": None
                if include_handed_off is None
                else str(include_handed_off).lower(),
            },
        )
        rows = r.get("data") or [{}]
        row = rows[0] if rows else {}
        return {k: (row.get(k) or {}).get("count") for k in metrics}

    def tool_call_insights(
        self, start_date: str, end_date: str, tool_name: str | None = None
    ) -> list[dict]:
        r = self._get_object(
            f"{self.entity_id}/insights/tool_calls",
            {"start_date": start_date, "end_date": end_date, "tool_name": tool_name},
        )
        return r.get("data") or []

    def agent_event_insights(self, start_date_pt: str, end_date_pt: str) -> dict:
        """Dates are Pacific Time for this endpoint."""
        r = self._get_object(
            f"{self.entity_id}/insights/agent_events",
            {"start_date": start_date_pt, "end_date": end_date_pt},
        )
        return {
            "rows": r.get("data") or [],
            "avg_e2e_latency_ms": r.get("avg_e2e_latency_ms"),
        }

    def conversation_turns(
        self,
        user: str,
        start_ms: int | None = None,
        end_ms: int | None = None,
        limit: int = 100,
    ) -> Iterator[dict]:
        """All turns for one consumer (digits-only phone or BSUID) in [start_ms, end_ms].

        The API allows at most 100 turns per page and returns `paging.cursors.after` only
        while more turns remain, so page until that cursor is absent (or repeats)."""
        limit = max(1, min(int(limit), 100))
        params = {
            "user_phone_number": user,
            "start_timestamp_ms": start_ms,
            "end_timestamp_ms": end_ms,
            "limit": limit,
        }
        path = f"{self.entity_id}/insights/conversations/turns"
        seen_cursors = set()
        while True:
            r = self._get_object(path, params)
            for turn in r.get("data") or []:
                yield turn
            paging = r.get("paging") or {}
            after = (paging.get("cursors") or {}).get("after")
            if not after or after in seen_cursors:
                return
            seen_cursors.add(after)
            params = {**params, "after": after}

    def conversation_summary(
        self,
        conversation_id: str,
        start_ms: int | None = None,
        end_ms: int | None = None,
        message_limit: int = 25,
    ) -> str | None:
        try:
            r = self._get_object(
                f"{self.entity_id}/insights/conversation_history/{urllib.parse.quote(conversation_id, safe='')}/summary",
                {
                    "channel": "whatsapp",
                    "start_timestamp_ms": start_ms,
                    "end_timestamp_ms": end_ms,
                    "message_limit": message_limit,
                },
            )
        except ApiError as e:
            if e.status == 404:  # nothing to summarise in the range
                return None
            raise
        return r.get("summary")

    def top_insights(self, top_n: int = 10) -> list[dict]:
        r = self.get(f"{self.entity_id}/agent_config/insights/top/{int(top_n)}")
        return r if isinstance(r, list) else (r.get("data") or [])

    def usage(
        self,
        billable_account_id: str,
        start_s: int,
        end_s: int,
        granularity: str = "DAY",
    ) -> list[dict]:
        r = self._get_object(
            f"{billable_account_id}/business_agent_insights",
            {"start": start_s, "end": end_s, "granularity": granularity},
            version="3.0.0",
        )
        return r.get("usage") or []
