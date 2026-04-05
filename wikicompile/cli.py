"""Typer CLI entry point for wikicompile."""
from __future__ import annotations

from pathlib import Path

import typer
from rich.console import Console
from rich.table import Table

from .aliases import backfill_aliases as backfill_aliases_fn, infer_aliases
from .chat import ask_turn, list_sessions, load_session, save_session
from .clipper import clip_url
from .compiler import compile_raw, rebuild_indexes
from .lint import lint_wiki
from .qa import ask as qa_ask
from .search import reindex as fts_reindex, search as fts_search
from .state import load_state, save_state
from .stubs import generate_stubs


app = typer.Typer(help="Incrementally compile a raw/ corpus into a markdown wiki.", no_args_is_help=True)
console = Console()


def _resolve_root(project: Path | None) -> Path:
    return (project or Path.cwd()).resolve()


@app.command()
def init(project: Path = typer.Option(None, "--project", "-p", help="Project directory (defaults to cwd)")):
    """Create raw/, wiki/, and state file in the project directory."""
    root = _resolve_root(project)
    (root / "raw").mkdir(parents=True, exist_ok=True)
    (root / "wiki" / "pages").mkdir(parents=True, exist_ok=True)
    (root / "wiki" / "categories").mkdir(parents=True, exist_ok=True)
    (root / ".wikicompile").mkdir(parents=True, exist_ok=True)
    state = load_state(root)
    save_state(root, state)
    console.print(f"[green]Initialized[/] wikicompile project at {root}")


@app.command("compile")
def compile_cmd(
    project: Path = typer.Option(None, "--project", "-p"),
    force: bool = typer.Option(False, "--force", help="Recompile even if source is unchanged"),
    limit: int = typer.Option(None, "--limit", "-n", help="Maximum number of sources to (re)compile"),
    rebuild_index: bool = typer.Option(True, "--rebuild-index/--no-rebuild-index"),
    prune: bool = typer.Option(True, "--prune/--no-prune", help="Delete wiki pages whose raw source is gone"),
):
    """Compile new or changed files in raw/ into wiki/."""
    root = _resolve_root(project)
    raw_dir = root / "raw"
    if not raw_dir.exists():
        console.print(f"[red]No raw/ directory at {root}. Run `wikicompile init` first.[/]")
        raise typer.Exit(1)

    state = load_state(root)
    results = compile_raw(root, state, force=force, limit=limit, prune=prune)
    save_state(root, state)

    if rebuild_index:
        rebuild_indexes(root, state)

    table = Table(title="Compile results")
    table.add_column("status")
    table.add_column("source")
    table.add_column("page")
    table.add_column("message")
    counts: dict[str, int] = {}
    for r in results:
        counts[r.status] = counts.get(r.status, 0) + 1
        color = {"created": "green", "updated": "cyan", "unchanged": "dim", "deleted": "magenta", "skipped": "yellow", "error": "red"}.get(r.status, "")
        table.add_row(f"[{color}]{r.status}[/]", r.source_path, r.page_path, r.message)
    console.print(table)
    console.print(f"[bold]Summary:[/] {counts}")


@app.command()
def status(project: Path = typer.Option(None, "--project", "-p")):
    """Show current wiki state."""
    root = _resolve_root(project)
    state = load_state(root)
    console.print(f"[bold]{len(state.sources)}[/] articles  |  [bold]{len(state.categories)}[/] categories  (at {root})")
    if state.categories:
        table = Table(title="Categories")
        table.add_column("category")
        table.add_column("articles", justify="right")
        for cat in sorted(state.categories):
            table.add_row(cat, str(len(state.categories[cat])))
        console.print(table)


@app.command("rebuild-index")
def rebuild_index_cmd(project: Path = typer.Option(None, "--project", "-p")):
    """Rebuild wiki/index.md and category pages from state."""
    root = _resolve_root(project)
    state = load_state(root)
    rebuild_indexes(root, state)
    save_state(root, state)
    console.print("[green]Indexes rebuilt.[/]")


@app.command()
def lint(project: Path = typer.Option(None, "--project", "-p")):
    """Find dangling wikilinks, orphan pages, and top related-term candidates."""
    root = _resolve_root(project)
    state = load_state(root)
    report = lint_wiki(root, state)

    console.print(f"[bold]Dangling links:[/] {len(report.dangling)}")
    if report.dangling:
        table = Table(show_header=True)
        table.add_column("in page")
        table.add_column("missing target")
        for page, target in report.dangling[:50]:
            table.add_row(page, target)
        console.print(table)

    console.print(f"[bold]Orphan pages (no inbound links):[/] {len(report.orphan_pages)}")
    for p in report.orphan_pages:
        console.print(f"  - {p}")

    console.print(f"[bold]Top candidates for new articles (frequent dangling targets):[/]")
    for t in report.related_candidates[:15]:
        console.print(f"  - {t}")


alias_app = typer.Typer(help="Manage wikilink aliases.", no_args_is_help=True)
app.add_typer(alias_app, name="alias")


@alias_app.command("set")
def alias_set(
    target: str = typer.Argument(..., help="The dangling wikilink text (e.g. 'FiD')"),
    page: str = typer.Argument(..., help="Canonical page_key (e.g. 'pages/leveraging-passage-retrieval-...')"),
    project: Path = typer.Option(None, "--project", "-p"),
):
    """Manually route a wikilink alias to a canonical page."""
    root = _resolve_root(project)
    state = load_state(root)
    # Validate destination exists
    valid_keys = {rec.summary_page.removesuffix(".md") for rec in state.sources.values()}
    valid_keys.update(state.stubs.keys())
    if page not in valid_keys:
        console.print(f"[red]Unknown page_key: {page}[/]")
        console.print(f"[dim]Hint: run `wikicompile list` or check wiki/pages/ for valid keys.[/]")
        raise typer.Exit(1)
    state.aliases[target.lower()] = page
    save_state(root, state)
    console.print(f"[green]Aliased[/] {target!r} -> {page}")


@alias_app.command("unset")
def alias_unset(
    target: str = typer.Argument(..., help="Alias to remove"),
    project: Path = typer.Option(None, "--project", "-p"),
):
    """Remove an alias mapping."""
    root = _resolve_root(project)
    state = load_state(root)
    key = target.lower()
    if key not in state.aliases:
        console.print(f"[dim]No alias for {target!r}.[/]")
        return
    old = state.aliases.pop(key)
    save_state(root, state)
    console.print(f"[yellow]Removed[/] {target!r} (was -> {old})")


@alias_app.command("list")
def alias_list(
    project: Path = typer.Option(None, "--project", "-p"),
    page_filter: str = typer.Option(None, "--page", help="Only show aliases targeting this page_key"),
):
    """Show all aliases."""
    root = _resolve_root(project)
    state = load_state(root)
    items = state.aliases.items()
    if page_filter:
        items = [(k, v) for k, v in items if v == page_filter]
    if not items:
        console.print("[dim]No aliases.[/]")
        return
    table = Table(show_header=True, title=f"{len(list(items))} aliases")
    table.add_column("alias")
    table.add_column("page")
    for alias, page in sorted(items):
        table.add_row(alias, page)
    console.print(table)


@app.command("backfill-aliases")
def backfill_aliases_cmd(
    project: Path = typer.Option(None, "--project", "-p"),
    only_uncovered: bool = typer.Option(False, "--only-uncovered", help="Only process pages with zero existing aliases"),
):
    """Ask the LLM to emit aliases for each real page (skips stubs)."""
    root = _resolve_root(project)
    state = load_state(root)
    added = backfill_aliases_fn(root, state, only_uncovered=only_uncovered)
    save_state(root, state)
    if not added:
        console.print("[dim]All pages already have aliases.[/]")
        return
    table = Table(show_header=True, title=f"Aliases added to {len(added)} pages")
    table.add_column("page")
    table.add_column("new aliases")
    for page, aliases in sorted(added.items()):
        table.add_row(page, ", ".join(aliases))
    console.print(table)


@app.command("link-repair")
def link_repair_cmd(
    project: Path = typer.Option(None, "--project", "-p"),
    min_refs: int = typer.Option(1, "--min-refs", help="Only consider targets referenced at least N times"),
):
    """Map dangling wikilinks to existing canonical pages via LLM-inferred aliases."""
    root = _resolve_root(project)
    state = load_state(root)
    result = infer_aliases(root, state, min_refs=min_refs)
    save_state(root, state)

    console.print(f"[bold]Mapped to existing pages:[/] {len(result.mapped)}")
    if result.mapped:
        table = Table(show_header=True)
        table.add_column("dangling target")
        table.add_column("-> page")
        for target, page in sorted(result.mapped.items()):
            table.add_row(target, page)
        console.print(table)
    console.print(f"[bold]Unmapped (genuine new concepts):[/] {len(result.unmapped)}")


@app.command()
def stubs(
    project: Path = typer.Option(None, "--project", "-p"),
    min_refs: int = typer.Option(2, "--min-refs", help="Minimum dangling-link references to generate a stub"),
    limit: int = typer.Option(10, "--limit", "-n", help="Max stubs to create in one run"),
):
    """Auto-generate stub pages for the most-referenced dangling wikilinks."""
    root = _resolve_root(project)
    state = load_state(root)
    results = generate_stubs(root, state, min_refs=min_refs, limit=limit)
    save_state(root, state)

    if not results:
        console.print(f"[dim]No dangling targets meet min_refs={min_refs}.[/]")
        return

    table = Table(title="Stub generation")
    table.add_column("status")
    table.add_column("term")
    table.add_column("page")
    table.add_column("message")
    counts: dict[str, int] = {}
    for r in results:
        counts[r.status] = counts.get(r.status, 0) + 1
        color = {"created": "green", "exists": "dim", "error": "red"}.get(r.status, "")
        table.add_row(f"[{color}]{r.status}[/]", r.term, r.page_key, r.message)
    console.print(table)
    console.print(f"[bold]Summary:[/] {counts}")


@app.command()
def reindex(project: Path = typer.Option(None, "--project", "-p")):
    """Rebuild the FTS5 search index from the current wiki/ contents."""
    root = _resolve_root(project)
    state = load_state(root)
    count = fts_reindex(root, state)
    console.print(f"[green]Reindexed[/] {count} pages.")


@app.command()
def search(
    query: str = typer.Argument(..., help="Search terms"),
    project: Path = typer.Option(None, "--project", "-p"),
    limit: int = typer.Option(20, "--limit", "-n"),
):
    """Full-text search over wiki pages (BM25-ranked)."""
    root = _resolve_root(project)
    hits = fts_search(root, query, limit=limit)
    if not hits:
        console.print("[dim]No matches.[/]")
        return
    table = Table(show_header=True)
    table.add_column("score", justify="right")
    table.add_column("page")
    table.add_column("title")
    for h in hits:
        # FTS5 BM25 returns negative values where lower = better match; invert for display.
        table.add_row(f"{-h.score:.3f}", h.page, h.title)
    console.print(table)


@app.command()
def clip(
    url: str = typer.Argument(..., help="URL to fetch"),
    project: Path = typer.Option(None, "--project", "-p"),
    images: bool = typer.Option(True, "--images/--no-images", help="Download referenced images"),
):
    """Fetch a URL into raw/clipped/<slug>/ (HTML + images)."""
    root = _resolve_root(project)
    if not (root / "raw").exists():
        console.print(f"[red]No raw/ directory at {root}. Run `wikicompile init` first.[/]")
        raise typer.Exit(1)
    try:
        result = clip_url(url, root, download_images=images)
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]Clip failed:[/] {exc}")
        raise typer.Exit(1)
    console.print(f"[green]Clipped:[/] {result.title or '(no title)'}")
    console.print(f"  html:   {result.html_path}")
    if images:
        console.print(f"  images: {result.images_downloaded} downloaded, {result.images_skipped} skipped")
    console.print(f"[dim]Run `wikicompile compile` to add it to the wiki.[/]")


@app.command()
def ask(
    question: str = typer.Argument(..., help="Question to answer against the wiki"),
    project: Path = typer.Option(None, "--project", "-p"),
    max_pages: int = typer.Option(6, "--max-pages", "-k", help="Max articles to retrieve"),
):
    """Answer a question using the compiled wiki as ground truth."""
    root = _resolve_root(project)
    state = load_state(root)
    result = qa_ask(root, state, question, max_pages=max_pages)

    console.print(f"[dim]Searched {result.catalog_size} articles, selected {len(result.selected_pages)}:[/]")
    for p in result.selected_pages:
        console.print(f"  [cyan]- {p}[/]")
    console.print()
    console.print(result.text, markup=False, highlight=False)


@app.command()
def chat(
    session: str = typer.Argument("default", help="Session name (persistent across invocations)"),
    question: str = typer.Argument(None, help="If provided, ask one turn and exit. Otherwise enter REPL."),
    project: Path = typer.Option(None, "--project", "-p"),
):
    """Multi-turn Q&A with persistent session history."""
    root = _resolve_root(project)
    state = load_state(root)
    sess = load_session(root, session)

    import sys

    def _ask(q: str, stream: bool) -> None:
        on_chunk = (lambda chunk: (sys.stdout.write(chunk), sys.stdout.flush())) if stream else None
        if stream:
            pre_turns = len(sess.turns)
            pre_summarized = sess.summarized_turns
        reply = ask_turn(root, state, sess, q, on_chunk=on_chunk)
        save_session(root, sess)
        if not stream:
            console.print(f"[dim]From {len(reply.selected_pages)} article(s):[/] [cyan]{', '.join(reply.selected_pages) or '(none)'}[/]")
            console.print()
            console.print(reply.text, markup=False, highlight=False)
        else:
            # Streaming already printed the answer; add a footer with sources.
            sys.stdout.write("\n\n")
            sys.stdout.flush()
            console.print(f"[dim]Sources:[/] [cyan]{', '.join(reply.selected_pages) or '(none)'}[/]")
            if sess.summarized_turns > pre_summarized:
                console.print(f"[dim]· compressed {sess.summarized_turns - pre_summarized} older turn(s) into summary[/]")

    if question is not None:
        _ask(question, stream=False)
        return

    summary_note = f", summary covers {sess.summarized_turns} earlier turns" if sess.summarized_turns else ""
    console.print(f"[bold]Session: {session}[/] ({len(sess.turns)} prior turns{summary_note}, {len(sess.seen_pages)} pages in context)")
    console.print("[dim]Type a question, or Ctrl+D / empty line to exit.[/]\n")
    try:
        while True:
            try:
                q = input(">>> ").strip()
            except EOFError:
                console.print()
                break
            if not q:
                break
            _ask(q, stream=True)
            console.print()
    except KeyboardInterrupt:
        console.print()


@app.command()
def sessions(project: Path = typer.Option(None, "--project", "-p")):
    """List chat sessions."""
    root = _resolve_root(project)
    names = list_sessions(root)
    if not names:
        console.print("[dim]No sessions yet. Start one with `wikicompile chat <name>`.[/]")
        return
    for n in names:
        sess = load_session(root, n)
        console.print(f"  [cyan]{n}[/] — {len(sess.turns)} turns, {len(sess.seen_pages)} pages seen")


@app.command("serve-web")
def serve_web(
    project: Path = typer.Option(None, "--project", "-p"),
    host: str = typer.Option("127.0.0.1", "--host"),
    port: int = typer.Option(8765, "--port"),
    ui: Path = typer.Option(None, "--ui", help="Path to built UI directory (defaults to <package>/ui)"),
):
    """Start the HTTP + web UI server for this wiki."""
    import uvicorn
    from .api import create_app
    root = _resolve_root(project)
    if not (root / ".wikicompile").exists():
        console.print(f"[red]Not a wikicompile project: {root}[/]")
        raise typer.Exit(1)
    ui_dir = ui or (Path(__file__).parent / "ui")
    app_ = create_app(root, ui_dir=ui_dir if ui_dir.exists() else None)
    console.print(f"[green]Serving[/] {root} at [cyan]http://{host}:{port}[/]")
    if ui_dir.exists():
        console.print(f"[dim]UI from {ui_dir}[/]")
    else:
        console.print(f"[yellow]UI not built yet; only /api/* endpoints are live[/]")
    uvicorn.run(app_, host=host, port=port, log_level="info")


@app.command()
def serve(project: Path = typer.Option(None, "--project", "-p", help="Project to expose")):
    """Run an MCP stdio server that exposes this wiki as tools to LLM clients."""
    import os
    root = _resolve_root(project)
    if not (root / ".wikicompile").exists():
        console.print(f"[red]Not a wikicompile project: {root}[/]")
        raise typer.Exit(1)
    os.environ["WIKICOMPILE_PROJECT"] = str(root)
    # Import after setting env so the server picks it up.
    from .mcp_server import run_stdio
    run_stdio()


if __name__ == "__main__":
    app()
