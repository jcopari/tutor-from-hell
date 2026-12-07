# tutor-from-hell (`tfh`)

Decoupled Unix study and knowledge-graph engine combining a Python PDF/Markdown structural extractor, a SQLite knowledge graph and attempt ledger, scientific study modes with strict AI rubric evaluation, local Ollama (or OpenAI-compatible API) support, a LearnHarness bridge, and a stdio MCP server for Antigravity and Cursor.

## Stack

- **TypeScript + Node.js (>=24, native type stripping + `node:sqlite`)** — zero npm runtime dependencies.
- **Python (`uv` + `pymupdf`)** — standalone `tfh-extract` pipeline emitting TOC- and page-anchored JSON chunks.
- **SQLite (`TFH_DB_PATH`, default `.tfh/tutor.db`)** — append-only `attempts` log, typed `topic_relations` DAG, `career_goals`, and `chunks`.
- **LLM Providers:** Local **Ollama** (`http://127.0.0.1:11434`) by default, or any **OpenAI-compatible endpoint** via `TFH_PROVIDER=openai-compat`, `TFH_API_BASE`, `TFH_API_KEY`, `TFH_MODEL`.

## Setup

```sh
uv sync --project extractor
npm run tfh -- init
npm run tfh -- health
```

## OSTEP Quickstart

```sh
# 1. Ingest a PDF chapter (or page range, skipping Contents/Preface) into SQLite using Ollama
# Pass --no-think (or TFH_NO_THINK=1) to disable reasoning tokens on local reasoning models (e.g. qwen3)
# Add --resume when continuing a large book chunk-by-chunk (shows live [i/N] progress on stderr)
npm run tfh -- ingest ./ostep.pdf --domain operating_systems --pages 22-41 --skip-front-matter --no-think --title "OSTEP Cap 1"
npm run tfh -- ingest ./ostep.pdf --domain operating_systems --resume --no-think

# (Optional) Skeleton-only ingestion without LLM calls:
npm run tfh -- ingest ./ostep-cpu-mechanisms.pdf --domain operating_systems --no-llm

# (Optional) Generate a starter roadmap for ANY goal before ingesting books:
npm run tfh -- goals plan "Master Compiler Design" --no-think

# 2. See what to study next (topological prerequisites + gaps + hesitant recall fluency + FSRS-6 due reviews)
npm run tfh -- roadmap
npm run tfh -- roadmap --doc <doc_id>
npm run tfh -- roadmap --due

# (Optional) Probe prerequisite readiness before tackling an advanced topic:
npm run tfh -- probe <topic_id>

# (Optional) Guided one-step-at-a-time teacher with immediate confusion repair & /ask side-chat:
npm run tfh -- teach <topic_id>
npm run tfh -- teach <topic_id> --plan

# 3. Run an interactive multi-line study session (adaptive --mode auto by default; --blind hides topic/source upfront;
#    supports mid-answer '/ask <question>' side-chat, '.' / 'END' / --delimiter, --editor / '/edit', or runnable --code exercises)
npm run tfh -- study
npm run tfh -- study --blind --mode practical_transfer --editor
npm run tfh -- study <topic_id> --code --lang c --editor

# 4. Inspect Career Skill Radar, bottlenecks, mode failure rates, and calibration alerts
npm run tfh -- stats

# 5. Open the lightweight local visualizer (Hexagonal Radar + Interactive Graph + Inspector)
npm run serve
```

## Inter-Book Linking & LearnHarness Bridge

```sh
# Suggest cross-book links (LLM or deterministic --no-llm), saved as 'suggested' until you approve
npm run tfh -- graph link <docA_id> <docB_id>
npm run tfh -- graph link <docA_id> <docB_id> --no-llm
npm run tfh -- graph review-links --cross-book
npm run tfh -- graph approve-link <relation_id>
npm run tfh -- graph approve-link --all

# Or add an explicit cross-book edge directly
npm run tfh -- graph add-link <source_topic_id> <target_topic_id> --type deepens --rationale "Hardware PTE walk"

# Export study notes as Markdown for LearnHarness, or Anki/JSON flashcards targeting weak gaps
npm run tfh -- export-learnharness --out ./lh-export
npm run tfh -- export-flashcards --out ./cards.tsv --format anki-tsv --weak-only

# Read-only import from LearnHarness data folder (merges matching topic aliases)
npm run tfh -- import-learnharness ~/.config/LearnHarness/data --domain operating_systems

# Customize tutor prompts globally (.tfh/prompts/shared.md) or per role (.tfh/prompts/<role>.md)
npm run tfh -- prompts list
```

## Antigravity / Cursor MCP Integration

Register `tutor-from-hell` in your MCP client config:

```json
{
  "mcpServers": {
    "tutor-from-hell": {
      "command": "node",
      "args": ["/home/jcopari-/Workspace/tutor-from-hell/src/mcp/server.ts"],
      "env": {
        "TFH_DB_PATH": "/home/jcopari-/Workspace/tutor-from-hell/.tfh/tutor.db"
      }
    }
  }
}
```

Exposed tools: `tfh_get_radar`, `tfh_get_roadmap`, `tfh_get_due_reviews`, `tfh_list_topics`, `tfh_get_topic_context`, `tfh_record_attempt`, `tfh_get_stats`, `tfh_list_pending_links`, `tfh_review_link`, `tfh_get_probe_plan`.

## Tests & CI

```sh
npm run test:all
npm run test:coverage
```

GitHub Actions runs `.github/workflows/ci.yml` on every push and pull request targeting `main`. To block merges on failing tests, enable **Require status checks to pass before merging** in your GitHub repository Branch Protection Rules for `main` and require the `Test (Python Extractor + Node Engine + CLI Smoke)` check.
