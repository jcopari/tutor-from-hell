"""Shared data models and text chunking utilities for tfh-extractor."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
import hashlib
import math
from pathlib import Path
import re
from typing import Any


SCHEMA_VERSION = 1


@dataclass(slots=True)
class TocEntry:
    level: int
    title: str
    page: int


@dataclass(slots=True)
class DocumentPayload:
    id: str
    title: str
    file_path: str
    checksum: str
    domain_area: str
    total_pages: int
    extracted_at: str
    warnings: list[str] = field(default_factory=list)


@dataclass(slots=True)
class ChunkPayload:
    id: str
    chunk_index: int
    section_ref: str
    heading_path: list[str]
    page_start: int
    page_end: int
    content: str
    char_count: int
    token_estimate: int


@dataclass(slots=True)
class ExtractedDocumentBundle:
    schema_version: int
    document: DocumentPayload
    toc: list[TocEntry]
    chunks: list[ChunkPayload]

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "document": asdict(self.document),
            "toc": [asdict(item) for item in self.toc],
            "chunks": [asdict(item) for item in self.chunks],
        }


def compute_sha256(file_path: Path) -> str:
    """Compute SHA-256 hex digest of a file."""
    digest = hashlib.sha256()
    with file_path.open("rb") as handle:
        for block in iter(lambda: handle.read(65536), b""):
            digest.update(block)
    return digest.hexdigest()


def make_document_id(checksum: str) -> str:
    """Build deterministic document identifier from file checksum."""
    return f"doc_{checksum[:12]}"


def make_chunk_id(doc_id: str, chunk_index: int) -> str:
    """Build deterministic chunk identifier within a document."""
    return f"{doc_id}_c{chunk_index:04d}"


def utc_now_iso() -> str:
    """Return current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).isoformat()


def estimate_tokens(text: str) -> int:
    """Approximate token count from character length."""
    if not text:
        return 0
    return math.ceil(len(text) / 4)


def normalize_text(text: str) -> str:
    """Normalize line endings and collapse excessive blank lines while keeping structure."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = [line.rstrip() for line in normalized.split("\n")]
    collapsed: list[str] = []
    blank_run = 0
    for line in lines:
        if line == "":
            blank_run += 1
            if blank_run <= 2:
                collapsed.append("")
        else:
            blank_run = 0
            collapsed.append(line)
    return "\n".join(collapsed).strip()


def split_paragraphs_bounded(text: str, max_chars: int) -> list[str]:
    """Split text cleanly along paragraph boundaries up to max_chars."""
    clean = normalize_text(text)
    if not clean:
        return []
    if len(clean) <= max_chars:
        return [clean]

    paragraphs = [p.strip() for p in re.split(r"\n{2,}", clean) if p.strip()]
    parts: list[str] = []
    current: list[str] = []
    current_len = 0

    for para in paragraphs:
        # Handle a single unusually long paragraph by splitting on lines or hard chunks.
        if len(para) > max_chars:
            if current:
                parts.append("\n\n".join(current))
                current = []
                current_len = 0
            for sub in _split_long_paragraph(para, max_chars):
                parts.append(sub)
            continue

        added_len = len(para) + (2 if current else 0)
        if current and current_len + added_len > max_chars:
            parts.append("\n\n".join(current))
            current = [para]
            current_len = len(para)
        else:
            current.append(para)
            current_len += added_len

    if current:
        parts.append("\n\n".join(current))
    return parts


def _split_long_paragraph(para: str, max_chars: int) -> list[str]:
    """Split an oversized paragraph on sentence/line boundaries or fixed slices."""
    lines = para.split("\n")
    if len(lines) > 1:
        parts: list[str] = []
        buf: list[str] = []
        buf_len = 0
        for line in lines:
            if len(line) > max_chars:
                if buf:
                    parts.append("\n".join(buf))
                    buf = []
                    buf_len = 0
                for start in range(0, len(line), max_chars):
                    parts.append(line[start : start + max_chars].strip())
                continue
            added = len(line) + (1 if buf else 0)
            if buf and buf_len + added > max_chars:
                parts.append("\n".join(buf))
                buf = [line]
                buf_len = len(line)
            else:
                buf.append(line)
                buf_len += added
        if buf:
            parts.append("\n".join(buf))
        return [p for p in parts if p]

    return [para[i : i + max_chars].strip() for i in range(0, len(para), max_chars) if para[i : i + max_chars].strip()]
