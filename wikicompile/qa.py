"""Q&A over a compiled wiki: two-phase page selection + answer synthesis."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

from openai import OpenAI

from .llm import DEFAULT_MODEL
from .search import search as fts_search
from .state import State


PREFILTER_THRESHOLD = 40   # use FTS prefilter when catalog has more than this
PREFILTER_LIMIT = 25       # number of FTS hits to forward to the select step


@dataclass
class CatalogEntry:
    page: str          # "pages/foo" (no extension)
    title: str
    abstract: str
    categories: list[str]
    is_stub: bool = False


@dataclass
class Answer:
    text: str
    selected_pages: list[str]
    catalog_size: int


ABSTRACT_RE = re.compile(r"^## Abstract\n(.+?)(?=\n## |\Z)", re.DOTALL | re.MULTILINE)


def _extract_abstract(page_text: str) -> str:
    m = ABSTRACT_RE.search(page_text)
    if not m:
        # fallback: first non-empty paragraph after H1
        parts = [p.strip() for p in page_text.split("\n\n") if p.strip()]
        for p in parts[1:]:
            if not p.startswith("**") and not p.startswith("#"):
                return p[:400]
        return ""
    return m.group(1).strip()


def build_catalog(root: Path, state: State) -> list[CatalogEntry]:
    wiki = root / "wiki"
    entries: list[CatalogEntry] = []
    for rec in state.sources.values():
        page_rel = rec.summary_page
        page_path = wiki / page_rel
        if not page_path.exists():
            continue
        text = page_path.read_text(encoding="utf-8", errors="replace")
        entries.append(CatalogEntry(
            page=page_rel.removesuffix(".md"),
            title=rec.title,
            abstract=_extract_abstract(text),
            categories=rec.categories,
        ))
    for key, stub in state.stubs.items():
        page_path = wiki / stub.page
        if not page_path.exists():
            continue
        text = page_path.read_text(encoding="utf-8", errors="replace")
        # Pull the "Definition" section as the abstract for stubs.
        import re as _re
        m = _re.search(r"^## Definition\n(.+?)(?=\n## |\Z)", text, _re.DOTALL | _re.MULTILINE)
        abstract = (m.group(1).strip() if m else "")[:400]
        entries.append(CatalogEntry(
            page=key,
            title=stub.title or stub.term,
            abstract=abstract,
            categories=[],
            is_stub=True,
        ))
    return sorted(entries, key=lambda e: e.title.lower())


SELECT_SYSTEM = """You are a research assistant choosing which wiki articles to read.

Given a user question and a catalog of available articles (title, categories, abstract),
pick the small set of articles most likely to contain the answer. Prefer precision over recall:
3-6 articles is usually right. If nothing looks relevant, return an empty list.

Entries marked "stub": true are brief auto-generated definitions. Prefer full articles over
stubs when both would work; only pick a stub if no richer article covers the topic.

Respond with a single JSON object: {"pages": [<page_key>, ...], "reasoning": "<one sentence>"}
where each page_key is the exact value from the catalog's "page" field.
"""

ANSWER_SYSTEM = """You are answering a question using ONLY the provided wiki articles as source material.

Each source article has a page attribute, for example <article page="pages/bm25-ranking-explained">.
You cite an article by wrapping its EXACT page value in double square brackets.
Example citation: [[pages/bm25-ranking-explained]]

Guidelines:
- Ground every claim in the articles. Place a citation immediately after each claim.
- If the articles don't contain the answer, say so plainly — do not fabricate.
- Be concise but complete. Use markdown with headings if the answer has multiple parts.
- End with a "Sources" section listing each cited article on its own line.
"""


def _client() -> OpenAI:
    return OpenAI()


def _select_pages(client: OpenAI, question: str, catalog: list[CatalogEntry], model: str, max_pages: int) -> tuple[list[str], str]:
    catalog_json = json.dumps(
        [
            {
                "page": e.page,
                "title": e.title,
                "categories": e.categories,
                "abstract": e.abstract,
                **({"stub": True} if e.is_stub else {}),
            }
            for e in catalog
        ],
        indent=2,
    )
    user = (
        f"Question: {question}\n\n"
        f"Catalog ({len(catalog)} articles):\n{catalog_json}\n\n"
        f"Return up to {max_pages} page keys."
    )
    resp = client.chat.completions.create(
        model=model,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": SELECT_SYSTEM},
            {"role": "user", "content": user},
        ],
    )
    raw = (resp.choices[0].message.content or "").strip()
    data = json.loads(raw)
    pages = [p for p in data.get("pages", []) if isinstance(p, str)][:max_pages]
    reasoning = str(data.get("reasoning", "")).strip()
    return pages, reasoning


def _synthesize(client: OpenAI, question: str, pages_content: dict[str, str], model: str) -> str:
    bundles = "\n\n".join(
        f"<article page=\"{key}\">\n{body}\n</article>"
        for key, body in pages_content.items()
    )
    user = f"Question: {question}\n\nSource articles:\n{bundles}"
    resp = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": ANSWER_SYSTEM},
            {"role": "user", "content": user},
        ],
    )
    return (resp.choices[0].message.content or "").strip()


def ask(root: Path, state: State, question: str, *, model: str | None = None, max_pages: int = 6) -> Answer:
    model = model or DEFAULT_MODEL
    catalog = build_catalog(root, state)
    if not catalog:
        return Answer(text="Wiki is empty — compile some sources first.", selected_pages=[], catalog_size=0)

    # FTS prefilter for large wikis: narrow the catalog sent to the LLM.
    effective_catalog = catalog
    if len(catalog) > PREFILTER_THRESHOLD:
        hits = fts_search(root, question, limit=PREFILTER_LIMIT)
        if hits:
            hit_keys = {h.page for h in hits}
            effective_catalog = [e for e in catalog if e.page in hit_keys]

    client = _client()
    selected, _reasoning = _select_pages(client, question, effective_catalog, model, max_pages)

    wiki = root / "wiki"
    valid_keys = {e.page for e in catalog}
    selected = [s for s in selected if s in valid_keys]
    if not selected:
        return Answer(
            text="No articles in this wiki appear relevant to that question.",
            selected_pages=[],
            catalog_size=len(catalog),
        )

    pages_content: dict[str, str] = {}
    for key in selected:
        p = wiki / f"{key}.md"
        if p.exists():
            pages_content[key] = p.read_text(encoding="utf-8", errors="replace")

    answer_text = _synthesize(client, question, pages_content, model)
    return Answer(text=answer_text, selected_pages=selected, catalog_size=len(catalog))
