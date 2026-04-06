"""FastAPI HTTP server exposing wikicompile commands for the web UI."""
from __future__ import annotations

import asyncio
import ipaddress
import json
import socket
import urllib.parse
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .aliases import backfill_aliases as backfill_aliases_fn, infer_aliases
from .chat import ask_turn, list_sessions, load_session, save_session
from .clipper import clip_url
from .compiler import compile_raw, rebuild_indexes
from .lint import lint_wiki
from .search import search as fts_search
from .state import load_state, save_state
from .stubs import generate_stubs


# Project directory is bound at server startup.
_ROOT: Path | None = None


def _root() -> Path:
    if _ROOT is None:
        raise RuntimeError("Server not initialized with a project root.")
    return _ROOT


def _safe_wiki_path(page_key: str) -> Path:
    """Resolve a user-supplied page_key to a path under wiki/, rejecting traversal."""
    wiki_root = (_root() / "wiki").resolve()
    # Disallow absolute paths, backslashes, or any parent-dir components.
    if "\\" in page_key or page_key.startswith("/") or ".." in page_key.split("/"):
        raise HTTPException(400, "invalid page_key")
    candidate = (wiki_root / f"{page_key}.md").resolve()
    # Ensure the resolved path is still inside wiki_root (belt-and-braces).
    try:
        candidate.relative_to(wiki_root)
    except ValueError:
        raise HTTPException(400, "invalid page_key")
    return candidate


def _validate_clip_url(url: str) -> str:
    """Only allow http(s) URLs pointing to public hosts. Block SSRF targets."""
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        raise HTTPException(400, "invalid url")
    if parsed.scheme not in {"http", "https"}:
        raise HTTPException(400, "only http(s) URLs are allowed")
    host = parsed.hostname
    if not host:
        raise HTTPException(400, "url missing host")
    # Resolve to an IP; reject private / loopback / link-local / multicast.
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        raise HTTPException(400, f"could not resolve host: {host}")
    for info in infos:
        addr = info[4][0]
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            continue
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        ):
            raise HTTPException(
                400,
                f"refusing to fetch url resolving to {ip} (private/loopback/reserved)",
            )
    return url


# ---------------------------------------------------------------------------
# Request/response schemas
# ---------------------------------------------------------------------------


class ClipRequest(BaseModel):
    url: str
    download_images: bool = False


class ChatRequest(BaseModel):
    session: str = "default"
    question: str


class AliasSetRequest(BaseModel):
    target: str
    page_key: str


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------


def create_app(project_root: Path, ui_dir: Path | None = None) -> FastAPI:
    global _ROOT
    _ROOT = project_root

    app = FastAPI(title="wikicompile", version="0.1.0")
    # Restrict CORS to localhost since the UI is served from the same origin.
    # This prevents browser-based CSRF against admin endpoints from other sites.
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^https?://(127\.0\.0\.1|localhost)(:\d+)?$",
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # -----------------------------------------------------------------------
    # Wiki read APIs
    # -----------------------------------------------------------------------

    @app.get("/api/info")
    def info() -> dict[str, Any]:
        state = load_state(_root())
        return {
            "project": str(_root()),
            "articles": len(state.sources),
            "stubs": len(state.stubs),
            "categories": len(state.categories),
            "aliases": len(state.aliases),
        }

    @app.get("/api/pages")
    def pages() -> list[dict]:
        state = load_state(_root())
        out = []
        for rec in state.sources.values():
            out.append({
                "page_key": rec.summary_page.removesuffix(".md"),
                "title": rec.title,
                "categories": rec.categories,
                "source_path": rec.path,
                "is_stub": False,
            })
        for key, stub in state.stubs.items():
            out.append({
                "page_key": key,
                "title": stub.title or stub.term,
                "categories": [],
                "source_path": None,
                "is_stub": True,
            })
        return sorted(out, key=lambda e: e["title"].lower())

    @app.get("/api/pages/{page_key:path}")
    def page(page_key: str) -> dict:
        wiki = _safe_wiki_path(page_key)
        if not wiki.exists():
            raise HTTPException(404, f"page not found: {page_key}")
        return {"page_key": page_key, "markdown": wiki.read_text(encoding="utf-8", errors="replace")}

    @app.get("/api/search")
    def search(q: str = Query(...), limit: int = 20) -> list[dict]:
        hits = fts_search(_root(), q, limit=limit)
        return [
            {"page_key": h.page, "title": h.title, "score": round(-h.score, 3)}
            for h in hits
        ]

    @app.get("/api/categories")
    def categories() -> list[dict]:
        state = load_state(_root())
        return [
            {"name": cat, "article_count": len(srcs)}
            for cat, srcs in sorted(state.categories.items())
        ]

    @app.get("/api/aliases")
    def aliases() -> dict[str, str]:
        return load_state(_root()).aliases

    @app.get("/api/graph")
    def graph() -> dict:
        """Return nodes and edges for a knowledge-graph visualisation."""
        import re
        root = _root()
        state = load_state(root)
        wiki = root / "wiki"
        wikilink_re = re.compile(r"\[\[([^\]|]+)(?:\|[^\]]*)?\]\]")

        # Build page_keys set and nodes list.
        page_keys: dict[str, dict] = {}
        for rec in state.sources.values():
            key = rec.summary_page.removesuffix(".md")
            page_keys[key] = {"id": key, "title": rec.title, "kind": "article", "categories": rec.categories}
        for skey, stub in state.stubs.items():
            page_keys[skey] = {"id": skey, "title": stub.title or stub.term, "kind": "stub", "categories": []}
        for cat in state.categories:
            ckey = f"categories/{cat}"
            page_keys[ckey] = {"id": ckey, "title": cat, "kind": "category", "categories": []}

        # Resolve helper (same logic as lint).
        from .compiler import slugify
        def _resolve(target: str) -> str | None:
            t = target.strip().removesuffix(".md")
            if t in page_keys:
                return t
            mapped = state.aliases.get(t.lower())
            if mapped and mapped in page_keys:
                return mapped
            candidate = f"pages/{slugify(t)}"
            if candidate in page_keys:
                return candidate
            return None

        edges: list[dict] = []
        seen_edges: set[tuple[str, str]] = set()
        for md in wiki.rglob("*.md"):
            src = str(md.relative_to(wiki)).removesuffix(".md")
            if src not in page_keys:
                continue
            text = md.read_text(encoding="utf-8", errors="replace")
            for m in wikilink_re.finditer(text):
                resolved = _resolve(m.group(1))
                if resolved and resolved != src and (src, resolved) not in seen_edges:
                    seen_edges.add((src, resolved))
                    edges.append({"source": src, "target": resolved})

        return {"nodes": list(page_keys.values()), "edges": edges}

    # -----------------------------------------------------------------------
    # Sessions + chat
    # -----------------------------------------------------------------------

    @app.get("/api/sessions")
    def sessions() -> list[dict]:
        root = _root()
        out = []
        for name in list_sessions(root):
            s = load_session(root, name)
            out.append({
                "name": s.name,
                "created_at": s.created_at,
                "turns": len(s.turns),
                "seen_pages": len(s.seen_pages),
                "summarized_turns": s.summarized_turns,
            })
        return out

    @app.get("/api/sessions/{name}")
    def session_detail(name: str) -> dict:
        s = load_session(_root(), name)
        return {
            "name": s.name,
            "created_at": s.created_at,
            "summary": s.summary,
            "summarized_turns": s.summarized_turns,
            "seen_pages": s.seen_pages,
            "turns": [
                {"role": t.role, "content": t.content, "sources": t.sources, "created_at": t.created_at}
                for t in s.turns
            ],
        }

    @app.delete("/api/sessions/{name}")
    def session_delete(name: str) -> dict:
        from .chat import _session_path
        path = _session_path(_root(), name)
        if path.exists():
            path.unlink()
        return {"deleted": name}

    @app.post("/api/chat")
    async def chat(req: ChatRequest):
        """Stream a chat turn as server-sent events."""
        root = _root()
        state = load_state(root)
        sess = load_session(root, req.session)

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()

        def _emit(event: str, data: dict) -> None:
            payload = json.dumps(data)
            loop.call_soon_threadsafe(queue.put_nowait, f"event: {event}\ndata: {payload}\n\n")

        def _on_chunk(text: str) -> None:
            _emit("chunk", {"text": text})

        def _run() -> None:
            try:
                reply = ask_turn(root, state, sess, req.question, on_chunk=_on_chunk)
                save_session(root, sess)
                _emit("done", {
                    "sources": reply.selected_pages,
                    "catalog_size": reply.catalog_size,
                    "summarized_turns": sess.summarized_turns,
                })
            except Exception as exc:  # noqa: BLE001
                _emit("error", {"message": str(exc)})
            finally:
                loop.call_soon_threadsafe(queue.put_nowait, None)

        task = loop.run_in_executor(None, _run)

        async def _stream():
            while True:
                item = await queue.get()
                if item is None:
                    break
                yield item
            await task  # surface any exception

        return StreamingResponse(_stream(), media_type="text/event-stream")

    # -----------------------------------------------------------------------
    # Ingest & admin operations (sync, block until done)
    # -----------------------------------------------------------------------

    @app.post("/api/clip")
    def clip(req: ClipRequest) -> dict:
        safe_url = _validate_clip_url(req.url)
        result = clip_url(safe_url, _root(), download_images=req.download_images)
        return {
            "url": result.url,
            "title": result.title,
            "html_path": str(result.html_path),
            "images_downloaded": result.images_downloaded,
            "images_skipped": result.images_skipped,
        }

    ALLOWED_EXTENSIONS = {".md", ".txt", ".markdown", ".rst", ".org", ".html", ".htm", ".pdf"}

    @app.post("/api/upload")
    async def upload(files: list[UploadFile] = File(...)):
        """Upload one or more files into raw/."""
        root = _root()
        raw_dir = root / "raw"
        raw_dir.mkdir(parents=True, exist_ok=True)
        saved = []
        rejected = []
        for f in files:
            name = Path(f.filename).name  # strip any directory components
            suffix = Path(name).suffix.lower()
            if suffix not in ALLOWED_EXTENSIONS:
                rejected.append({"name": name, "reason": f"unsupported type: {suffix}"})
                continue
            # Prevent overwrites of existing files by appending a counter.
            dest = raw_dir / name
            counter = 1
            while dest.exists():
                stem = Path(name).stem
                dest = raw_dir / f"{stem}_{counter}{suffix}"
                counter += 1
            content = await f.read()
            dest.write_bytes(content)
            saved.append({"name": dest.name, "size": len(content)})
        return {"saved": saved, "rejected": rejected}

    @app.post("/api/admin/compile")
    def admin_compile() -> dict:
        root = _root()
        state = load_state(root)
        results = compile_raw(root, state)
        rebuild_indexes(root, state)
        save_state(root, state)
        counts: dict[str, int] = {}
        for r in results:
            counts[r.status] = counts.get(r.status, 0) + 1
        return {
            "counts": counts,
            "results": [
                {"status": r.status, "source": r.source_path, "page": r.page_path, "message": r.message}
                for r in results
            ],
        }

    @app.post("/api/admin/stubs")
    def admin_stubs(min_refs: int = 2, limit: int = 10) -> dict:
        root = _root()
        state = load_state(root)
        results = generate_stubs(root, state, min_refs=min_refs, limit=limit)
        save_state(root, state)
        return {
            "results": [
                {"status": r.status, "term": r.term, "page_key": r.page_key, "message": r.message}
                for r in results
            ],
        }

    @app.post("/api/admin/lint")
    def admin_lint() -> dict:
        root = _root()
        state = load_state(root)
        report = lint_wiki(root, state)
        return {
            "dangling_count": len(report.dangling),
            "dangling": [{"in_page": p, "target": t} for p, t in report.dangling[:200]],
            "orphan_pages": report.orphan_pages,
            "top_candidates": report.related_candidates[:30],
        }

    @app.post("/api/admin/link-repair")
    def admin_link_repair(min_refs: int = 1) -> dict:
        root = _root()
        state = load_state(root)
        result = infer_aliases(root, state, min_refs=min_refs)
        save_state(root, state)
        return {
            "mapped": result.mapped,
            "unmapped_count": len(result.unmapped),
        }

    @app.post("/api/admin/backfill-aliases")
    def admin_backfill(only_uncovered: bool = False) -> dict:
        root = _root()
        state = load_state(root)
        added = backfill_aliases_fn(root, state, only_uncovered=only_uncovered)
        save_state(root, state)
        return {"added": added}

    @app.post("/api/admin/alias/set")
    def admin_alias_set(req: AliasSetRequest) -> dict:
        root = _root()
        state = load_state(root)
        valid_keys = {rec.summary_page.removesuffix(".md") for rec in state.sources.values()}
        valid_keys.update(state.stubs.keys())
        if req.page_key not in valid_keys:
            raise HTTPException(400, f"unknown page_key: {req.page_key}")
        state.aliases[req.target.lower()] = req.page_key
        save_state(root, state)
        return {"target": req.target.lower(), "page_key": req.page_key}

    @app.delete("/api/admin/alias/{target}")
    def admin_alias_unset(target: str) -> dict:
        root = _root()
        state = load_state(root)
        removed = state.aliases.pop(target.lower(), None)
        save_state(root, state)
        return {"removed": target.lower(), "was": removed}

    # -----------------------------------------------------------------------
    # Static UI
    # -----------------------------------------------------------------------
    if ui_dir and ui_dir.exists():
        # Serve assets under /assets, and index.html at the root for any unknown path.
        assets = ui_dir / "assets"
        if assets.exists():
            app.mount("/assets", StaticFiles(directory=str(assets)), name="assets")

        @app.get("/")
        def ui_root():
            index = ui_dir / "index.html"
            if not index.exists():
                raise HTTPException(404, "UI not built (no index.html in ui/)")
            return FileResponse(str(index))

        @app.get("/{path:path}")
        def ui_catchall(path: str):
            # Any non-API path falls through to the SPA index.
            if path.startswith("api/"):
                raise HTTPException(404)
            index = ui_dir / "index.html"
            return FileResponse(str(index))

    return app
