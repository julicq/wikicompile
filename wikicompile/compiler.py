"""Core incremental compile loop: raw/ -> wiki/."""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from .extract import read_any
from .llm import compile_page, PageDraft
from .search import upsert_page as fts_upsert, delete_page as fts_delete
from .state import State, SourceRecord, sha256_file


SUPPORTED_EXTENSIONS = {".md", ".txt", ".markdown", ".rst", ".org", ".html", ".htm", ".pdf"}
MAX_SOURCE_CHARS = 120_000  # hard cap we send to the model


@dataclass
class CompileResult:
    source_path: str
    page_path: str
    status: str   # "created" | "updated" | "unchanged" | "deleted" | "skipped" | "error"
    message: str = ""


def slugify(text: str) -> str:  # noqa: D401 — used across modules
    text = text.lower().strip()
    text = re.sub(r"[^a-z0-9\s-]", "", text)
    text = re.sub(r"[\s_-]+", "-", text)
    return text.strip("-") or "untitled"


def _read_source(path: Path) -> str | None:
    text = read_any(path)
    if text is None:
        return None
    if len(text) > MAX_SOURCE_CHARS:
        text = text[:MAX_SOURCE_CHARS] + "\n\n[... truncated ...]"
    return text


def _iter_sources(raw_dir: Path):
    for p in sorted(raw_dir.rglob("*")):
        if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS:
            yield p


def _page_path_for(draft: PageDraft, rel_source: str) -> str:
    slug = slugify(draft.title)
    # fallback using source stem to avoid collisions
    stem_slug = slugify(Path(rel_source).stem)
    if slug != stem_slug:
        slug = f"{slug}"
    return f"pages/{slug}.md"


def _render_page(draft: PageDraft, rel_source: str) -> str:
    cats = ", ".join(f"[[categories/{c}|{c}]]" for c in draft.categories) or "_uncategorized_"
    related = "\n".join(f"- [[{t}]]" for t in draft.related_terms) or "_none yet_"
    return (
        f"# {draft.title}\n\n"
        f"**Categories:** {cats}  \n"
        f"**Source:** `{rel_source}`\n\n"
        f"## Abstract\n{draft.summary}\n\n"
        f"## Article\n{draft.body_markdown}\n\n"
        f"## Related\n{related}\n"
    )


def _prune_deleted(root: Path, state: State) -> list[CompileResult]:
    """Drop state entries + wiki pages whose raw source file no longer exists."""
    results: list[CompileResult] = []
    for rel in list(state.sources.keys()):
        if (root / rel).exists():
            continue
        rec = state.sources.pop(rel)
        page_abs = root / "wiki" / rec.summary_page
        if page_abs.exists():
            try:
                page_abs.unlink()
            except OSError:
                pass
        for cat in rec.categories:
            if cat in state.categories and rel in state.categories[cat]:
                state.categories[cat].remove(rel)
                if not state.categories[cat]:
                    del state.categories[cat]
        page_key = rec.summary_page.removesuffix(".md")
        fts_delete(root, page_key)
        for alias_key in [k for k, v in state.aliases.items() if v == page_key]:
            del state.aliases[alias_key]
        results.append(CompileResult(rel, rec.summary_page, "deleted"))
    return results


def compile_raw(
    root: Path,
    state: State,
    *,
    force: bool = False,
    limit: int | None = None,
    prune: bool = True,
) -> list[CompileResult]:
    raw_dir = root / "raw"
    wiki_dir = root / "wiki"
    (wiki_dir / "pages").mkdir(parents=True, exist_ok=True)
    (wiki_dir / "categories").mkdir(parents=True, exist_ok=True)

    results: list[CompileResult] = []
    if prune:
        results.extend(_prune_deleted(root, state))
    processed = 0

    for src in _iter_sources(raw_dir):
        if limit is not None and processed >= limit:
            break
        rel = str(src.relative_to(root))
        digest = sha256_file(src)
        prior = state.sources.get(rel)

        if prior and prior.sha256 == digest and not force:
            results.append(CompileResult(rel, prior.summary_page, "unchanged"))
            continue

        text = _read_source(src)
        if text is None:
            results.append(CompileResult(rel, "", "skipped", "unreadable or unsupported"))
            continue

        try:
            draft = compile_page(text, rel)
        except Exception as exc:  # noqa: BLE001 — surface any LLM/JSON errors to caller
            results.append(CompileResult(rel, "", "error", str(exc)))
            continue

        page_rel = _page_path_for(draft, rel)
        page_abs = wiki_dir / page_rel
        page_abs.parent.mkdir(parents=True, exist_ok=True)
        page_body = _render_page(draft, rel)
        page_abs.write_text(page_body)
        fts_upsert(
            root,
            page_key=page_rel.removesuffix(".md"),
            title=draft.title,
            categories=draft.categories,
            body=page_body,
        )

        page_key = page_rel.removesuffix(".md")

        # Remove this source from any stale category it previously belonged to.
        if prior:
            for old_cat in prior.categories:
                if old_cat in state.categories and rel in state.categories[old_cat]:
                    state.categories[old_cat].remove(rel)
                    if not state.categories[old_cat]:
                        del state.categories[old_cat]
            # Clear aliases that previously mapped to this page (we'll re-register below).
            for alias_key in [k for k, v in state.aliases.items() if v == page_key]:
                del state.aliases[alias_key]

        # Register LLM-emitted aliases. Trust the LLM since the page is fresh
        # and hasn't been indexed into FTS yet. Run `backfill-aliases` after
        # bulk imports to catch cross-page conflicts.
        import re as _re
        title_norm = _re.sub(r"[^a-z0-9]+", " ", draft.title.lower()).strip()
        for alias in draft.aliases:
            norm = alias.strip().lower()
            if not norm or norm in state.aliases:
                continue
            alias_norm = _re.sub(r"[^a-z0-9]+", " ", norm).strip()
            if alias_norm == title_norm:
                continue  # redundant with the title itself
            state.aliases[norm] = page_key

        state.sources[rel] = SourceRecord(
            path=rel,
            sha256=digest,
            summary_page=page_rel,
            categories=draft.categories,
            title=draft.title,
            word_count=len(text.split()),
        )
        for cat in draft.categories:
            bucket = state.categories.setdefault(cat, [])
            if rel not in bucket:
                bucket.append(rel)

        results.append(
            CompileResult(rel, page_rel, "updated" if prior else "created")
        )
        processed += 1

    return results


def rebuild_indexes(root: Path, state: State) -> None:
    """Write wiki/index.md and wiki/categories/<cat>.md from state."""
    wiki_dir = root / "wiki"
    (wiki_dir / "categories").mkdir(parents=True, exist_ok=True)

    # Drop categories with no remaining sources (can linger after prune/recategorize).
    for cat in [c for c, srcs in state.categories.items() if not srcs]:
        del state.categories[cat]
        stale = wiki_dir / "categories" / f"{cat}.md"
        if stale.exists():
            stale.unlink()

    # Master index.
    lines = ["# Wiki Index", ""]
    lines.append(f"_{len(state.sources)} articles across {len(state.categories)} categories._")
    lines.append("")
    lines.append("## Categories")
    for cat in sorted(state.categories):
        lines.append(f"- [[categories/{cat}|{cat}]] ({len(state.categories[cat])})")
    lines.append("")
    lines.append("## All Articles")
    for rel, rec in sorted(state.sources.items(), key=lambda kv: kv[1].title.lower()):
        page_no_ext = rec.summary_page.removesuffix(".md")
        lines.append(f"- [[{page_no_ext}|{rec.title}]] — `{rel}`")
    (wiki_dir / "index.md").write_text("\n".join(lines) + "\n")

    # Per-category pages.
    for cat, source_paths in state.categories.items():
        clines = [f"# {cat}", ""]
        for rel in sorted(source_paths):
            rec = state.sources.get(rel)
            if not rec:
                continue
            page_no_ext = rec.summary_page.removesuffix(".md")
            clines.append(f"- [[{page_no_ext}|{rec.title}]]")
        (wiki_dir / "categories" / f"{cat}.md").write_text("\n".join(clines) + "\n")
