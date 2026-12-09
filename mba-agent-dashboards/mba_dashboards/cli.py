# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Command line: daily, backfill, rebuild, check, demo, profile-init."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

from . import collect, history, metrics, render
from .api import ApiError, InsightsClient
from .config import Profile, Settings
from .customers import load_customers


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def _yesterday(settings: Settings) -> date:
    return datetime.now(settings.tz).date() - timedelta(days=1)


def _customers_path(template: str, day: date) -> str:
    """--customers may contain {date}, e.g. exports/webhooks-{date}.jsonl."""
    return template.replace("{date}", day.isoformat())


def run_day(client, settings, profile, day, customers_arg, args) -> Path:
    path = _customers_path(customers_arg, day)
    customers, source = load_customers(path, day, settings.tz)
    log(f"[{day}] {len(customers)} customers from {path} ({source})")
    collect.set_hash_salt(Path(args.data))
    bundle = collect.collect_day(
        client,
        settings,
        profile,
        day,
        customers,
        source,
        summaries=args.summaries,
        show_ids=args.show_customer_ids,
        log=log,
    )
    collect.save_bundle(bundle, Path(args.data))
    return build(bundle, settings, profile, args)


def build(bundle, settings, profile, args) -> Path:
    ops = metrics.operational(bundle, profile)
    out = metrics.outcomes(bundle, profile)
    rows = history.upsert(
        Path(args.history), metrics.history_row(bundle["date"], ops, out)
    )
    d = render.write_day(
        Path(args.out), bundle["date"], ops, out, rows, profile.name, settings.tz
    )
    render.write_csvs(d, ops, out)
    log(
        f"[{bundle['date']}] {ops['threads']} conversations replied (API), {out['eligible']} eligible analysed, "
        f"resolved in chat {render.f_pct(out['resolved_in_chat_rate'])}, case {render.f_pct(out['case_rate'])}, "
        f"reply p90 {render.f_sec(ops['reply_p90_ms'])}. {bundle.get('requests_made', 0)} API requests."
    )
    for e in bundle.get("errors") or []:
        log(f"  note: {e['endpoint']}: {e['error'][:200]}")
    return d


def make_client(settings: Settings) -> InsightsClient:
    return InsightsClient(
        settings.token,
        settings.entity_id,
        settings.api_base,
        settings.hourly_budget,
        log=log,
    )


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="mba-dashboards", description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument(
            "--profile",
            help="business profile JSON (default: MBA_PROFILE from .env, else the retail example)",
        )
        p.add_argument(
            "--out", default="out", help="where the HTML dashboards go (default: out)"
        )
        p.add_argument(
            "--data",
            default="data",
            help="where sanitised day bundles go (default: data)",
        )
        p.add_argument("--history", default="history/daily.csv")
        p.add_argument(
            "--summaries",
            type=int,
            default=0,
            help="AI summaries for up to N conversations worth reviewing",
        )
        p.add_argument(
            "--show-customer-ids",
            action="store_true",
            help="show full customer IDs instead of the last 4 digits",
        )

    p = sub.add_parser(
        "daily", help="build the dashboards for one day (default: yesterday)"
    )
    p.add_argument("--date", type=date.fromisoformat)
    p.add_argument(
        "--customers",
        required=True,
        help="CSV/TXT of customer IDs, or a webhook JSONL export; may contain {date}",
    )
    common(p)

    p = sub.add_parser("backfill", help="build every day from --start to --end")
    p.add_argument("--start", type=date.fromisoformat, required=True)
    p.add_argument("--end", type=date.fromisoformat, required=True)
    p.add_argument("--customers", required=True)
    common(p)

    p = sub.add_parser(
        "rebuild",
        help="re-render dashboards from saved bundles after a profile change (no API calls)",
    )
    common(p)

    p = sub.add_parser("check", help="verify the token and IDs with three cheap calls")

    p = sub.add_parser(
        "profile-init",
        help="draft a profile from your tool names (a file, or the Tool Call Insights API)",
    )
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument(
        "--tools",
        help="text file with one tool name per line (# comments allowed), or a CSV with a tool_name column",
    )
    src.add_argument(
        "--from-api",
        action="store_true",
        help="read the tool names from insights/tool_calls (needs .env)",
    )
    p.add_argument(
        "--days",
        type=int,
        default=30,
        help="with --from-api: how many past days to scan (max 30)",
    )
    p.add_argument(
        "--name", default="My Brand", help="business name shown on the dashboards"
    )
    p.add_argument(
        "--out",
        required=True,
        help="where to write the draft, e.g. profiles/mybrand.json",
    )
    p.add_argument("--force", action="store_true", help="overwrite --out if it exists")

    p = sub.add_parser(
        "demo", help="build 14 days of dashboards from synthetic data (no token needed)"
    )
    p.add_argument("--end", type=date.fromisoformat)
    common(p)
    p.set_defaults(
        out="out-demo", data="out-demo/data", history="out-demo/history/daily.csv"
    )

    args = ap.parse_args(argv)

    if args.cmd == "profile-init":
        from . import profile_init

        if args.tools:
            names = profile_init.read_tool_names(args.tools)
        else:
            settings = Settings.from_env()
            names = profile_init.tool_names_from_api(
                make_client(settings), settings, args.days
            )
        if not names:
            log("No tool names found.")
            return 1
        out = Path(args.out)
        if out.exists() and not args.force:
            log(f"{out} exists; pass --force to overwrite.")
            return 1
        draft = profile_init.draft_profile(names, args.name)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(draft, indent=2, ensure_ascii=False) + "\n")
        log(
            f"Wrote {out}: {len(names)} tools, {len(draft['_todo'])} items to confirm (see _todo)."
        )
        log(f"Try it: python3 -m mba_dashboards demo --profile {out}")
        return 0

    if args.cmd == "demo":
        from .demo import demo_days, DemoData

        settings = Settings.from_env(require_token=False)
        settings.entity_id = settings.entity_id or "DEMO_PHONE_NUMBER_ID"
        settings.billable_account_id = settings.billable_account_id or "1"
        if args.profile:
            settings.profile_path = args.profile
        profile = Profile.load(settings.profile_path)
        fake = DemoData(
            settings.timezone,
            scenarios=profile.demo_scenarios,
            contact=profile.examples.get("contact", "help@example.com"),
        )
        client = InsightsClient(
            "demo", settings.entity_id, transport=fake.transport, sleep=lambda s: None
        )
        end = args.end or _yesterday(settings)
        wh = Path(args.out) / "webhooks"
        wh.mkdir(parents=True, exist_ok=True)
        args.summaries = args.summaries or 5
        for day in demo_days(end):
            f = wh / f"{day}.jsonl"
            f.write_text(fake.webhooks_jsonl(day.isoformat()))
            run_day(client, settings, profile, day, str(f), args)
        log(f"Open {Path(args.out) / 'index.html'}")
        return 0

    settings = Settings.from_env(require_token=args.cmd != "rebuild")
    if getattr(args, "profile", None):
        settings.profile_path = args.profile
    profile = Profile.load(settings.profile_path)

    if args.cmd == "rebuild":
        days = sorted(
            p.name for p in Path(args.data).iterdir() if (p / "day.json").exists()
        )
        for d in days:
            build(collect.load_bundle(args.data, d), settings, profile, args)
        return 0

    client = make_client(settings)
    if args.cmd == "check":
        y = _yesterday(settings).isoformat()
        ok = True
        for name, fn in [
            ("conversation insights", lambda: client.conversation_insights(y, y)),
            ("tool call insights", lambda: client.tool_call_insights(y, y)),
            ("top insights", lambda: client.top_insights(3)),
        ]:
            try:
                r = fn()
                log(f"OK   {name}: {str(r)[:160]}")
            except ApiError as e:
                ok = False
                log(f"FAIL {name}: {e}")
        if settings.billable_account_id:
            from .customers import day_window_ms

            lo, hi = day_window_ms(_yesterday(settings), settings.tz)
            try:
                log(
                    f"OK   usage: {client.usage(settings.billable_account_id, lo // 1000, (hi + 1) // 1000)}"
                )
            except ApiError as e:
                log(f"FAIL usage (needs business_management): {e}")
        return 0 if ok else 1

    if args.cmd == "daily":
        run_day(
            client,
            settings,
            profile,
            args.date or _yesterday(settings),
            args.customers,
            args,
        )
        log(f"Open {Path(args.out) / 'index.html'}")
        return 0

    if args.cmd == "backfill":
        day = args.start
        while day <= args.end:
            run_day(client, settings, profile, day, args.customers, args)
            day += timedelta(days=1)
        log(f"Open {Path(args.out) / 'index.html'}")
        return 0
    return 1
