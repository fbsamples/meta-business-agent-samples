# Meta Business Agent Samples

Sample [Agent Skills](https://docs.claude.com/en/docs/claude-code/skills) for coding
agents, published by Meta's Monetization Partner Engineering team.

A skill is a folder containing a `SKILL.md` file. The agent reads the skill's
`description` up front and loads the rest only when the task calls for it, so a
skill adds capability without permanently consuming context. Skills are portable
across agent harnesses that support the format.

The repository contains standalone skills and a larger configuration kit with bundled skills.

## Skills

| Skill | What it does |
| --- | --- |
| [`mba-agent-kit`](./mba-agent-kit) | Configures and evaluates a Meta Business Agent through a CLI, with requirements and onboarding guidance. |
| [`mba-agent-dashboards`](./mba-agent-dashboards) | Builds daily operations and outcome dashboards for a live agent from the Insights + Observability APIs, driven by a per-business profile. |

## Quick start

```bash
git clone https://github.com/fbsamples/meta-business-agent-samples.git
```

To install a skill for one project rather than your whole account, symlink it into
`.claude/skills/` inside that project instead.

## Test a flow without going live

Follow the [kit setup](./mba-agent-kit/README.md#quick-start) to install the CLI and configure a test agent. Keep the agent disabled for customer traffic. From the folder containing your test `agent.yaml` and `evals/`, run:

```bash
mba test "Where is my order?"  # try one message through the Agent Test API
mba eval --verbose              # run the scripted flows and inspect their replies
```

Use synthetic messages and order details, not real customer data. To try a follow-up turn, pass the conversation ID printed by `mba test` with `--conversation-id`. Neither test command enables the agent. For more options, see the [CLI command reference](./mba-agent-kit/README.md#cli-commands).

## Anatomy of a skill

```
mba-agent-kit/agent-guidance/mba-onboarding/
├── SKILL.md                  # required: YAML frontmatter + instructions
└── references/               # optional: reference docs the skill loads on demand
```

Only `SKILL.md` is required. Its frontmatter carries two fields:

- `name` — the invocation name, matching the directory name.
- `description` — what the skill does *and when to use it*. This is the only part
  loaded into context up front, so it alone decides whether the agent reaches for
  the skill. Write it for a reader deciding "is this relevant to my task?"

Everything below the frontmatter is instructions the agent reads once it opens the
skill. Bundled scripts keep deterministic work out of the model: the agent runs the
script instead of doing the arithmetic itself.

## Requirements

The configuration kit requires Python 3.9+ and the dependencies listed in its
[README](./mba-agent-kit/README.md). The dashboards need Python 3.10+ and no third-party packages. Its assistant skills live in
`mba-agent-kit/agent-guidance/`, not at the kit root.

## Notes and limitations

These are reference samples, not production tooling. They are deliberately small
so the format stays legible. Read a skill's own README for its specific caveats.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). This repo is a one-way sync from Meta's
internal monorepo, so pull requests are imported manually rather than merged
directly on GitHub.

## License

Licensed under the Apache License 2.0. See [LICENSE](./LICENSE).
