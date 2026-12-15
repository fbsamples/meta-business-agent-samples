# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `mba-agent-kit`: `post-purchase-standard` template: production rules updated from the 15 Dec cross-client eval (only returnable items are listed, no made-up next steps, out-for-delivery worries, items named in the customer's own words, say nothing changed when the customer backs out); the mock's support-case confirmation no longer promises a reply on WhatsApp.

### Added

- `mba-agent-kit`: `post-purchase-standard` template: seven core tools (order lookup, tracking, eligibility with a single-use confirmation token, cancel, return, refund status, support case) plus four optional ones (exchange in chat, invoice, warranty claim, warranty claim status), skills with rules learned from production post-purchase agents, 53 eval scenarios in English, Spanish and Portuguese, the tool contract (`openapi.yaml`) and a Node mock backend with its contract tests.
- `mba-agent-dashboards`: daily operations and outcome dashboards from the Insights + Observability APIs, with retail and food-ordering example profiles and `profile-init` to draft a profile from a business's tool names.
- `mba-agent-kit`: Conversation Routing pre-go-live guidance (`references/conversation-routing.md`) and a new Stage 6 in the onboarding skill.

### Removed

- `text-stats` reference skill (not relevant to MBA agent kit audience).

### Changed

- Repository renamed to `meta-business-agent-samples`.

## [0.1.0] - 2026-09-08

### Added

- Initial public release.

[Unreleased]: https://github.com/fbsamples/meta-business-agent-samples/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/fbsamples/meta-business-agent-samples/releases/tag/v0.1.0
