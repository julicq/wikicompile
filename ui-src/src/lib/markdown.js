// Markdown rendering with wikilink and citation handling.
// Output is sanitized with DOMPurify before being injected via dangerouslySetInnerHTML,
// because the input comes from LLM output that could be influenced by user-controlled
// source documents (prompt injection via a malicious page in raw/ could try to emit
// <script> or <img onerror> content).
import { marked } from 'marked';
import DOMPurify from 'dompurify';

marked.setOptions({
  gfm: true,
  breaks: false,
  headerIds: false,
  mangle: false,
});

// Keep our citation/wikilink anchors while stripping anything dangerous.
const PURIFY_CONFIG = {
  ADD_ATTR: ['data-page-key', 'data-n'],
  FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input'],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus'],
};

function sanitize(html) {
  return DOMPurify.sanitize(html, PURIFY_CONFIG);
}

/**
 * Extract page_keys from an assistant message. Citations look like `[[pages/foo]]`.
 * Returns unique list in order of appearance.
 */
export function extractCitations(text) {
  const re = /\[\[(pages\/[^\]|]+|stubs\/[^\]|]+|categories\/[^\]|]+)(?:\|[^\]]*)?\]\]/g;
  const seen = new Set();
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    const key = m[1].trim();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/**
 * Render assistant message markdown. Wikilinks [[pages/xxx]] are replaced with
 * clickable citation footnote markers [N] where N is the citation index.
 */
export function renderChatMarkdown(text, onCiteClick) {
  // Number citations in order of first appearance.
  const citations = extractCitations(text);
  const index = new Map(citations.map((key, i) => [key, i + 1]));

  // Replace [[pages/xxx]] with a placeholder token we can post-process after marked.
  const tokenized = text.replace(
    /\[\[((?:pages|stubs|categories)\/[^\]|]+)(?:\|[^\]]*)?\]\]/g,
    (_match, key) => {
      const n = index.get(key.trim());
      return `{{CITE:${n}:${key.trim()}}}`;
    },
  );

  let html = marked.parse(tokenized);
  // Now replace our tokens with anchor tags.
  html = html.replace(/\{\{CITE:(\d+):([^}]+)\}\}/g, (_m, n, key) => {
    const safeKey = String(key).replace(/"/g, '&quot;');
    return `<a class="citation" data-page-key="${safeKey}" data-n="${n}" href="#">${n}</a>`;
  });
  return { html: sanitize(html), citations };
}

/**
 * Render a wiki page's markdown (from /api/pages/{key}).
 * Wikilinks become clickable elements that re-open another page in the reader.
 */
export function renderWikiPage(text) {
  // Replace [[key|label]] or [[key]] with inline anchor tags.
  const tokenized = text.replace(
    /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g,
    (_m, key, label) => {
      const cleanKey = key.trim();
      const display = (label ? label.trim() : cleanKey).replace(/</g, '&lt;');
      return `{{WIKILINK:${cleanKey}:${display}}}`;
    },
  );
  let html = marked.parse(tokenized);
  html = html.replace(/\{\{WIKILINK:([^:]+):([^}]+)\}\}/g, (_m, key, display) => {
    const safeKey = String(key).replace(/"/g, '&quot;');
    return `<a class="wikilink" data-page-key="${safeKey}" href="#">${display}</a>`;
  });
  return sanitize(html);
}
