"""MCP server exposing the wiki as tools for external LLM clients."""
from __future__ import annotations

import os
from pathlib import Path

from mcp.server.fastmcp import FastMCP

from .search import search as fts_search
from .state import load_state


# Project directory resolved at startup via env var or CLI arg (see cli.py).
# Set WIKICOMPILE_PROJECT before starting the server.
def _project_root() -> Path:
    raw = os.environ.get("WIKICOMPILE_PROJECT")
    if not raw:
        raise RuntimeError(
            "WIKICOMPILE_PROJECT environment variable not set. "
            "Launch the server with `wikicompile serve -p /path/to/project`."
        )
    return Path(raw).resolve()


mcp = FastMCP("wikicompile")


@mcp.tool()
def search_wiki(query: str, limit: int = 10) -> list[dict]:
    """Full-text search over wiki pages using BM25 ranking.

    Returns a list of {page_key, title, score} sorted by relevance (highest first).
    Use this first to find relevant pages, then `get_page` to read their content.
    """
    root = _project_root()
    hits = fts_search(root, query, limit=limit)
    return [
        {"page_key": h.page, "title": h.title, "score": round(-h.score, 3)}
        for h in hits
    ]


@mcp.tool()
def get_page(page_key: str) -> str:
    """Read the full markdown content of a single wiki page.

    `page_key` is the value returned by `search_wiki` or `list_pages`,
    e.g. "pages/retrieval-augmented-generation". Do NOT include the .md suffix.
    """
    root = _project_root()
    # Reject traversal attempts; resolve and verify containment under wiki/.
    if "\\" in page_key or page_key.startswith("/") or ".." in page_key.split("/"):
        return f"ERROR: invalid page_key: {page_key}"
    wiki_root = (root / "wiki").resolve()
    page_path = (wiki_root / f"{page_key}.md").resolve()
    try:
        page_path.relative_to(wiki_root)
    except ValueError:
        return f"ERROR: invalid page_key: {page_key}"
    if not page_path.exists():
        return f"ERROR: page not found: {page_key}"
    return page_path.read_text(encoding="utf-8", errors="replace")


@mcp.tool()
def list_pages() -> list[dict]:
    """List all articles and stubs in the wiki.

    Returns {page_key, title, is_stub, categories}. Use `search_wiki` instead
    when you know what you're looking for — this is mainly for discovery.
    """
    root = _project_root()
    state = load_state(root)
    out: list[dict] = []
    for rec in state.sources.values():
        out.append({
            "page_key": rec.summary_page.removesuffix(".md"),
            "title": rec.title,
            "is_stub": False,
            "categories": rec.categories,
        })
    for key, stub in state.stubs.items():
        out.append({
            "page_key": key,
            "title": stub.title or stub.term,
            "is_stub": True,
            "categories": [],
        })
    return sorted(out, key=lambda e: e["title"].lower())


@mcp.tool()
def wiki_info() -> dict:
    """Describe the wiki: number of articles, stubs, categories, and aliases."""
    root = _project_root()
    state = load_state(root)
    return {
        "project": str(root),
        "articles": len(state.sources),
        "stubs": len(state.stubs),
        "categories": len(state.categories),
        "aliases": len(state.aliases),
    }


def run_stdio() -> None:
    """Run the MCP server over stdio (the default transport for Claude Code)."""
    mcp.run(transport="stdio")
