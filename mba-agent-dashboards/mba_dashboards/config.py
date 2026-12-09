# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Settings from .env / the environment, and the business profile."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from zoneinfo import ZoneInfo

DEFAULT_API_BASE = "https://api.facebook.com"
DEFAULT_PROFILE = "profiles/example-retail-post-purchase.json"
DEFAULT_TIMEZONE = "UTC"


def load_dotenv(path: str | os.PathLike = ".env") -> None:
    """Minimal .env reader: KEY=VALUE lines, # comments. Real env vars win."""
    p = Path(path)
    if not p.exists():
        return
    for line in p.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip().strip('"').strip("'")
        os.environ.setdefault(key.strip(), value)


@dataclass
class Settings:
    token: str
    entity_id: str
    billable_account_id: str | None
    profile_path: str
    timezone: str
    hourly_budget: int
    api_base: str = DEFAULT_API_BASE

    @property
    def tz(self) -> ZoneInfo:
        return ZoneInfo(self.timezone)

    @classmethod
    def from_env(cls, require_token: bool = True) -> "Settings":
        load_dotenv()
        token = os.environ.get("MBA_ACCESS_TOKEN", "")
        entity = os.environ.get("MBA_ENTITY_ID", "")
        if require_token and (not token or not entity):
            raise SystemExit(
                "MBA_ACCESS_TOKEN and MBA_ENTITY_ID must be set (copy .env.example to .env)."
            )
        return cls(
            token=token,
            entity_id=entity,
            billable_account_id=os.environ.get("MBA_BILLABLE_ACCOUNT_ID") or None,
            profile_path=os.environ.get("MBA_PROFILE", DEFAULT_PROFILE),
            timezone=os.environ.get("MBA_TIMEZONE", DEFAULT_TIMEZONE),
            hourly_budget=int(os.environ.get("MBA_HOURLY_BUDGET", "900")),
            api_base=os.environ.get("MBA_API_BASE", DEFAULT_API_BASE),
        )


@dataclass
class Profile:
    """Business-specific rules. See profiles/example-retail-post-purchase.json for the shape."""

    name: str
    tools: list[dict]
    outcomes: dict[str, dict]
    verdicts: dict
    contact_patterns: list[str] = field(default_factory=list)
    contact_closing_patterns: list[str] = field(default_factory=list)
    eligibility: dict = field(default_factory=dict)
    intents: list[dict] = field(default_factory=list)
    thresholds: dict = field(default_factory=dict)
    labels: dict = field(default_factory=dict)
    examples: dict = field(default_factory=dict)
    demo_scenarios: str = "retail"

    def label(self, key: str) -> str:
        """Business wording for a dashboard phrase (profile `labels`, else the neutral default)."""
        from .outcomes import DEFAULT_LABELS

        return self.labels.get(key, DEFAULT_LABELS.get(key, key))

    @property
    def bucket_labels(self) -> dict[str, str]:
        from .outcomes import RESOLUTION_LABELS

        return {**RESOLUTION_LABELS, **(self.labels.get("buckets") or {})}

    @classmethod
    def load(cls, path: str | os.PathLike) -> "Profile":
        p = Path(path)
        if not p.is_absolute() and not p.exists():
            p = Path(__file__).resolve().parent.parent / path
        data = json.loads(p.read_text())
        return cls(
            name=data["name"],
            tools=data["tools"],
            outcomes=data["outcomes"],
            verdicts=data.get("verdicts", {}),
            contact_patterns=data.get("contact_patterns", []),
            contact_closing_patterns=data.get("contact_closing_patterns", []),
            eligibility=data.get("eligibility", {}),
            intents=data.get("intents", []),
            thresholds=data.get("thresholds", {}),
            labels={
                k: v for k, v in data.get("labels", {}).items() if not k.startswith("_")
            },
            examples=data.get("examples", {}),
            demo_scenarios=data.get("demo_scenarios", "retail"),
        )
