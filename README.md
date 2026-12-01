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

## Quick start

```bash
git clone https://github.com/fbsamples/meta-business-agent-samples.git
```

To install a skill for one project rather than your whole account, symlink it into
`.claude/skills/` inside that project instead.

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
[README](./mba-agent-kit/README.md). Its assistant skills live in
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
