"""Extractors that turn various source formats into plain text for the LLM."""
from __future__ import annotations

from html.parser import HTMLParser
from pathlib import Path


SKIP_TAGS = {"script", "style", "noscript", "svg", "head"}
BLOCK_TAGS = {
    "p", "div", "section", "article", "header", "footer", "main", "aside",
    "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "br", "hr", "pre",
    "blockquote", "figure", "figcaption", "table",
}


class _HTMLToText(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._parts: list[str] = []
        self._title: str | None = None
        self._in_title = False

    def handle_starttag(self, tag: str, attrs) -> None:  # noqa: ARG002
        if tag in SKIP_TAGS:
            self._skip_depth += 1
            return
        if tag == "title":
            self._in_title = True
        if tag in BLOCK_TAGS:
            self._parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in SKIP_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
            return
        if tag == "title":
            self._in_title = False
        if tag in BLOCK_TAGS:
            self._parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_depth > 0:
            return
        if self._in_title and self._title is None:
            self._title = data.strip() or None
            return
        self._parts.append(data)

    def result(self) -> tuple[str | None, str]:
        raw = "".join(self._parts)
        # collapse excessive whitespace
        lines = [ln.strip() for ln in raw.splitlines()]
        cleaned: list[str] = []
        blank = False
        for ln in lines:
            if ln:
                cleaned.append(ln)
                blank = False
            elif not blank:
                cleaned.append("")
                blank = True
        return self._title, "\n".join(cleaned).strip()


def html_to_text(html: str) -> tuple[str | None, str]:
    """Return (page_title, plain_text) from raw HTML."""
    parser = _HTMLToText()
    parser.feed(html)
    parser.close()
    return parser.result()


def pdf_to_text(path: Path) -> tuple[str | None, str]:
    """Extract (title, text) from a PDF using pypdf. Returns (None, '') on failure."""
    try:
        from pypdf import PdfReader
    except ImportError:
        return None, ""
    try:
        reader = PdfReader(str(path))
    except Exception:
        return None, ""
    title = None
    try:
        if reader.metadata and reader.metadata.title:
            title = str(reader.metadata.title).strip() or None
    except Exception:
        title = None
    chunks: list[str] = []
    for i, page in enumerate(reader.pages):
        try:
            t = page.extract_text() or ""
        except Exception:
            t = ""
        if t.strip():
            chunks.append(t)
    return title, "\n\n".join(chunks).strip()


def read_any(path: Path) -> str | None:
    """Read a source file as plain text, dispatching on extension."""
    ext = path.suffix.lower()
    try:
        if ext in {".html", ".htm"}:
            raw = path.read_text(encoding="utf-8", errors="replace")
            title, body = html_to_text(raw)
            header = f"# {title}\n\n" if title else ""
            return header + body
        if ext == ".pdf":
            title, body = pdf_to_text(path)
            if not body:
                return None
            header = f"# {title}\n\n" if title else ""
            return header + body
        if ext in {".md", ".txt", ".markdown", ".rst", ".org"}:
            return path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return None
    return None
