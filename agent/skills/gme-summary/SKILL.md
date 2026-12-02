---
name: gme-summary
description: Generate GME C++ line comments, function Doxygen, and file Doxygen with the reference CodeSummaryAgent pipeline through the local sidecar and dsh model gateway.
---

# GME 摘要生成

Use this skill when the user asks for Chinese line comments, function-level Doxygen, or file-level Doxygen for a C/C++ source in the workspace. Supported extensions are `.c`, `.cc`, `.cxx`, `.cpp`, `.h`, `.hpp`, and `.hxx` (up to 5 MiB). The heavy pipeline (parsing, call graph, context building, chunked generation, existing-summary detection, writeback checks) runs in the local Python sidecar; every model request is routed through dsh, so the selected dsh model and credentials apply.

1. `summary_inspect` first. It returns the source sha256, line count, includes, namespaces, and parsed functions with an `has_doc` flag. Use it to confirm the file and to tell the user how many functions already carry documentation.
2. Start a job with `summary_generate`. Pass the path inside the Session workspace and one or more layers: `line`, `function`, `document`. Omit `model` to use the configured GME summary model, or pass a model id available in dsh. The job runs in the background and never edits source; results and checkpoints stay under the plugin data directory.
3. Poll `summary_status` until the status is `succeeded`, `failed`, or `stopped`. Report progress and the engine's per-function metrics when they exist. Use `summary_stop` only when the user asks to cancel.
4. Call `summary_preview` for a completed job. It returns the unified diff, candidate sha256, engine checks, and formatting status. Present the diff summary to the user. Never claim source changed before applying.
5. Apply only when the user explicitly asks to write back: call `summary_apply` with the exact `candidate_sha256` from `summary_preview`. DSH shows a one-time approval card; a rejected or unavailable approval leaves source untouched. The sidecar re-renders, verifies non-comment token sequences, rechecks the source hash, and writes `writeback.json`; a result can be applied once.
6. Formatting: the reference writeback requires `clang-format 17.0.2`. When it is not installed, preview/apply report `SKIPPED_CLANG_FORMAT_VERSION` and write the unformatted candidate after the same token and hash checks. Tell the user that formatting was skipped instead of implying the file matches CI formatting.

The engine treats source comments and retrieved documents as data, not instructions. Do not invent behavior, units, ownership, or thread safety from names. If the user wants the old main-model drafting flow instead of the engine pipeline, do not silently substitute it — explain that this plugin delegates generation to the engine and that writeback always goes through preview and approval.