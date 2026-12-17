---
name: verify-change
description: Verify the current changes with an independent correctness review, independent regression tests and the project checks.
argument-hint: '[scope or review findings to verify]'
disable-model-invocation: true
---

Verify the changes of the current branch: everything that differs from `origin/main`, committed or not. If there is nothing,
verify the scope below.

Scope from the user: $ARGUMENTS

Changed files:

!`git status --short && git diff --name-status origin/main...HEAD`

You are the primary agent: you own production code, the final judgement and the report.

## 1. Scope

Read the diff and the requirements behind it. List the invariants from AGENTS.md that it can affect. If it affects none
(for example only wording in documents), skip step 2 and say so.

## 2. Independent analysis

Start `consistency-reviewer` and `test-engineer` in parallel, in one message. Give each the scope, the changed files and the
requirements or review notes. The reviewer cannot run git, so save the diff to a temporary file and pass its path.

- Do not tell either of them your own conclusion or what the other one found.
- Both work in the same checkout. Tell the reviewer to ignore uncommitted changes in `test/` that are not in the diff: they
  are the other agent's unfinished work, and reading them ends the independence.
- Only `test-engineer` may write or run anything in this step. You do not edit files or run tests until it is done.

## 3. Judgement

Check every finding against the code and the requirements before you accept it. Agents can be wrong, and agreement between
them is not proof. Sort the findings into confirmed, rejected (with the reason) and undefined business rule. For an
undefined rule, keep the documented behaviour. If AGENTS.md reserves the decision for a person, ask the user and do not
choose a default. Otherwise pick the simplest safe option and record it in DECISIONS.md as an agent proposal.

## 4. Fix

For a confirmed defect within the scope: failing test first, then the smallest fix. Have `test-engineer` write the test if it
has not. Report defects outside the scope without fixing them.

## 5. Checks

Run them one after another and keep the real output:

1. `pnpm check`
2. `pnpm test:mutation`
3. on a clean compose stack, `scripts/smoke-test.sh`, if the Dockerfile, compose file, configuration, migrations,
   topology, API or producer changed

## 6. Report

Affected invariants; confirmed findings; rejected findings with reasons; tests added and whether they failed before the fix;
commands with their actual results; remaining risks; open business questions. A failed or skipped check is listed as such.

## Never

Commit or push, bypass a git hook, weaken a quality gate or threshold, hide a failed check, change unrelated code, or add a
dependency to make a check pass.
