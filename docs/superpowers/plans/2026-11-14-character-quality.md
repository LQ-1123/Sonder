# Character output quality implementation

Approved strategy: improve chat and public posts equally; allow compatible low-stakes
details and remember them; prioritize quality over minimum model calls; events first,
images optional. No deployment or bulk rewrite of stored characters/posts.

- [x] Shared fact ledger: scope, provenance, expiry, conflict checking, delivered-only commit.
- [x] Cross-day threads and character concerns/goals/boundaries.
- [x] Actual turn index, relevant context before behavior text, shared candidate/review engine.
- [x] Speech planning, temporary reservations and playback-confirmed fact persistence.
- [x] Public trigger/visibility/decision model, all active generation entrances, longer posts.
- [x] Optional actual-image inspection, metadata-only fallback, text independent of images.
- [x] Versioned baseline, six-character/twenty-turn/seven-day/three-repeat evaluator and blind-comparison tooling.
- [x] Integration regressions and independent final code reviews, including corrective passes.
- [ ] Live model/human-quality acceptance: configured DeepSeek credential returns HTTP 401; preflight report preserves failure, human comparison remains pending.

Ruling: implement in the existing feature checkout, preserving staged/unstaged user work;
moving to a fresh worktree would omit the current provider-pool and pending fixes being
integrated. No reset, generated frontend replacement, bulk data mutation or commit.

Ruling: model role configuration uses the existing provider abstraction and current model
by default. Vision requires an explicit vision-capable model. No new credentials assumed.

Ruling: human preference acceptance (65% of at least 60 blinded comparisons) cannot be
claimed by unit tests or a model judge. Deliver reproducible cases and report actual
sample outcomes; label unperformed human review as pending.
