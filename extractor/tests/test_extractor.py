"""Tests for tfh-extractor using dynamically generated OSTEP-style PDFs and Markdown."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import pymupdf

from tfh_extractor.cli import extract_file


def _build_sample_ostep_pdf(path: Path) -> None:
    doc = pymupdf.open()
    pages = [
        (
            "Virtualization",
            "Operating Systems handle CPU virtualization by creating the illusion of many virtual CPUs.",
        ),
        (
            "Limited Direct Execution",
            "To execute programs efficiently, the OS uses Limited Direct Execution (LDE). "
            "User mode restricts privileged operations while kernel mode grants full hardware access.\n\n"
            "A trap instruction transfers control from user space to the kernel trap handler via the trap table.",
        ),
        (
            "CPU Scheduling",
            "Scheduling policies decide which ready process runs next. FIFO and SJF optimize turnaround time, "
            "whereas Round Robin optimizes response time.\n\n"
            "Multi-Level Feedback Queue (MLFQ) adapts priorities based on observed CPU and I/O behavior.",
        ),
        (
            "Paging and TLB",
            "Paging divides virtual and physical memory into fixed-size pages and page frames.\n\n"
            "The Translation Lookaside Buffer (TLB) caches recent virtual-to-physical translations to avoid extra memory lookups.",
        ),
    ]
    for heading, body in pages:
        page = doc.new_page()
        page.insert_text((72, 72), heading, fontsize=18)
        page.insert_text((72, 110), body, fontsize=11)

    doc.set_toc(
        [
            [1, "Virtualization", 1],
            [2, "Limited Direct Execution", 2],
            [2, "CPU Scheduling", 3],
            [2, "Paging and TLB", 4],
        ]
    )
    doc.save(path)
    doc.close()


class ExtractorTests(unittest.TestCase):
    def test_pdf_extraction_with_toc_and_page_ranges(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "ostep_sample.pdf"
            _build_sample_ostep_pdf(pdf_path)

            bundle = extract_file(pdf_path, domain_area="operating_systems", title="OSTEP Sample", max_chars=500)
            data = bundle.to_dict()

            self.assertEqual(data["schema_version"], 1)
            self.assertEqual(data["document"]["title"], "OSTEP Sample")
            self.assertEqual(data["document"]["domain_area"], "operating_systems")
            self.assertEqual(data["document"]["total_pages"], 4)
            self.assertTrue(data["document"]["id"].startswith("doc_"))
            self.assertEqual(len(data["toc"]), 4)

            chunks = data["chunks"]
            self.assertGreaterEqual(len(chunks), 4)
            refs = [c["section_ref"] for c in chunks]
            self.assertIn("Virtualization > Limited Direct Execution", refs)
            self.assertIn("Virtualization > CPU Scheduling", refs)
            self.assertIn("Virtualization > Paging and TLB", refs)

            lde_chunk = next(c for c in chunks if "Limited Direct Execution" in c["section_ref"])
            self.assertEqual(lde_chunk["page_start"], 2)
            self.assertEqual(lde_chunk["page_end"], 2)
            self.assertIn("trap handler", lde_chunk["content"])

    def test_markdown_extraction_and_cli_stdout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            md_path = Path(tmp) / "csapp_notes.md"
            md_path.write_text(
                "# Memory Hierarchy\n\n"
                "## SRAM vs DRAM\n\n"
                "SRAM is faster and used for CPU caches. DRAM is denser and used for main memory.\n\n"
                "## Cache Locality\n\n"
                "Temporal locality and spatial locality explain why caches accelerate programs.\n",
                encoding="utf-8",
            )

            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "tfh_extractor.cli",
                    str(md_path),
                    "--domain",
                    "computer_architecture",
                    "--max-chars",
                    "400",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            parsed = json.loads(proc.stdout)
            self.assertEqual(parsed["document"]["title"], "Memory Hierarchy")
            self.assertEqual(parsed["document"]["domain_area"], "computer_architecture")
            self.assertGreaterEqual(len(parsed["chunks"]), 2)
            self.assertEqual(parsed["chunks"][0]["heading_path"], ["Memory Hierarchy", "SRAM vs DRAM"])

    def test_pdf_without_toc_infers_headings(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "no_toc.pdf"
            doc = pymupdf.open()
            p1 = doc.new_page()
            p1.insert_text((72, 72), "Introduction to Locks", fontsize=18)
            p1.insert_text((72, 110), "Mutex locks enforce mutual exclusion in critical sections.", fontsize=10)
            p2 = doc.new_page()
            p2.insert_text((72, 72), "Condition Variables", fontsize=18)
            p2.insert_text((72, 110), "Threads wait on condition variables until signaled.", fontsize=10)
            doc.save(pdf_path)
            doc.close()

            bundle = extract_file(pdf_path, domain_area="operating_systems")
            self.assertEqual(len(bundle.toc), 2)
            self.assertEqual(bundle.toc[0].title, "Introduction to Locks")
            self.assertEqual(bundle.toc[1].title, "Condition Variables")
            self.assertEqual(len(bundle.chunks), 2)

    def test_pdf_image_only_page_emits_warning(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "image_page.pdf"
            doc = pymupdf.open()
            p1 = doc.new_page()
            p1.insert_text((72, 72), "Readable page one with enough text content.", fontsize=11)
            p2 = doc.new_page()
            pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 20, 20), False)
            p2.insert_image(pymupdf.Rect(50, 50, 150, 150), pixmap=pix)
            doc.save(pdf_path)
            doc.close()

            bundle = extract_file(pdf_path, domain_area="operating_systems")
            self.assertTrue(any("Page 2 contains image(s)" in w for w in bundle.document.warnings))

    def test_oversized_paragraph_splitting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            md_path = Path(tmp) / "long.md"
            long_para = " ".join(["concurrency"] * 80)  # ~960 chars
            md_path.write_text(f"# Concurrency\n\n## Locks\n\n{long_para}\n", encoding="utf-8")

            bundle = extract_file(md_path, domain_area="operating_systems", max_chars=250)
            self.assertGreaterEqual(len(bundle.chunks), 4)
            for chunk in bundle.chunks:
                self.assertLessEqual(chunk.char_count, 250)

    def test_cli_out_file_and_error_cases(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            md_path = tmp_path / "sample.md"
            out_path = tmp_path / "out.json"
            bin_path = tmp_path / "bad.bin"
            md_path.write_text("# Title\n\n## Section\n\nBody text here.\n", encoding="utf-8")
            bin_path.write_bytes(b"\x00\x01\x02")

            ok_proc = subprocess.run(
                [sys.executable, "-m", "tfh_extractor.cli", str(md_path), "--domain", "os", "--out", str(out_path)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok_proc.returncode, 0, msg=ok_proc.stderr)
            self.assertEqual(ok_proc.stdout, "")
            self.assertEqual(json.loads(out_path.read_text(encoding="utf-8"))["schema_version"], 1)

            for bad_args in [
                [str(tmp_path / "missing.pdf"), "--domain", "os"],
                [str(bin_path), "--domain", "os"],
                [str(md_path), "--domain", "os", "--max-chars", "50"],
            ]:
                err_proc = subprocess.run(
                    [sys.executable, "-m", "tfh_extractor.cli", *bad_args],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(err_proc.returncode, 1)
                self.assertIn("tfh-extract error:", err_proc.stderr)

    def test_pdf_page_range_extraction(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "ostep_range.pdf"
            _build_sample_ostep_pdf(pdf_path)

            bundle = extract_file(pdf_path, domain_area="operating_systems", page_range=(2, 3))
            self.assertEqual(len(bundle.chunks), 2)
            self.assertEqual(bundle.chunks[0].page_start, 2)
            self.assertEqual(bundle.chunks[0].page_end, 2)
            self.assertEqual(bundle.chunks[0].section_ref, "Virtualization > Limited Direct Execution")
            self.assertEqual(bundle.chunks[1].page_start, 3)
            self.assertEqual(bundle.chunks[1].section_ref, "Virtualization > CPU Scheduling")

            ok_proc = subprocess.run(
                [sys.executable, "-m", "tfh_extractor.cli", str(pdf_path), "--domain", "operating_systems", "--pages", "2-3"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok_proc.returncode, 0, msg=ok_proc.stderr)
            cli_data = json.loads(ok_proc.stdout)
            self.assertEqual(len(cli_data["chunks"]), 2)
            self.assertEqual(cli_data["chunks"][0]["page_start"], 2)

            for bad_range in ["5-2", "0-2", "1-99", "abc"]:
                bad_proc = subprocess.run(
                    [sys.executable, "-m", "tfh_extractor.cli", str(pdf_path), "--domain", "operating_systems", "--pages", bad_range],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(bad_proc.returncode, 1)
                self.assertIn("tfh-extract error:", bad_proc.stderr)

    def test_pdf_toc_chapter_splits_numbered_subsections(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "ostep_subsec.pdf"
            doc = pymupdf.open()
            p1 = doc.new_page()
            p1.insert_text(
                (72, 72),
                "19 Paging: Faster Translations (TLBs)\n\n"
                "Chapter overview before numbered subsections.\n\n"
                "19.1 TLB Basic Algorithm\n"
                "The hardware extracts VPN and checks the TLB cache first.\n"
                "A hit yields the PFN immediately.\n\n"
                "Contents ........... 12.\n"
                "This sentence starts normally and ends with a period.\n",
                fontsize=11,
            )
            p2 = doc.new_page()
            p2.insert_text(
                (72, 72),
                "19.2 Handling TLB Misses\n"
                "On a TLB miss the OS or hardware page table walker loads the PTE.\n"
                "19.2.1 Software Managed TLB\n"
                "MIPS raises a trap and runs the OS miss handler.\n",
                fontsize=11,
            )
            doc.set_toc([[1, "19 Paging: Faster Translations (TLBs)", 1]])
            doc.save(pdf_path)
            doc.close()

            bundle = extract_file(pdf_path, domain_area="operating_systems", title="OSTEP Ch 19")
            refs = [c.section_ref for c in bundle.chunks]
            self.assertIn("19 Paging: Faster Translations (TLBs)", refs)
            self.assertIn("19 Paging: Faster Translations (TLBs) > 19.1 TLB Basic Algorithm", refs)
            self.assertIn("19 Paging: Faster Translations (TLBs) > 19.2 Handling TLB Misses", refs)
            self.assertIn(
                "19 Paging: Faster Translations (TLBs) > 19.2 Handling TLB Misses > 19.2.1 Software Managed TLB",
                refs,
            )
            sub1 = next(c for c in bundle.chunks if "19.1 TLB Basic Algorithm" in c.section_ref)
            self.assertEqual(sub1.page_start, 1)
            self.assertEqual(sub1.page_end, 1)
            self.assertNotIn("19.2 Handling TLB Misses", sub1.content)
            sub21 = next(c for c in bundle.chunks if "19.2.1 Software Managed TLB" in c.section_ref)
            self.assertEqual(sub21.page_start, 2)
            self.assertEqual(sub21.page_end, 2)
            self.assertEqual(
                sub21.heading_path,
                [
                    "19 Paging: Faster Translations (TLBs)",
                    "19.2 Handling TLB Misses",
                    "19.2.1 Software Managed TLB",
                ],
            )


if __name__ == "__main__":
    unittest.main()
