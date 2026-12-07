"""PDF structural extractor using PyMuPDF (fitz)."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from pathlib import Path
import re
from typing import Any

import pymupdf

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

NUMBERED_HEADING_RE = re.compile(
    r"^(?:Chapter\s+\d+[:.\s]+.+|\d+(?:\.\d+){0,2}\s+[A-Z][^\n]{2,100})$"
)
SUBSECTION_HEADING_RE = re.compile(r"^(\d+(?:\.\d+){1,2})\s+([A-Z][^\n]{2,90})$")
HEADING_NUMBER_PREFIX_RE = re.compile(r"^(\d+(?:\.\d+)*)\b")


@dataclass(slots=True)
class _SectionBlock:
    section_ref: str
    heading_path: list[str]
    page_start: int
    page_end: int
    texts: list[str]
    page_texts: list[tuple[int, str]] | None = None


def _is_numbered_subsection_line(line: str, parent_heading: str | None) -> tuple[str, int] | None:
    """Detect numbered textbook subheadings (e.g., 19.1 ..., 9.6.1 ...) and return (heading, dot_depth)."""
    stripped = re.sub(r"\s+", " ", line.strip())
    if not stripped or len(stripped) > 100 or ".." in stripped or stripped.endswith("."):
        return None
    if len(stripped.split()) > 14:
        return None
    match = SUBSECTION_HEADING_RE.match(stripped)
    if not match:
        return None
    num_prefix = match.group(1)
    if parent_heading:
        parent_match = HEADING_NUMBER_PREFIX_RE.match(parent_heading.strip())
        if parent_match and parent_match.group(1) == num_prefix:
            return None
    return stripped, num_prefix.count(".")


def extract_pdf(
    file_path: Path,
    domain_area: str,
    title: str | None = None,
    max_chars: int = 6000,
    page_range: tuple[int, int] | None = None,
) -> ExtractedDocumentBundle:
    """Extract TOC, page-anchored sections, and bounded chunks from a PDF."""
    resolved = file_path.resolve()
    checksum = compute_sha256(resolved)
    doc_id = make_document_id(checksum)
    warnings: list[str] = []

    with pymupdf.open(resolved) as doc:
        total_pages = len(doc)
        if total_pages == 0:
            raise ValueError(f"PDF has no pages: {resolved}")

        start_page = 1
        end_page = total_pages
        if page_range is not None:
            start_page, end_page = page_range
            if start_page < 1 or end_page > total_pages or start_page > end_page:
                raise ValueError(
                    f"Invalid page range {start_page}-{end_page} for PDF with {total_pages} page(s)."
                )

        metadata = doc.metadata or {}
        doc_title = (title or metadata.get("title") or resolved.stem).strip() or resolved.stem

        raw_toc = doc.get_toc(simple=True) or []
        all_toc_entries: list[TocEntry] = []
        for entry in raw_toc:
            if len(entry) >= 3:
                level, heading_title, page_num = int(entry[0]), str(entry[1]).strip(), int(entry[2])
                if heading_title and 1 <= page_num <= total_pages:
                    all_toc_entries.append(TocEntry(level=max(1, level), title=heading_title, page=page_num))

        page_texts: list[tuple[int, str]] = []
        for idx in range(start_page - 1, end_page):
            page = doc[idx]
            page_num = idx + 1
            text = normalize_text(page.get_text("text") or "")
            if len(text) < 20 and len(page.get_images(full=False)) > 0:
                warnings.append(
                    f"Page {page_num} contains image(s) with minimal extractable text (OCR not applied)."
                )
            page_texts.append((page_num, text))

        if all_toc_entries:
            raw_blocks = _group_pages_by_toc(page_texts, all_toc_entries, doc_title, start_page=start_page)
            blocks = _split_blocks_by_subsections(raw_blocks)
            toc_entries = [t for t in all_toc_entries if start_page <= t.page <= end_page]
        else:
            inferred_toc, blocks = _infer_sections_from_pages(doc, page_texts, doc_title)
            toc_entries = inferred_toc

    chunks: list[ChunkPayload] = []
    chunk_idx = 0
    for block in blocks:
        combined = normalize_text("\n\n".join(t for t in block.texts if t))
        if not combined:
            continue
        for piece in split_paragraphs_bounded(combined, max_chars=max_chars):
            chunks.append(
                ChunkPayload(
                    id=make_chunk_id(doc_id, chunk_idx),
                    chunk_index=chunk_idx,
                    section_ref=block.section_ref,
                    heading_path=list(block.heading_path),
                    page_start=block.page_start,
                    page_end=block.page_end,
                    content=piece,
                    char_count=len(piece),
                    token_estimate=estimate_tokens(piece),
                )
            )
            chunk_idx += 1

    if not chunks:
        warnings.append("No extractable text chunks found in PDF.")

    document = DocumentPayload(
        id=doc_id,
        title=doc_title,
        file_path=str(resolved),
        checksum=checksum,
        domain_area=domain_area,
        total_pages=total_pages,
        extracted_at=utc_now_iso(),
        warnings=warnings,
    )
    return ExtractedDocumentBundle(
        schema_version=SCHEMA_VERSION,
        document=document,
        toc=toc_entries,
        chunks=chunks,
    )


def _group_pages_by_toc(
    page_texts: list[tuple[int, str]],
    toc_entries: list[TocEntry],
    doc_title: str,
    start_page: int = 1,
) -> list[_SectionBlock]:
    """Group page texts under embedded TOC hierarchy."""
    # Sort TOC entries by page, preserving document order on ties.
    ordered_toc = sorted(enumerate(toc_entries), key=lambda item: (item[1].page, item[0]))
    entries_by_page: dict[int, list[TocEntry]] = {}
    stack: list[TocEntry] = []

    for _, entry in ordered_toc:
        if entry.page < start_page:
            while stack and stack[-1].level >= entry.level:
                stack.pop()
            stack.append(entry)
        else:
            entries_by_page.setdefault(entry.page, []).append(entry)

    blocks: list[_SectionBlock] = []
    current_block: _SectionBlock | None = None

    def current_path() -> list[str]:
        if not stack:
            return [doc_title]
        return [item.title for item in stack]

    for page_num, text in page_texts:
        page_headings = entries_by_page.get(page_num, [])
        if page_headings:
            for entry in page_headings:
                while stack and stack[-1].level >= entry.level:
                    stack.pop()
                stack.append(entry)
            path = current_path()
            ref = " > ".join(path)
            if current_block is not None and current_block.texts:
                blocks.append(current_block)
            current_block = _SectionBlock(
                section_ref=ref,
                heading_path=path,
                page_start=page_num,
                page_end=page_num,
                texts=[text] if text else [],
                page_texts=[(page_num, text)] if text else [],
            )
        else:
            if current_block is None:
                path = current_path()
                current_block = _SectionBlock(
                    section_ref=" > ".join(path),
                    heading_path=path,
                    page_start=page_num,
                    page_end=page_num,
                    texts=[],
                    page_texts=[],
                )
            current_block.page_end = page_num
            if text:
                current_block.texts.append(text)
                if current_block.page_texts is not None:
                    current_block.page_texts.append((page_num, text))

    if current_block is not None and current_block.texts:
        blocks.append(current_block)
    return blocks


def _split_blocks_by_subsections(blocks: list[_SectionBlock]) -> list[_SectionBlock]:
    """Refine chapter-level TOC blocks using numbered subheadings detected in page text."""
    refined: list[_SectionBlock] = []
    for block in blocks:
        page_items = block.page_texts
        if not page_items:
            refined.append(block)
            continue

        base_path = list(block.heading_path)
        parent_heading = base_path[-1] if base_path else None
        sub_stack: list[tuple[int, str]] = []
        active_path = list(base_path)
        seg_lines: list[str] = []
        seg_page_start: int | None = None
        seg_page_end: int | None = None

        def flush_segment() -> None:
            nonlocal seg_lines, seg_page_start, seg_page_end
            body = "\n".join(seg_lines).strip()
            if body and seg_page_start is not None and seg_page_end is not None:
                refined.append(
                    _SectionBlock(
                        section_ref=" > ".join(active_path),
                        heading_path=list(active_path),
                        page_start=seg_page_start,
                        page_end=seg_page_end,
                        texts=[body],
                    )
                )
            seg_lines = []
            seg_page_start = None
            seg_page_end = None

        for page_num, text in page_items:
            for line in text.split("\n"):
                sub = _is_numbered_subsection_line(line, parent_heading)
                if sub is not None:
                    heading_title, dot_depth = sub
                    flush_segment()
                    while sub_stack and sub_stack[-1][0] >= dot_depth:
                        sub_stack.pop()
                    sub_stack.append((dot_depth, heading_title))
                    active_path = [*base_path, *(item[1] for item in sub_stack)]
                    seg_page_start = page_num
                    seg_page_end = page_num
                    seg_lines.append(heading_title)
                else:
                    if seg_page_start is None:
                        seg_page_start = page_num
                    seg_page_end = page_num
                    seg_lines.append(line)

        flush_segment()
    return refined


def _infer_sections_from_pages(
    doc: Any,
    page_texts: list[tuple[int, str]],
    doc_title: str,
) -> tuple[list[TocEntry], list[_SectionBlock]]:
    """Fallback section detection using font-size distribution and numbered heading patterns."""
    body_size = _estimate_body_font_size(doc)
    inferred_toc: list[TocEntry] = []
    blocks: list[_SectionBlock] = []
    current_heading = doc_title
    current_texts: list[str] = []
    page_start = page_texts[0][0] if page_texts else 1
    page_end = page_start

    for idx, (page_num, text) in enumerate(page_texts):
        heading = _detect_page_heading(doc[idx], body_size, text)
        if heading and heading != current_heading:
            if current_texts:
                blocks.append(
                    _SectionBlock(
                        section_ref=current_heading,
                        heading_path=[current_heading],
                        page_start=page_start,
                        page_end=page_end,
                        texts=current_texts,
                    )
                )
            inferred_toc.append(TocEntry(level=1, title=heading, page=page_num))
            current_heading = heading
            current_texts = [text] if text else []
            page_start = page_num
            page_end = page_num
        else:
            page_end = page_num
            if text:
                current_texts.append(text)

    if current_texts:
        blocks.append(
            _SectionBlock(
                section_ref=current_heading,
                heading_path=[current_heading],
                page_start=page_start,
                page_end=page_end,
                texts=current_texts,
            )
        )
    return inferred_toc, blocks


def _estimate_body_font_size(doc: Any) -> float:
    """Estimate dominant body font size from first few pages."""
    counts: Counter[float] = Counter()
    sample_pages = min(len(doc), 5)
    for idx in range(sample_pages):
        data = doc[idx].get_text("dict")
        for block in data.get("blocks", []):
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    span_text = str(span.get("text", "")).strip()
                    if span_text:
                        size = round(float(span.get("size", 0.0)), 1)
                        if size > 0:
                            counts[size] += len(span_text)
    if not counts:
        return 10.0
    return counts.most_common(1)[0][0]


def _detect_page_heading(page: Any, body_size: float, plain_text: str) -> str | None:
    """Detect a prominent top-level heading on a page when TOC metadata is absent."""
    data = page.get_text("dict")
    for block in data.get("blocks", []):
        for line in block.get("lines", []):
            spans = line.get("spans", [])
            line_text = "".join(str(s.get("text", "")) for s in spans).strip()
            if not line_text or len(line_text) > 120:
                continue
            max_span_size = max((float(s.get("size", 0.0)) for s in spans), default=0.0)
            if max_span_size >= body_size * 1.25 and any(ch.isalpha() for ch in line_text):
                return re.sub(r"\s+", " ", line_text)

    for line in plain_text.split("\n")[:6]:
        candidate = line.strip()
        if NUMBERED_HEADING_RE.match(candidate):
            return candidate
    return None
