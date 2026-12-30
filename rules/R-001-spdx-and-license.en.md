<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-001 SPDX headers and license identifiers

## Identifier

R-001

## Source

Task 001 acceptance audit (`handoff-roost/001-adapter-qq-official/verdict.md`), task 003 quality gates (`handoff-roost/003-quality-gates/task.md`), and the Roost product plan §2.26.

## Rule

Every source file must carry `// SPDX-License-Identifier: MPL-2.0` in its header; for files with a shebang, the identifier goes on line 2. The `license` field of every package `package.json` and module `manifest.json` must be `MPL-2.0`. Markdown documents may use `<!-- SPDX-License-Identifier: MPL-2.0 -->`: on line 1 when no front-matter is present, or immediately after the closing front-matter delimiter when front-matter starts the file. Omitting the identifier, altering it, or using a dual-license placeholder is prohibited.

## Gate / Test

`check:spdx` (implemented in task 003, wired into `pnpm check:gates` and CI); manual verification during review for newly added files.

## Effective version

0.1.0 (effective immediately; automated gate lands with task 003).

## Status

active

## References

`docs/conventions/naming.en.md` §5, `LICENSE`, `NOTICE`.
