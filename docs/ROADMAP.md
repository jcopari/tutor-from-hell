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

## Slice 6 — Goal-Driven Curriculum & LearnHarness UX (Planned)
- Pre-feedback metacognitive confidence rating before revealing AI evaluation.
- Blind practice (`tfh study --blind`) without revealing topic title upfront.
- DAG prerequisite diagnostic probe (`tfh probe <topic-id>`).
- Goal-to-curriculum skeleton generator (`tfh goals plan "<objective>"`) for domain-agnostic onboarding.
