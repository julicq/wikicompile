"""SQLite FTS5 index over compiled wiki pages."""
from __future__ import annotations

import re
import sqlite3
from dataclasses import dataclass
from pathlib import Path

from .state import State


DB_PATH = ".wikicompile/fts.db"


@dataclass
class Hit:
    page: str      # page key, e.g. "pages/foo"
    title: str
    score: float   # BM25, lower is better


def _connect(root: Path) -> sqlite3.Connection:
    p = root / DB_PATH
    p.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(p)
    conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS pages USING fts5(
            page UNINDEXED,
            title,
            categories,
            body,
            tokenize = 'porter unicode61'
        )
        """
    )
    return conn


def upsert_page(root: Path, page_key: str, title: str, categories: list[str], body: str) -> None:
    conn = _connect(root)
    try:
        conn.execute("DELETE FROM pages WHERE page = ?", (page_key,))
        conn.execute(
            "INSERT INTO pages (page, title, categories, body) VALUES (?, ?, ?, ?)",
            (page_key, title, " ".join(categories), body),
        )
        conn.commit()
    finally:
        conn.close()


def delete_page(root: Path, page_key: str) -> None:
    conn = _connect(root)
    try:
        conn.execute("DELETE FROM pages WHERE page = ?", (page_key,))
        conn.commit()
    finally:
        conn.close()


def reindex(root: Path, state: State) -> int:
    """Rebuild the FTS index from scratch using current wiki/ contents. Returns row count."""
    wiki = root / "wiki"
    conn = _connect(root)
    try:
        conn.execute("DELETE FROM pages")
        count = 0
        for rec in state.sources.values():
            page_path = wiki / rec.summary_page
            if not page_path.exists():
                continue
            body = page_path.read_text(encoding="utf-8", errors="replace")
            conn.execute(
                "INSERT INTO pages (page, title, categories, body) VALUES (?, ?, ?, ?)",
                (rec.summary_page.removesuffix(".md"), rec.title, " ".join(rec.categories), body),
            )
            count += 1
        conn.commit()
        return count
    finally:
        conn.close()


# FTS5 tokens outside [a-zA-Z0-9_] need special handling. We strip them from the
# user query and quote each word individually to survive unusual punctuation.
_WORD_RE = re.compile(r"[A-Za-z0-9]+")


def _build_match_expr(query: str) -> str:
    words = _WORD_RE.findall(query)
    if not words:
        return ""
    # Use OR between terms so any match counts; BM25 ranks by coverage.
    quoted = [f'"{w}"' for w in words if len(w) > 1]
    return " OR ".join(quoted)


def search(root: Path, query: str, limit: int = 20) -> list[Hit]:
    expr = _build_match_expr(query)
    if not expr:
        return []
    conn = _connect(root)
    try:
        rows = conn.execute(
            "SELECT page, title, bm25(pages) AS score FROM pages WHERE pages MATCH ? ORDER BY score LIMIT ?",
            (expr, limit),
        ).fetchall()
        return [Hit(page=p, title=t, score=s) for p, t, s in rows]
    except sqlite3.OperationalError:
        return []
    finally:
        conn.close()
