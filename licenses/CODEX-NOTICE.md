# OpenAI Codex apply_patch grammar

`server/src/translate/responsesToMessagesPatchGrammar.ts` (and `providers/claude/src/services/responsesPatchGrammar.ts`)
reproduce the unmodified base grammar from `openai/codex`, commit `a956835d020762cb2b570053af06f643a11c0ecc`,
`codex-rs/core/assets/tools/apply_patch.lark`, and the optional environment-ID substitution from
`apply_patch_spec.rs` at that commit. The surrounding TypeScript recognizer and adapter are new code in this
repository, not the Codex patch parser or executor.

The upstream grammar is licensed under the [Apache License 2.0](codex-APACHE-2.0.txt). Upstream notice:

> OpenAI Codex
> Copyright 2025 OpenAI

No endorsement by OpenAI is implied.
