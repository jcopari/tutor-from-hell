# Agent Rules (`tutor-from-hell`)

Follow these rules in every session on this repository:

1. **TDD first:** Never write production code before writing a failing test and verifying it fails (`Red -> Green -> Refactor`).
2. **Node.js native TypeScript (`>=24`) with zero npm runtime dependencies:**
   - Use erasable TypeScript syntax only (`import type`, union types / `as const`, `.ts` extensions in relative imports).
   - Never use `enum`, `namespace`, or constructor parameter properties (`constructor(public x: ...)`).
3. **Respect module boundaries:**
   - `src/core/` must remain 100% pure (zero IO, zero `node:sqlite`, zero `fetch`, zero `child_process`).
   - Keep `extractor/` decoupled as a standalone `uv`-managed Python CLI emitting JSON.
4. **Atomic Conventional Commits:**
   - Stage and commit one logical sub-slice at a time (`<type>(<scope>): <summary>`), only when `npm run test:extractor` and `npm run test:coverage` pass with 0 failures.
   - Never run `git push` automatically; the human handles pushes.
