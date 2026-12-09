---
name: mba-agent-dashboards
description: Build daily operations and outcome dashboards for a WhatsApp Meta Business Agent from the public Insights + Observability APIs. Use when someone wants to see how their agent is doing day by day (volume, reply time, failing tools, handoffs, cost, what customers got done, resolution and containment), to draft a profile for their own tools, or to schedule the daily run.
---

# Daily dashboards for a Meta Business Agent

`mba-agent-dashboards` is a standard-library Python 3.10+ tool. It reads a business's
Insights and Observability data and writes two static HTML dashboards (operations and
outcomes) plus CSVs every day. Read [README.md](README.md) for the full metric catalog.

## When you run it for someone

1. See it with synthetic data first, no token needed:
   `python3 -m mba_dashboards demo`, then open `out-demo/index.html`.
2. Draft a profile from the business's own tool names, then review every `_todo` it lists:
   `python3 -m mba_dashboards profile-init --from-api --name "Brand" --out profiles-private/brand.json`
   (or `--tools tools.txt`). Profiles decide which tool results count as a booking, a support
   case or a failure, so confirm them with the business before trusting the numbers.
3. Fill `.env` from `.env.example` (access token, phone number ID, profile, time zone), then
   check access: `python3 -m mba_dashboards check`. Every line should start with `OK`.
4. Build a day: `python3 -m mba_dashboards daily --customers exports/webhooks-{date}.jsonl`.
   No API lists conversations, so the business supplies whom to look up (a daily export of
   its incoming webhooks, or a CSV of customer IDs). The Coverage row shows any gap.

## Rules

- Read-only. The tool never writes to the business's agent or sends messages.
- Tool inputs and outputs are used in memory only. Saved files show customers as the last 4
  digits and a hash. Keep real client profiles and outputs out of version control
  (`profiles-private/`, `out/`, `data/` and `history/` are git-ignored).
- Every percentage names its denominator. The outcome buckets are proxies from tool results,
  not a reading of transcripts; spot-check them with the "Conversations to review" list.
