#!/usr/bin/env python3
"""Reusable Lernwortschatz extractor for Linie 1 Beruf B1 (Kurs- und Übungsbuch).

Usage:
    uv run --with pymupdf python3 scripts/extract_kapitel.py 1 [pdf_path]
"""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path

LERNWORTSCHATZ_PAGES = {
    1: 22,
    2: 46,
    3: 74,
    4: 98,
    5: 126,
    6: 150,
    7: 178,
    8: 202,
}

DEFAULT_PDF = Path(
    "/home/antigravity/.gemini/jetski/brain/v1/default/"
    "jetski_remote_agents_3p_devbox/66f768d5-c637-4e91-a57c-6194bfb4a2ba/"
    "scratch/textbook/kursbuch.pdf"
)

COMBINING_STRESS_MARKS = {0x0323, 0x0331, 0x0332}


def strip_stress_marks(text: str) -> tuple[str, list[str]]:
    """Strip Klett stress dots/macrons while preserving ä/ö/ü/ß."""
    stressed_tokens: list[str] = []
    nfd = unicodedata.normalize("NFD", text)
    cleaned_chars: list[str] = []
    for i, ch in enumerate(nfd):
        if ord(ch) in COMBINING_STRESS_MARKS:
            # Record approximate stressed base vowel (for optional UI hint)
            j = i - 1
            while j >= 0 and unicodedata.combining(nfd[j]):
                j -= 1
            if j >= 0:
                stressed_tokens.append(nfd[j])
            continue
        cleaned_chars.append(ch)
    cleaned = unicodedata.normalize("NFC", "".join(cleaned_chars))
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned, stressed_tokens


def extract_chapter(chapter_num: int, pdf_path: Path) -> dict:
    if chapter_num not in LERNWORTSCHATZ_PAGES:
        raise ValueError(f"Chapter must be in 1..8, got {chapter_num}")

    import pymupdf

    doc = pymupdf.open(str(pdf_path))
    lw_page = LERNWORTSCHATZ_PAGES[chapter_num]
    md_page = lw_page + 1

    raw_lw = doc[lw_page - 1].get_text("text")
    raw_md = doc[md_page - 1].get_text("text")

    sections: list[dict] = []
    current_section: dict | None = None
    total_entries = 0

    for raw_line in raw_lw.splitlines():
        line = raw_line.strip()
        if not line or line in {str(lw_page), "Lernwortschatz"}:
            continue
        clean_line, stressed = strip_stress_marks(line)
        if re.match(r"^\d+\s+", clean_line):
            current_section = {
                "title": clean_line,
                "entries": [],
            }
            sections.append(current_section)
            continue
        if current_section is None:
            current_section = {"title": "General", "entries": []}
            sections.append(current_section)
        current_section["entries"].append(
            {
                "raw": line,
                "clean": clean_line,
                "stressMarks": stressed,
            }
        )
        total_entries += 1

    clean_md, _ = strip_stress_marks(raw_md)
    return {
        "chapter": chapter_num,
        "lernwortschatzPage": lw_page,
        "meinDeutschPage": md_page,
        "totalEntries": total_entries,
        "sections": sections,
        "meinDeutschPreview": clean_md[:2000],
    }


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: extract_kapitel.py <chapter_1_to_8> [pdf_path]", file=sys.stderr)
        return 1
    chapter = int(sys.argv[1])
    pdf_path = Path(sys.argv[2]) if len(sys.argv) >= 3 else DEFAULT_PDF
    if not pdf_path.exists():
        print(f"PDF not found: {pdf_path}", file=sys.stderr)
        return 1
    result = extract_chapter(chapter, pdf_path)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
