# Contributing to `tutor-from-hell`

## Engineering Principles

1. **Test-Driven Development (TDD) is mandatory** for all feature and bug-fix commits:
   - **Red:** write a failing test defining the desired behavior or reproducing the bug, and run the test suite to observe the failure.
   - **Green:** write the minimal, clean implementation needed to make the test pass.
   - **Refactor:** clean up duplication or naming while keeping every test green.
2. **Hexagonal / Unix boundaries:**
   - `src/core/` — pure domain types and algorithms (no filesystem, no SQLite, no LLM, no network).
   - `src/store/` — SQLite persistence adapter (`node:sqlite`).
   - `src/llm/` — pluggable `LlmProvider` implementations (Ollama, OpenAI-compatible, Fake).
   - `src/engine/` — orchestration (ingestion, study challenges/rubrics, diagnostics).
   - `src/bridge/` — LearnHarness read/export bridge.
   - `src/cli/` & `src/mcp/` — thin Unix CLI and stdio MCP interfaces.
   - `extractor/` — standalone Python PDF/Markdown structural chunker (`uv` + `pymupdf`).
3. **Zero npm runtime dependencies** and **erasable TypeScript only** (compatible with Node.js >=24 native type stripping: no `enum`, no `namespace`, no constructor parameter properties; always `import type` and explicit `.ts` relative imports).

## Commit Convention (Conventional Commits)

Format:

```text
<type>(<scope>): <imperative summary>
```

- **Types:** `feat`, `fix`, `refactor`, `test`, `docs`, `ci`, `chore`
- **Scopes:** `core`, `fsrs`, `store`, `extractor`, `ingest`, `study`, `roadmap`, `llm`, `cli`, `mcp`, `bridge`, `ci`, `repo`
- **Atomicity:** 1 logical slice/responsibility per commit. Never commit with failing tests.

## Local Checks & Merge Gate

Run before every commit:

```sh
npm run test:extractor
npm run test:coverage
```

Pull requests targeting `main` must pass the GitHub Actions workflow `.github/workflows/ci.yml` (`Test (Python Extractor + Node Engine + CLI Smoke)`).
