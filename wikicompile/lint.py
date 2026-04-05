"""Link-integrity checks over a compiled wiki."""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from .compiler import slugify
from .state import State


WIKILINK_RE = re.compile(r"\[\[([^\]|]+)(?:\|[^\]]*)?\]\]")


@dataclass
class LintReport:
    dangling: list[tuple[str, str]]      # (page_rel_path, target)
    orphan_pages: list[str]              # pages with no incoming links
    inbound_counts: dict[str, int]       # page_rel_path -> inbound link count
    related_candidates: list[str]        # frequent dangling targets worth turning into pages


def _resolve(target: str, page_keys: set[str], aliases: dict[str, str]) -> str | None:
    """Return the canonical page_key a wikilink target resolves to, or None."""
    t = target.strip().removesuffix(".md")
    if t in page_keys:
        return t
    mapped = aliases.get(t.lower())
    if mapped and mapped in page_keys:
        return mapped
    candidate = f"pages/{slugify(t)}"
    if candidate in page_keys:
        return candidate
    return None


def lint_wiki(root: Path, state: State) -> LintReport:
    wiki = root / "wiki"
    page_keys: set[str] = set()  # "pages/foo" form, no extension
    for rec in state.sources.values():
        page_keys.add(rec.summary_page.removesuffix(".md"))
    # Include auto-generated stubs.
    for stub in state.stubs.values():
        page_keys.add(stub.page.removesuffix(".md"))
    # Also register category pages as valid targets.
    for cat in state.categories:
        page_keys.add(f"categories/{cat}")

    dangling: list[tuple[str, str]] = []
    inbound: dict[str, int] = {k: 0 for k in page_keys}
    target_hits: dict[str, int] = {}

    md_files = list(wiki.rglob("*.md"))
    for md in md_files:
        rel = str(md.relative_to(wiki)).removesuffix(".md")
        text = md.read_text(encoding="utf-8", errors="replace")
        for m in WIKILINK_RE.finditer(text):
            raw_target = m.group(1).strip().removesuffix(".md")
            target_hits[raw_target] = target_hits.get(raw_target, 0) + 1
            resolved = _resolve(raw_target, page_keys, state.aliases)
            if resolved is not None:
                inbound[resolved] = inbound.get(resolved, 0) + 1
            else:
                dangling.append((rel, raw_target))

    # Pages with no inbound links (excluding index/category pages).
    orphans = sorted(
        k for k, count in inbound.items()
        if count == 0 and k.startswith("pages/")
    )

    # Targets that appear in many places but don't resolve — prime candidates to author next.
    related_candidates = sorted(
        (t for t, c in target_hits.items() if _resolve(t, page_keys, state.aliases) is None and c >= 2),
        key=lambda t: -target_hits[t],
    )

    return LintReport(
        dangling=dangling,
        orphan_pages=orphans,
        inbound_counts=inbound,
        related_candidates=related_candidates,
    )
