# Development Roadmap

## Slice 1 — Core Unix Engine, Python Extractor, CLI & MCP (Done)
- `extractor/`: `uv` + `pymupdf` structural PDF/Markdown chunker with TOC and page-range provenance.
- `src/core/`: pure graph invariants (DAG cycle guard, canonical keys), 3-dimensional mastery (`comprehension`, `retention`, `transfer`), calibration gap, Career Skill Radar, bottleneck prioritization.
- `src/store/`: `node:sqlite` WAL storage with append-only `attempts` log.
- `src/llm/`: pluggable Ollama local + OpenAI-compatible HTTP + `FakeLlmProvider` with automatic JSON repair.
- `src/engine/`, `src/bridge/`, `src/cli/`, `src/mcp/`, `.github/workflows/ci.yml`.

## Slice 2 — Ingestion Polish & FSRS-6 Spaced Repetition (Done)
1. `docs(repo): add TDD workflow, commit convention, and slice roadmap`
2. `feat(extractor,ingest): add page-range selection, front-matter skip, and title normalization`
3. `feat(fsrs): port dependency-free FSRS-6 scheduler to pure core`
4. `feat(roadmap): prioritize FSRS-6 due reviews in roadmap and diagnostics`
5. `feat(cli,mcp): show FSRS interval previews in study and expose due-reviews tool`

## Slice 3 — Lightweight Local Visualization (`tfh serve`) (Done)
1. `feat(web): add native HTTP JSON API server over SQLite store`
2. `feat(web): build zero-framework hexagonal radar, interactive graph, and diagnostics UI`
3. `feat(cli): add tfh serve command and update docs for local visualizer`

## Slice 4 — Multi-Book Graph (OSTEP <-> CSAPP) & Ollama Ergonomics (Done)
1. `feat(llm,cli): add --no-think reasoning control for Ollama batch ingestion`
2. `feat(graph,cli,mcp): add multi-book cross-link curation and OSTEP-CSAPP workflow`
3. `feat(cli): add multi-line answer input and $EDITOR support in tfh study`

## Slice 5 — Learning Algorithm Hardening (Done)
1. `feat(fsrs,mastery): gate FSRS scheduling by AI evidence and link retention to FSRS retrievability`
2. `feat(core,cli,mcp): add adaptive study mode selection (--mode auto)`
3. `feat(store,study): persist missing_concepts and target unresolved gaps with relevant chunks`

## Slice 6 — Goal-Driven Curriculum & LearnHarness UX (Done)
1. `feat(study,mastery): capture pre-feedback confidence and add blind practice mode (--blind)`
2. `feat(engine,cli,mcp): add DAG prerequisite diagnostic probe (tfh probe)`
3. `feat(engine,cli): add goal-to-curriculum roadmap generator (tfh goals plan)`

## Slice 7 — Engine Fluency, Scale, Extractor Subsections & Thin-Consumer Hygiene (Done)
1. `feat(core,engine): integrate hesitant-recall latency into mastery/roadmap and move graph view to engine`
2. `feat(extractor,ingest,cli): detect numbered subsections, add resumable ingest with progress, and enrich cross-book/CLI evidence`
3. `refactor(cli): extract graph and study command handlers to keep CLI modular`

## Slice 8 — Guided Teacher, Customization, Bridge Richness & Coding Challenges (Done)
1. `feat(engine,cli): add guided step-by-step teacher (tfh teach) and /ask side-chat in study`
2. `feat(prompts,bridge): add user prompt overrides (.tfh/prompts/), LearnHarness aliases merge, and Anki/Flashcard export`
3. `feat(study,cli): add executable coding challenges (tfh study --code)`
