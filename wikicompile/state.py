"""Tracks which raw/ files have already been compiled (by content hash)."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field, asdict
from pathlib import Path


STATE_FILE = ".wikicompile/state.json"


@dataclass
class SourceRecord:
    path: str              # path relative to project root
    sha256: str
    summary_page: str      # path to the generated summary .md, relative to wiki/
    categories: list[str] = field(default_factory=list)
    title: str = ""
    word_count: int = 0


@dataclass
class StubRecord:
    term: str                          # original dangling wikilink text
    page: str                          # wiki-relative path, e.g. "pages/self-attention.md"
    title: str = ""
    referenced_by: list[str] = field(default_factory=list)  # page_keys referencing this term


@dataclass
class State:
    sources: dict[str, SourceRecord] = field(default_factory=dict)  # keyed by source path
    categories: dict[str, list[str]] = field(default_factory=dict)  # category -> [source paths]
    stubs: dict[str, StubRecord] = field(default_factory=dict)      # keyed by page_key (without .md)
    aliases: dict[str, str] = field(default_factory=dict)           # lower(alias) -> page_key (without .md)

    def to_json(self) -> str:
        return json.dumps(
            {
                "sources": {k: asdict(v) for k, v in self.sources.items()},
                "categories": self.categories,
                "stubs": {k: asdict(v) for k, v in self.stubs.items()},
                "aliases": self.aliases,
            },
            indent=2,
            sort_keys=True,
        )

    @classmethod
    def from_json(cls, text: str) -> "State":
        data = json.loads(text)
        sources = {k: SourceRecord(**v) for k, v in data.get("sources", {}).items()}
        stubs = {k: StubRecord(**v) for k, v in data.get("stubs", {}).items()}
        return cls(
            sources=sources,
            categories=data.get("categories", {}),
            stubs=stubs,
            aliases=data.get("aliases", {}),
        )


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def load_state(root: Path) -> State:
    p = root / STATE_FILE
    if not p.exists():
        return State()
    return State.from_json(p.read_text())


def save_state(root: Path, state: State) -> None:
    p = root / STATE_FILE
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(state.to_json())
