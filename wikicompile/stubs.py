"""Generate stub pages for frequently-referenced but unresolved wikilink targets."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from openai import OpenAI

from .compiler import slugify
from .lint import lint_wiki
from .llm import DEFAULT_MODEL
from .search import upsert_page as fts_upsert
from .state import State, StubRecord


STUB_SYSTEM_PROMPT = """You are a research librarian writing a brief stub article for a personal wiki.

A "stub" defines a term that other articles reference but don't yet cover directly.
You will be given:
  - The term itself
  - Titles of articles that currently link to it (context about how it's used)

Produce a concise stub that:
- Defines the term in 2-4 sentences (be accurate; if you are unsure, hedge appropriately)
- Identifies 1-3 topical categories (lowercase-kebab-case)
- Lists 2-5 related terms that likely deserve their own articles

You MUST respond with a single JSON object and nothing else:
{
  "title": string,
  "categories": [string, ...],
  "definition": string,
  "related_terms": [string, ...]
}
"""


@dataclass
class StubResult:
    term: str
    page_key: str
    status: str    # "created" | "exists" | "error"
    message: str = ""


def _client() -> OpenAI:
    return OpenAI()


def _generate_stub(
    client: OpenAI,
    term: str,
    referencing_titles: list[str],
    model: str,
) -> dict:
    user_msg = (
        f"Term: {term}\n\n"
        f"Referenced by these articles:\n"
        + "\n".join(f"- {t}" for t in referencing_titles[:10])
        + "\n\nProduce the stub JSON now."
    )
    resp = client.chat.completions.create(
        model=model,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": STUB_SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
        ],
    )
    return json.loads(resp.choices[0].message.content or "{}")


def _render_stub(term: str, data: dict, referencing_titles: list[str]) -> str:
    title = data.get("title", term)
    cats = ", ".join(f"[[categories/{c}|{c}]]" for c in data.get("categories", [])) or "_uncategorized_"
    definition = data.get("definition", "")
    related = "\n".join(f"- [[{t}]]" for t in data.get("related_terms", [])) or "_none yet_"
    refs = "\n".join(f"- {t}" for t in referencing_titles[:10]) or "_none_"
    return (
        f"# {title}\n\n"
        f"> **Stub:** auto-generated from dangling wikilinks. Refine or expand as you add raw sources.\n\n"
        f"**Categories:** {cats}\n\n"
        f"## Definition\n{definition}\n\n"
        f"## Referenced by\n{refs}\n\n"
        f"## Related\n{related}\n"
    )


def generate_stubs(
    root: Path,
    state: State,
    *,
    min_refs: int = 2,
    limit: int = 10,
    model: str | None = None,
) -> list[StubResult]:
    """Create stub pages for top dangling wikilink targets. Mutates state + writes files."""
    model = model or DEFAULT_MODEL
    report = lint_wiki(root, state)

    # Term -> list of referring page_keys, ordered by frequency (highest first).
    ref_counts: dict[str, list[str]] = {}
    for page_rel, target in report.dangling:
        ref_counts.setdefault(target, []).append(page_rel)

    # Rank terms by reference count, keep those meeting min_refs.
    ranked = sorted(ref_counts.items(), key=lambda kv: -len(kv[1]))
    ranked = [(t, refs) for t, refs in ranked if len(refs) >= min_refs][:limit]

    if not ranked:
        return []

    # Build a title lookup for the referring pages.
    wiki = root / "wiki"
    title_by_page_key: dict[str, str] = {
        rec.summary_page.removesuffix(".md"): rec.title for rec in state.sources.values()
    }

    client = _client()
    results: list[StubResult] = []

    for term, referring_page_keys in ranked:
        page_key = f"pages/{slugify(term)}"
        if page_key in state.stubs or any(
            rec.summary_page.removesuffix(".md") == page_key for rec in state.sources.values()
        ):
            results.append(StubResult(term, page_key, "exists"))
            continue

        titles = [title_by_page_key.get(pk, pk) for pk in referring_page_keys]
        try:
            data = _generate_stub(client, term, titles, model)
        except Exception as exc:  # noqa: BLE001
            results.append(StubResult(term, page_key, "error", str(exc)))
            continue

        body = _render_stub(term, data, titles)
        page_abs = wiki / f"{page_key}.md"
        page_abs.parent.mkdir(parents=True, exist_ok=True)
        page_abs.write_text(body)

        state.stubs[page_key] = StubRecord(
            term=term,
            page=f"{page_key}.md",
            title=data.get("title", term),
            referenced_by=list(referring_page_keys),
        )

        fts_upsert(
            root,
            page_key=page_key,
            title=data.get("title", term),
            categories=data.get("categories", []),
            body=body,
        )

        results.append(StubResult(term, page_key, "created"))

    return results
