---
name: clone-refactor
description: Detect C/C++ Type 1/2 clone candidates with the reference detector thresholds, assess a refactor, stage a bounded patch, and require explicit human application.
---

# 克隆检测与重构

Use the unified `web` profile. The plugin ports the reference clone-detection-agent's Type 1/2 pipeline (token identity, strict identifier/literal normalization, similarity thresholds) and its conservative refactor-assessment rules. It does not run the reference agent's embedding/V0 model, execution worktrees, build validation, or PR delivery.

1. Run `clone_scan` on a narrow relative scope. Each candidate has a `type` and `basis`:
   - `Type1` / `exact-tokens`: the whole function has the same token sequence (comments/layout ignored; the function's own name may differ).
   - `Type2` / `consistent-rename` or `blind-rename`: the implementation is identical after consistent (or arbitrary) identifier, type-keyword and literal normalization — lexically confirmed.
   - `Type2` / `similarity`: not lexically confirmed; passes the reference similarity thresholds (token/trigram Jaccard, sequence ratio, structure, combined score). Treat as a weaker candidate.
   Functions with context-sensitive macros (`__LINE__`, `__FILE__`, …) are never classified lexically. All results are **candidates**, not proof of equivalence. Report counts, `clusters` (groups of three or more), and truncation.
2. For a candidate ID, run `clone_inspect` to read both complete functions, then `clone_suggest` for token-level differences, `parameterCandidates`, risks, and a heuristic `preliminaryConclusion`. Give your own Chinese conclusion per candidate: 推荐重构 / 需要人工确认 / 不推荐重构; for recommended items give the minimal safe strategy, risks, and verification advice. If context is missing (call sites, macros, build configuration), say what is missing; do not invent a patch.
3. `clone_stage` accepts 1–4 exact `{path,oldText,newText}` replacements, limited to the two candidate files and detected function spans. To extract a shared helper, replace one complete candidate function with the helper plus its rewritten function, then rewrite the other to call it. The tool saves a draft without changing source and reports a `syntaxCheck` (clang `-fsyntax-only` with includes blanked, before vs after). That is a smoke signal, **not** a build; `verification` stays `not-run`. If `errorsIncreased` is true, inspect the diff before continuing.
4. Call `clone_review` for the full diff, files, and `reviewSha`. Only when the user explicitly requests application, call `clone_apply` with that fingerprint. DSH asks for one-time approval; rejected or unavailable approval leaves source untouched; approved application re-checks source and draft hashes.
5. After application, run the project's real formatter, build, and tests, rescan, and report failures. Do not commit, push, or create a PR unless separately requested.

The scanner is lexical and may miss templates, macro-generated functions, and constructors outside clang-assisted inspection. A matching token sequence cannot justify an automatic rewrite.
