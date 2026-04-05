"""Thin wrapper around the OpenAI client for wiki-compilation prompts."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass

from openai import OpenAI


DEFAULT_MODEL = os.environ.get("WIKICOMPILE_MODEL", "gpt-5.4-nano")


@dataclass
class PageDraft:
    title: str
    categories: list[str]
    summary: str          # 1-3 sentence abstract
    body_markdown: str    # full article body
    related_terms: list[str]  # terms that likely deserve their own article / backlink
    aliases: list[str]    # short names by which this article is commonly referenced


SYSTEM_PROMPT = """You are a meticulous research librarian compiling a personal wiki.

Given a raw source document, you produce a concise, well-structured markdown article that:
- Has a clear H1 title derived from the source
- Assigns 1-4 topical categories (lowercase-kebab-case, e.g. "machine-learning", "signal-processing")
- Opens with a 1-3 sentence abstract
- Summarizes the source faithfully with key claims, definitions, numbers, and citations
- Identifies 3-10 related terms/concepts that deserve their own wiki article (for backlinking)
- Lists 1-6 aliases: short names/acronyms/common phrasings by which other articles
  would likely reference THIS article. Examples: a paper introducing BM25 would have
  aliases like ["BM25", "Okapi BM25"]. A paper introducing Fusion-in-Decoder would
  have aliases like ["Fusion-in-Decoder", "FiD"]. Omit the article's own full title.
  Only include aliases that UNAMBIGUOUSLY refer to this article's central concept.

You MUST respond with a single JSON object and nothing else, matching this schema:
{
  "title": string,
  "categories": [string, ...],
  "summary": string,
  "body_markdown": string,
  "related_terms": [string, ...],
  "aliases": [string, ...]
}
The body_markdown should NOT include the H1 title (it will be added by the caller).
"""


def _client() -> OpenAI:
    return OpenAI()


def compile_page(source_text: str, source_path: str, model: str = DEFAULT_MODEL) -> PageDraft:
    """Compile a single raw source document into a wiki page draft."""
    client = _client()
    user_msg = (
        f"Source path: `{source_path}`\n\n"
        f"<source>\n{source_text}\n</source>\n\n"
        "Produce the wiki article JSON now."
    )
    resp = client.chat.completions.create(
        model=model,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
        ],
    )
    text = resp.choices[0].message.content or ""
    text = text.strip()
    if text.startswith("```"):
        text = text.strip("`")
        if text.startswith("json"):
            text = text[4:]
        text = text.strip()
        if text.endswith("```"):
            text = text[:-3].strip()
    data = json.loads(text)
    return PageDraft(
        title=data["title"],
        categories=[c.strip() for c in data.get("categories", []) if c.strip()],
        summary=data["summary"],
        body_markdown=data["body_markdown"],
        related_terms=[t.strip() for t in data.get("related_terms", []) if t.strip()],
        aliases=[a.strip() for a in data.get("aliases", []) if a.strip()],
    )
