"""CLI entrypoint for tfh-extract."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from .markdown import extract_markdown
from .models import ExtractedDocumentBundle
from .pdf import extract_pdf


SUPPORTED_TEXT_SUFFIXES = {".md", ".markdown", ".txt"}


def parse_page_range(spec: str) -> tuple[int, int]:
    """Parse a 1-based inclusive page range ('N' or 'A-B')."""
    cleaned = spec.strip()
    if not cleaned:
        raise ValueError("Page range cannot be empty.")
    if "-" in cleaned:
        parts = cleaned.split("-", 1)
        try:
            start = int(parts[0].strip())
            end = int(parts[1].strip())
        except ValueError as exc:
            raise ValueError(f"Invalid page range '{spec}'. Expected 'start-end' or 'page'.") from exc
    else:
        try:
            start = end = int(cleaned)
        except ValueError as exc:
            raise ValueError(f"Invalid page range '{spec}'. Expected 'start-end' or 'page'.") from exc

    if start < 1 or end < 1 or start > end:
        raise ValueError(f"Invalid page range '{spec}'. Pages must satisfy 1 <= start <= end.")
    return (start, end)


def extract_file(
    file_path: Path,
    domain_area: str,
    title: str | None = None,
    max_chars: int = 6000,
    page_range: tuple[int, int] | None = None,
) -> ExtractedDocumentBundle:
    """Dispatch extraction by file signature/extension."""
    if not file_path.exists() or not file_path.is_file():
        raise FileNotFoundError(f"Input file does not exist: {file_path}")
    if max_chars < 200:
        raise ValueError("--max-chars must be at least 200")

    suffix = file_path.suffix.lower()
    with file_path.open("rb") as handle:
        header = handle.read(5)

    if header == b"%PDF-" or suffix == ".pdf":
        return extract_pdf(
            file_path,
            domain_area=domain_area,
            title=title,
            max_chars=max_chars,
            page_range=page_range,
        )
    if suffix in SUPPORTED_TEXT_SUFFIXES:
        return extract_markdown(file_path, domain_area=domain_area, title=title, max_chars=max_chars)

    raise ValueError(
        f"Unsupported file type '{file_path.name}'. Supported formats: PDF (.pdf) and Markdown/text (.md, .txt)."
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="tfh-extract",
        description="Extract structural TOC and page-anchored chunks from PDF or Markdown documents as JSON.",
    )
    parser.add_argument("file_path", type=Path, help="Path to the input PDF, Markdown, or text file")
    parser.add_argument("--domain", required=True, help="Target domain area (e.g. operating_systems)")
    parser.add_argument("--title", default=None, help="Optional document title override")
    parser.add_argument(
        "--pages",
        default=None,
        help="Optional 1-based inclusive page range for PDFs (e.g. '22-41' or '24')",
    )
    parser.add_argument(
        "--max-chars",
        type=int,
        default=6000,
        help="Maximum character length per extracted chunk (default: 6000)",
    )
    parser.add_argument("--out", type=Path, default=None, help="Optional output file path (defaults to stdout)")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        page_range = parse_page_range(args.pages) if args.pages else None
        bundle = extract_file(
            file_path=args.file_path,
            domain_area=args.domain,
            title=args.title,
            max_chars=args.max_chars,
            page_range=page_range,
        )
        payload = json.dumps(bundle.to_dict(), ensure_ascii=False, indent=2)
        if args.out is not None:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(payload + "\n", encoding="utf-8")
        else:
            sys.stdout.write(payload + "\n")
        return 0
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"tfh-extract error: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
