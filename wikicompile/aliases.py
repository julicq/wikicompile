"""Infer aliases mapping dangling wikilink targets to existing canonical pages."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from openai import OpenAI

import re

from .lint import lint_wiki
from .llm import DEFAULT_MODEL
from .qa import build_catalog
from .search import search as fts_search
from .state import State


BACKFILL_SYSTEM_PROMPT = """Given an article's title, categories, and abstract, list the short
names, acronyms, and common phrasings by which OTHER articles would reference THIS article.

CRITICAL rules:
- Only emit aliases for concepts THIS article INTRODUCES or is PRIMARILY ABOUT.
- If the article merely MENTIONS a concept that has its own dedicated article, do NOT alias it here.
  A survey that discusses BM25/DPR/RAG should NOT claim any of those as aliases — each has its
  own page. A survey may have few or zero good aliases; that's fine.
- ALWAYS include the bare acronym by itself if one exists (e.g., "RAG", "DPR", "BM25", "ColBERT").
  Do NOT only emit parenthetical forms like "retrieval-augmented generation (RAG)".
- Prefer returning fewer, high-precision aliases over many ambiguous ones.

Respond with JSON: {"aliases": [<string>, ...]}. Return an empty list if nothing fits.
"""


_EDGE_PUNCT = re.compile(r"^[^\w-]+|[^\w-]+$")


def _normalize_for_match(s: str) -> str:
    """Lowercase, strip leading/trailing punctuation from tokens, preserve internal hyphens.

    "Self-RAG: Learning..." -> "self-rag learning ..."  (hyphen kept)
    "ColBERT: Efficient..." -> "colbert efficient ..."  (colon stripped)
    """
    tokens = s.lower().split()
    return " ".join(filter(None, (_EDGE_PUNCT.sub("", t) for t in tokens)))


def _title_contains_alias(title: str, alias: str) -> bool:
    """True if the normalized title contains the alias as a contiguous run of whole words."""
    t = _normalize_for_match(title)
    a = _normalize_for_match(alias)
    if not a:
        return False
    # Word-boundary: the match must be surrounded by spaces or string edges.
    padded = f" {t} "
    return f" {a} " in padded


def _fts_claims_page(root: Path, alias: str, page_key: str) -> bool:
    """True if page_key is the top FTS hit for `alias`."""
    hits = fts_search(root, alias, limit=1)
    if not hits:
        return True  # no FTS evidence; don't block the LLM's judgment
    return hits[0].page == page_key


ALIAS_SYSTEM_PROMPT = """You are helping de-duplicate wiki links.

You will be given:
  - A catalog of existing articles (page_key, title, categories)
  - A list of dangling wikilink targets (short terms/phrases that don't resolve)

For each dangling target, decide whether it refers to an existing article. If yes,
return the canonical page_key. If the target names a distinct concept that is NOT
covered by any existing article, return null.

Be strict: only map a target to an article if the article is genuinely ABOUT that
concept. Do not map "BM25" to a paper that merely uses BM25 as a baseline.
Do not map "RAG" to a specific RAG-paper unless that paper IS the canonical
introduction to RAG.

Respond with a single JSON object:
{ "mappings": { "<dangling-target>": "<page_key-or-null>", ... } }
"""


@dataclass
class AliasResult:
    mapped: dict[str, str]   # dangling_target -> page_key
    unmapped: list[str]      # targets the LLM decided don't match any article


def _client() -> OpenAI:
    return OpenAI()


def _score_claim(entry, alias: str) -> float:
    """Score how strongly `entry` is the canonical page for `alias`."""
    alias_n = _normalize_for_match(alias)
    score = 0.0
    if _title_contains_alias(entry.title, alias):
        score += 100.0
    # Count occurrences in abstract (normalized), weighted by alias specificity.
    abstract_n = _normalize_for_match(entry.abstract)
    if alias_n:
        score += abstract_n.count(alias_n) * 10.0
        # Also reward longer, more-specific aliases existing in the abstract.
        score += max(0, (len(alias_n.split()) - 1)) * 5.0
    return score


def backfill_aliases(
    root: Path,
    state: State,
    *,
    model: str | None = None,
    only_uncovered: bool = False,
) -> dict[str, list[str]]:
    """Ask the LLM to emit aliases for each real page, resolving conflicts after collection."""
    model = model or DEFAULT_MODEL
    client = _client()

    covered_pages = set(state.aliases.values())
    catalog = build_catalog(root, state)
    catalog_by_page = {e.page: e for e in catalog}
    sibling_titles = [e.title for e in catalog if not e.is_stub]

    # Phase 1: collect raw proposals from each page.
    proposals: dict[str, list[tuple[str, str]]] = {}  # alias_norm -> [(page, original_alias), ...]
    for entry in catalog:
        if entry.is_stub:
            continue
        if only_uncovered and entry.page in covered_pages:
            continue
        others = "\n".join(f"- {t}" for t in sibling_titles if t != entry.title)
        user_msg = (
            f"Title: {entry.title}\n"
            f"Categories: {', '.join(entry.categories) or '(none)'}\n"
            f"Abstract: {entry.abstract}\n\n"
            f"Other articles exist for these concepts — DO NOT claim their aliases:\n{others}\n\n"
            "Produce the aliases JSON now."
        )
        try:
            resp = client.chat.completions.create(
                model=model,
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": BACKFILL_SYSTEM_PROMPT},
                    {"role": "user", "content": user_msg},
                ],
            )
            data = json.loads(resp.choices[0].message.content or "{}")
        except Exception:
            continue
        new = [a.strip() for a in data.get("aliases", []) if isinstance(a, str) and a.strip()]
        for alias in new:
            norm = alias.lower()
            if _normalize_for_match(alias) == _normalize_for_match(entry.title):
                continue
            proposals.setdefault(norm, []).append((entry.page, alias))

    # Phase 2: resolve conflicts by picking the highest-scoring claimant.
    added: dict[str, list[str]] = {}
    for norm, claims in proposals.items():
        if norm in state.aliases:
            continue
        winner_page: str | None = None
        if len(claims) == 1:
            winner_page, original = claims[0]
        else:
            # Multiple pages want this alias. Score each and pick the best.
            scored = [
                (_score_claim(catalog_by_page[page], alias), page, alias)
                for page, alias in claims
            ]
            scored.sort(reverse=True, key=lambda x: x[0])
            # Require a clear winner (top score strictly greater than second).
            if scored[0][0] > scored[1][0]:
                _, winner_page, original = scored[0]
            else:
                continue  # ambiguous — skip rather than route wrong
        # Don't route if another page's TITLE contains this alias (title beats scoring).
        hijacked = any(
            other.page != winner_page and not other.is_stub
            and _title_contains_alias(other.title, original)
            for other in catalog
        )
        if hijacked:
            continue
        state.aliases[norm] = winner_page
        added.setdefault(winner_page, []).append(original)
    return added


def infer_aliases(root: Path, state: State, *, model: str | None = None, min_refs: int = 1) -> AliasResult:
    """Ask the LLM to map dangling wikilink targets to existing canonical pages."""
    model = model or DEFAULT_MODEL
    report = lint_wiki(root, state)

    ref_counts: dict[str, int] = {}
    for _page, target in report.dangling:
        ref_counts[target] = ref_counts.get(target, 0) + 1
    targets = sorted(
        (t for t, c in ref_counts.items() if c >= min_refs),
        key=lambda t: -ref_counts[t],
    )
    if not targets:
        return AliasResult(mapped={}, unmapped=[])

    catalog = [
        {
            "page_key": e.page,
            "title": e.title,
            "categories": e.categories,
            "abstract": e.abstract,
            **({"stub": True} if e.is_stub else {}),
        }
        for e in build_catalog(root, state)
    ]

    client = _client()
    user_msg = (
        f"Catalog ({len(catalog)} articles):\n{json.dumps(catalog, indent=2)}\n\n"
        f"Dangling targets ({len(targets)}):\n{json.dumps(targets)}\n\n"
        "Return the mappings JSON."
    )
    resp = client.chat.completions.create(
        model=model,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": ALIAS_SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
        ],
    )
    data = json.loads(resp.choices[0].message.content or "{}")
    raw_mappings = data.get("mappings", {})

    valid_keys = {e["page_key"] for e in catalog}
    mapped: dict[str, str] = {}
    unmapped: list[str] = []
    for target, page_key in raw_mappings.items():
        if page_key and isinstance(page_key, str) and page_key in valid_keys:
            mapped[target] = page_key
            state.aliases[target.lower()] = page_key
        else:
            unmapped.append(target)
    return AliasResult(mapped=mapped, unmapped=unmapped)
