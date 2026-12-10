---
name: cb1-code-review
description: Generic, high-signal code review for GitHub pull requests, local branches, and uncommitted diffs. Use when asked to review code before merge for correctness, security, performance, compatibility, regressions, or unnecessary complexity. Uses Barbarian for durable queue state and never creates or updates implementation pull requests.
metadata:
  author: Chris Barber
  tags: code-review, pull-request, security, correctness, barbarian
  version: 2.2.0
---

# CB1 Code Review

Review code without changing it. This skill may read, build, test, and post review comments when the user asked for a PR review. It must not edit the reviewed branch, create commits, push, open a pull request, merge, or approve unless the user separately asks for that action.

## Resolve the target

- PR URL or `owner/repo#number`: from this skill directory, run `node scripts/review-context.mjs <target>` and write stdout to a unique temporary file created for this review. Do not share a fixed context filename because reviews may run concurrently. The script collects intent, linked issues, existing discussion, changed files, and a head-consistent diff through the authenticated GitHub CLI.
- Current PR: resolve it with `gh pr view --json url`, then use the script.
- Local branch: identify the remote default branch, compute its merge base with `HEAD`, and review that range.
- Uncommitted changes: review in place. Do not attempt to put uncommitted state in a worktree.

Read the target repository's applicable `AGENTS.md`, `CONTRIBUTING.md`, README, and local conventions before judging the change. Then read [rules/review-process.md](rules/review-process.md), [rules/lenses.md](rules/lenses.md) and [rules/severity.md](rules/severity.md), consulting the relevant sections of [rules/language-focus.md](rules/language-focus.md). Review a PR from a checkout made per [rules/worktree.md](rules/worktree.md), not from the diff alone: confirming or refuting a finding needs whole files, callers and the ability to run code. When Barbarian launched the review automatically, also read [rules/monitoring.md](rules/monitoring.md); its bundle is then the whole input, so a hypothesis that needs code outside it goes in the Unverified list.

## Review posture

1. Establish the goal and linked-ticket requirements before judging code.
2. Read every changed hunk. For a change over about 300 lines or 5 files, split it into coherent file groups and review them in parallel, one agent per group, each with the full process and lenses, then reconcile coverage.
3. For each file group, write down concrete failure hypotheses: at least one per applicable lens in [rules/lenses.md](rules/lenses.md), plus code-level ones (correctness, failure cleanup, security boundaries, concurrency, event-loop or hot-path cost, compatibility). Investigate each until it is confirmed or refuted by the code, a caller, or a run. Uncertainty means investigate. It does not mean drop the hypothesis.
4. Report confirmed problems. A hypothesis you could neither confirm nor refute goes in the Unverified list of your review output with what you checked, never into an inline comment or a posted review body.
5. Check tests, docs, and whether the solution is simpler than it needs to be.
6. Check existing GitHub review discussion before posting. Never repeat a problem someone already raised.
7. Report only problems introduced by the change or made materially worse by it, which includes moved code whose consequences the change alters. Do not turn the review into a backlog of unrelated pre-existing issues.
8. Run the narrowest relevant tests when practical. State exactly what ran and what could not run.
9. Before calling a review clean, check recall. If the change is over about 300 lines and you have no findings, run one more pass over the largest file groups with only the lenses, the user's journey first. A large change with no findings is more often a shallow review than clean code.

Default to one pass. If the user asks for deep, thorough, multipass, release, or cross-model review, use the available cross-model review workflow and union only independently verified findings.

## Findings

Order findings by severity: Critical, High, Medium, Low, Nit. Every finding needs a precise file and diff line, a concrete failure mode, the conditions that trigger it, and the simplest viable fix. Apply [the severity rubric](rules/severity.md) by user impact; do not lower severity merely because confidence is weak. Investigate until it is verified; a suspicion you cannot settle goes in the Unverified list, not into a finding. Avoid praise, style-only noise, vague suggestions, speculative warnings, and test-coverage complaints without a concrete uncovered failure mode.

For a GitHub PR, batch confirmed inline findings into one review following [rules/github-comments.md](rules/github-comments.md). A clean review updates Barbarian only and posts nothing to GitHub. Do not post anything for a read-only local review.

After a tracked PR review, report the result to Barbarian:

```bash
printf '%s\n' '{"repository":"owner/repo","number":123,"headSha":"abc...","discussionWatermark":"<value captured in review context>","findings":2,"summary":"two blocking correctness issues"}' \
  | node scripts/report-result.mjs
```

If Barbarian is offline, finish the review and say the durable status update could not be recorded; do not treat that as a review failure.
When Barbarian launched the review automatically, do not call this integration; the dispatcher records the result from `BARBARIAN_RESULT`.

## Output

```text
## CB1 Review: <scope> — <N> findings

Intent: <goal, linked ticket, and whether the change meets it>
Tests: <commands and result, or why not run>
Coverage: <file groups reviewed, lenses applied, hypotheses investigated>

1. <title> — <severity>
   <path>:<line>
   Problem: <specific failure>
   Fix: <specific simpler correction>

Unverified: <hypotheses you could neither confirm nor refute, with what you checked; omit when empty>
```

When there are no findings, say what was checked, what tests ran, and any remaining coverage gap. A clean review is a valid result once the recall check in step 9 has run.
