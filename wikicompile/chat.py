"""Multi-turn conversation mode over the wiki, with persistent sessions."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field, asdict
from datetime import datetime
from pathlib import Path

from openai import OpenAI

from .llm import DEFAULT_MODEL
from .qa import (
    ANSWER_SYSTEM,
    SELECT_SYSTEM,
    CatalogEntry,
    build_catalog,
    PREFILTER_THRESHOLD,
    PREFILTER_LIMIT,
)
from .search import search as fts_search
from .state import State


SESSION_DIR = ".wikicompile/sessions"
MAX_HISTORY_TURNS = 10       # prior turns kept verbatim; older ones get summarized
SUMMARIZE_THRESHOLD = 12     # run summarizer when turn count exceeds this
SELECT_MAX_PAGES = 6


@dataclass
class Turn:
    role: str                     # "user" or "assistant"
    content: str
    sources: list[str] = field(default_factory=list)  # page_keys cited (assistant only)
    created_at: str = ""


@dataclass
class Session:
    name: str
    created_at: str
    turns: list[Turn] = field(default_factory=list)
    seen_pages: list[str] = field(default_factory=list)  # page_keys already loaded
    summary: str = ""            # compressed record of turns older than MAX_HISTORY_TURNS
    summarized_turns: int = 0    # count of turns already folded into `summary`

    def to_json(self) -> str:
        return json.dumps(
            {
                "name": self.name,
                "created_at": self.created_at,
                "turns": [asdict(t) for t in self.turns],
                "seen_pages": self.seen_pages,
                "summary": self.summary,
                "summarized_turns": self.summarized_turns,
            },
            indent=2,
        )

    @classmethod
    def from_json(cls, text: str) -> "Session":
        data = json.loads(text)
        return cls(
            name=data["name"],
            created_at=data["created_at"],
            turns=[Turn(**t) for t in data.get("turns", [])],
            seen_pages=data.get("seen_pages", []),
            summary=data.get("summary", ""),
            summarized_turns=data.get("summarized_turns", 0),
        )


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _session_path(root: Path, name: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_-]+", "-", name).strip("-") or "default"
    return root / SESSION_DIR / f"{safe}.json"


def load_session(root: Path, name: str) -> Session:
    path = _session_path(root, name)
    if not path.exists():
        return Session(name=name, created_at=_now())
    return Session.from_json(path.read_text(encoding="utf-8"))


def save_session(root: Path, session: Session) -> None:
    path = _session_path(root, session.name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(session.to_json(), encoding="utf-8")


def list_sessions(root: Path) -> list[str]:
    d = root / SESSION_DIR
    if not d.exists():
        return []
    return sorted(p.stem for p in d.glob("*.json"))


SUMMARIZE_SYSTEM = """You compress conversation history for long-running Q&A sessions over a research wiki.

You will be given:
- An existing summary of earlier conversation (may be empty)
- A batch of new turns (user questions + assistant answers with sources)

Produce an updated summary that:
- Preserves the user's evolving goals, questions, and focus areas
- Retains KEY facts, numbers, and conclusions the assistant established
- Retains which wiki pages were cited (by page_key) so the assistant can reference them later
- Stays under ~500 words; drop tangents and redundancy

Return JSON: {"summary": "<the new consolidated summary>"}
"""


CHAT_ANSWER_SYSTEM = ANSWER_SYSTEM + """

This is part of an ongoing conversation. Earlier turns are provided as history.
- Resolve pronouns and references ("it", "that paper", "for this model too") using the history.
- When the user asks a follow-up that builds on a prior answer, be consistent with what you said before.
- If a prior turn's answer relied on articles already in your context, you may reference them again
  without re-fetching — they will be provided in the source articles if still relevant.
"""


def _client() -> OpenAI:
    return OpenAI()


def maybe_summarize(session: Session, client: OpenAI, model: str) -> bool:
    """Fold the oldest turns into `session.summary` when the history gets too long.

    Returns True if summarization happened.
    """
    if len(session.turns) <= SUMMARIZE_THRESHOLD:
        return False
    # Keep the last MAX_HISTORY_TURNS verbatim; fold the rest into summary.
    keep_from = max(0, len(session.turns) - MAX_HISTORY_TURNS)
    to_compress = session.turns[:keep_from]
    if not to_compress:
        return False
    rendered = "\n\n".join(
        f"{t.role.upper()}" + (f" [sources: {', '.join(t.sources)}]" if t.sources else "")
        + f":\n{t.content}"
        for t in to_compress
    )
    user_msg = (
        f"Existing summary:\n{session.summary or '(none)'}\n\n"
        f"New turns to compress ({len(to_compress)} turns):\n{rendered}\n\n"
        "Return the updated summary JSON."
    )
    try:
        resp = client.chat.completions.create(
            model=model,
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": SUMMARIZE_SYSTEM},
                {"role": "user", "content": user_msg},
            ],
        )
        data = json.loads(resp.choices[0].message.content or "{}")
    except Exception:
        return False
    new_summary = str(data.get("summary", "")).strip()
    if not new_summary:
        return False
    session.summary = new_summary
    session.summarized_turns += len(to_compress)
    session.turns = session.turns[keep_from:]
    return True


def _build_retrieval_query(session: Session, question: str) -> str:
    """Build a retrieval query that incorporates recent user messages for context."""
    recent_user = [t.content for t in session.turns[-6:] if t.role == "user"]
    if not recent_user:
        return question
    # Keep prior messages brief — they're hints for FTS keyword matching.
    return " ".join(recent_user[-2:] + [question])


def _select_pages_chat(
    client: OpenAI,
    session: Session,
    question: str,
    catalog: list[CatalogEntry],
    model: str,
    already_seen: set[str],
) -> tuple[list[str], str]:
    """Ask the LLM to pick pages, giving it conversation history + already-seen pages."""
    catalog_json = json.dumps(
        [
            {
                "page": e.page,
                "title": e.title,
                "categories": e.categories,
                "abstract": e.abstract,
                **({"stub": True} if e.is_stub else {}),
                **({"already_loaded": True} if e.page in already_seen else {}),
            }
            for e in catalog
        ],
        indent=2,
    )
    history = "\n".join(
        f"{t.role.upper()}: {t.content[:500]}" for t in session.turns[-6:]
    )
    user_msg = (
        f"Conversation history:\n{history or '(none)'}\n\n"
        f"Current question: {question}\n\n"
        f"Catalog ({len(catalog)} articles):\n{catalog_json}\n\n"
        f"Return up to {SELECT_MAX_PAGES} page keys. "
        f"Prefer articles marked already_loaded when they're still relevant."
    )
    resp = client.chat.completions.create(
        model=model,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": SELECT_SYSTEM},
            {"role": "user", "content": user_msg},
        ],
    )
    data = json.loads(resp.choices[0].message.content or "{}")
    pages = [p for p in data.get("pages", []) if isinstance(p, str)][:SELECT_MAX_PAGES]
    reasoning = str(data.get("reasoning", "")).strip()
    return pages, reasoning


def _build_synthesis_messages(
    session: Session, question: str, pages_content: dict[str, str]
) -> list[dict]:
    bundles = "\n\n".join(
        f"<article page=\"{key}\">\n{body}\n</article>"
        for key, body in pages_content.items()
    )
    messages: list[dict] = [{"role": "system", "content": CHAT_ANSWER_SYSTEM}]
    if session.summary:
        messages.append({
            "role": "system",
            "content": (
                f"Summary of {session.summarized_turns} earlier turns "
                f"(compressed for brevity):\n{session.summary}"
            ),
        })
    for t in session.turns[-MAX_HISTORY_TURNS:]:
        messages.append({"role": t.role, "content": t.content})
    messages.append(
        {"role": "user", "content": f"{question}\n\nSource articles:\n{bundles}"}
    )
    return messages


def _synthesize_chat(
    client: OpenAI,
    session: Session,
    question: str,
    pages_content: dict[str, str],
    model: str,
) -> str:
    messages = _build_synthesis_messages(session, question, pages_content)
    resp = client.chat.completions.create(model=model, messages=messages)
    return (resp.choices[0].message.content or "").strip()


def _synthesize_chat_stream(
    client: OpenAI,
    session: Session,
    question: str,
    pages_content: dict[str, str],
    model: str,
    on_chunk,  # callable(str) -> None
) -> str:
    """Stream synthesis chunks to `on_chunk` as they arrive. Returns full text."""
    messages = _build_synthesis_messages(session, question, pages_content)
    stream = client.chat.completions.create(model=model, messages=messages, stream=True)
    chunks: list[str] = []
    for event in stream:
        if not event.choices:
            continue
        delta = event.choices[0].delta.content
        if delta:
            chunks.append(delta)
            on_chunk(delta)
    return "".join(chunks).strip()


@dataclass
class ChatReply:
    text: str
    selected_pages: list[str]
    catalog_size: int


def ask_turn(
    root: Path,
    state: State,
    session: Session,
    question: str,
    *,
    model: str | None = None,
    on_chunk=None,   # if provided, stream synthesis output chunk-by-chunk
) -> ChatReply:
    model = model or DEFAULT_MODEL
    catalog = build_catalog(root, state)
    if not catalog:
        return ChatReply(text="Wiki is empty — compile some sources first.", selected_pages=[], catalog_size=0)

    # FTS prefilter (same policy as single-shot ask, but using context-augmented query).
    effective_catalog = catalog
    if len(catalog) > PREFILTER_THRESHOLD:
        retrieval_q = _build_retrieval_query(session, question)
        hits = fts_search(root, retrieval_q, limit=PREFILTER_LIMIT)
        if hits:
            hit_keys = {h.page for h in hits}
            effective_catalog = [e for e in catalog if e.page in hit_keys]

    # Also include already-seen pages in the catalog even if FTS didn't surface them,
    # so the model can reference prior context.
    already_seen = set(session.seen_pages)
    if already_seen:
        hit_keys = {e.page for e in effective_catalog}
        for e in catalog:
            if e.page in already_seen and e.page not in hit_keys:
                effective_catalog.append(e)

    client = _client()
    selected, _reasoning = _select_pages_chat(client, session, question, effective_catalog, model, already_seen)

    valid_keys = {e.page for e in catalog}
    selected = [s for s in selected if s in valid_keys]
    if not selected:
        answer_text = "No articles in this wiki appear relevant to that question."
        session.turns.append(Turn(role="user", content=question, created_at=_now()))
        session.turns.append(Turn(role="assistant", content=answer_text, sources=[], created_at=_now()))
        return ChatReply(text=answer_text, selected_pages=[], catalog_size=len(catalog))

    wiki = root / "wiki"
    pages_content: dict[str, str] = {}
    for key in selected:
        p = wiki / f"{key}.md"
        if p.exists():
            pages_content[key] = p.read_text(encoding="utf-8", errors="replace")

    if on_chunk:
        answer_text = _synthesize_chat_stream(client, session, question, pages_content, model, on_chunk)
    else:
        answer_text = _synthesize_chat(client, session, question, pages_content, model)

    # Persist the turn into the session.
    session.turns.append(Turn(role="user", content=question, created_at=_now()))
    session.turns.append(
        Turn(role="assistant", content=answer_text, sources=selected, created_at=_now())
    )
    for key in selected:
        if key not in session.seen_pages:
            session.seen_pages.append(key)

    # Compress old turns if the session has grown long.
    maybe_summarize(session, client, model)

    return ChatReply(text=answer_text, selected_pages=selected, catalog_size=len(catalog))
