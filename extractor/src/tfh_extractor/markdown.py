"""Markdown and plain-text structural extractor matching the PDF JSON contract."""

from __future__ import annotations

from pathlib import Path
import re

from .models import (
    SCHEMA_VERSION,
    ChunkPayload,
    DocumentPayload,
    ExtractedDocumentBundle,
    TocEntry,
    compute_sha256,
    estimate_tokens,
    make_chunk_id,
    make_document_id,
    normalize_text,
    split_paragraphs_bounded,
    utc_now_iso,
)

HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")


def extract_markdown(
    file_path: Path,
    domain_area: str,
    title: str | None = None,
    max_chars: int = 6000,
) -> ExtractedDocumentBundle:
    """Extract heading hierarchy and bounded chunks from a Markdown or text file."""
    resolved = file_path.resolve()
    checksum = compute_sha256(resolved)
    doc_id = make_document_id(checksum)
    raw = resolved.read_text(encoding="utf-8")
    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")

    lines = normalized.split("\n")
    doc_title = (title or "").strip()
    if not doc_title:
        for line in lines:
            match = HEADING_RE.match(line)
            if match and len(match.group(1)) == 1:
                doc_title = match.group(2).strip()
                break
        if not doc_title:
            doc_title = resolved.stem

    toc: list[TocEntry] = []
    sections: list[tuple[str, list[str], int, int, list[str]]] = []
    stack: list[tuple[int, str]] = []
    current_lines: list[str] = []
    section_start_line = 1

    def flush_section(end_line: int) -> None:
        # Avoid emitting a chunk that contains only a heading with no body content.
        body_lines = current_lines[1:] if current_lines and HEADING_RE.match(current_lines[0]) else current_lines
        if not any(line.strip() for line in body_lines):
            return
        text = normalize_text("\n".join(current_lines))
        if not text:
            return
        path = [item[1] for item in stack] if stack else [doc_title]
        sections.append((" > ".join(path), path, section_start_line, max(section_start_line, end_line), [text]))

    for line_idx, line in enumerate(lines, start=1):
        match = HEADING_RE.match(line)
        if match:
            flush_section(line_idx - 1)
            level = len(match.group(1))
            heading_title = match.group(2).strip()
            while stack and stack[-1][0] >= level:
                stack.pop()
            stack.append((level, heading_title))
            toc.append(TocEntry(level=level, title=heading_title, page=line_idx))
            current_lines = [line]
            section_start_line = line_idx
        else:
            current_lines.append(line)

    flush_section(len(lines))

    chunks: list[ChunkPayload] = []
    chunk_idx = 0
    for section_ref, heading_path, line_start, line_end, texts in sections:
        combined = normalize_text("\n\n".join(texts))
        for piece in split_paragraphs_bounded(combined, max_chars=max_chars):
            chunks.append(
                ChunkPayload(
                    id=make_chunk_id(doc_id, chunk_idx),
                    chunk_index=chunk_idx,
                    section_ref=section_ref,
                    heading_path=heading_path,
                    page_start=line_start,
                    page_end=line_end,
                    content=piece,
                    char_count=len(piece),
                    token_estimate=estimate_tokens(piece),
                )
            )
            chunk_idx += 1

    warnings: list[str] = []
    if not chunks:
        warnings.append("No extractable text chunks found in document.")

    document = DocumentPayload(
        id=doc_id,
        title=doc_title,
        file_path=str(resolved),
        checksum=checksum,
        domain_area=domain_area,
        total_pages=max(1, len(lines)),
        extracted_at=utc_now_iso(),
        warnings=warnings,
    )
    return ExtractedDocumentBundle(
        schema_version=SCHEMA_VERSION,
        document=document,
        toc=toc,
        chunks=chunks,
    )
