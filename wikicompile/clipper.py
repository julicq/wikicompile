"""Fetch a web page (and optionally its images) into raw/clipped/."""
from __future__ import annotations

import re
import urllib.parse
import urllib.request
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path


USER_AGENT = "wikicompile/0.1 (+https://github.com/)"
FETCH_TIMEOUT = 20  # seconds
MAX_IMAGE_BYTES = 10 * 1024 * 1024
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"}


@dataclass
class ClipResult:
    url: str
    html_path: Path
    title: str | None
    images_downloaded: int
    images_skipped: int


class _ImgCollector(HTMLParser):
    """Collect <img src=...> URLs from an HTML document."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.images: list[str] = []

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag != "img":
            return
        for name, value in attrs:
            if name == "src" and value:
                self.images.append(value)
                return


class _TitleExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._in_title = False
        self.title: str | None = None

    def handle_starttag(self, tag: str, attrs) -> None:  # noqa: ARG002
        if tag == "title":
            self._in_title = True

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title and self.title is None:
            t = data.strip()
            if t:
                self.title = t


def _slugify(text: str) -> str:
    t = text.lower().strip()
    t = re.sub(r"[^a-z0-9\s-]", "", t)
    t = re.sub(r"[\s_-]+", "-", t).strip("-")
    return t[:80] or "untitled"


def _fetch(url: str, max_bytes: int | None = None) -> tuple[bytes, str]:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT) as resp:
        content_type = resp.headers.get("Content-Type", "")
        if max_bytes is not None:
            data = resp.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise ValueError(f"response exceeds {max_bytes} bytes")
        else:
            data = resp.read()
        return data, content_type


def _safe_image_name(image_url: str, index: int) -> str:
    parsed = urllib.parse.urlparse(image_url)
    name = Path(parsed.path).name or f"image-{index}"
    # strip query strings, keep suffix
    stem = Path(name).stem
    suffix = Path(name).suffix.lower()
    if suffix not in IMAGE_EXTENSIONS:
        suffix = ".bin"
    return f"{_slugify(stem) or f'image-{index}'}{suffix}"


def clip_url(url: str, root: Path, *, download_images: bool = True) -> ClipResult:
    """Download a URL into raw/clipped/<slug>/ and return metadata."""
    raw = root / "raw" / "clipped"
    raw.mkdir(parents=True, exist_ok=True)

    html_bytes, _content_type = _fetch(url)
    try:
        html_text = html_bytes.decode("utf-8")
    except UnicodeDecodeError:
        html_text = html_bytes.decode("utf-8", errors="replace")

    te = _TitleExtractor()
    te.feed(html_text)
    te.close()
    title = te.title

    slug = _slugify(title or urllib.parse.urlparse(url).path or url)
    page_dir = raw / slug
    page_dir.mkdir(parents=True, exist_ok=True)
    html_path = page_dir / "page.html"
    html_path.write_text(html_text, encoding="utf-8")

    downloaded = skipped = 0
    if download_images:
        ic = _ImgCollector()
        ic.feed(html_text)
        ic.close()
        images_dir = page_dir / "images"
        for i, src in enumerate(ic.images):
            abs_url = urllib.parse.urljoin(url, src)
            if urllib.parse.urlparse(abs_url).scheme not in {"http", "https"}:
                skipped += 1
                continue
            try:
                img_bytes, _ct = _fetch(abs_url, max_bytes=MAX_IMAGE_BYTES)
            except Exception:
                skipped += 1
                continue
            images_dir.mkdir(exist_ok=True)
            name = _safe_image_name(abs_url, i)
            out_path = images_dir / name
            # avoid clobbering on collision
            counter = 1
            while out_path.exists():
                out_path = images_dir / f"{out_path.stem}-{counter}{out_path.suffix}"
                counter += 1
            out_path.write_bytes(img_bytes)
            downloaded += 1

    return ClipResult(
        url=url,
        html_path=html_path,
        title=title,
        images_downloaded=downloaded,
        images_skipped=skipped,
    )
