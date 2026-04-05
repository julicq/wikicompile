import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { renderWikiPage } from '../lib/markdown.js';

export default function PageReader({ pageKey, pages, onOpenPage, onClose }) {
  const [markdown, setMarkdown] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    api
      .page(pageKey)
      .then((r) => setMarkdown(r.markdown))
      .catch((err) => setMarkdown(`# Error\n\n${err.message}`))
      .finally(() => setLoading(false));
  }, [pageKey]);

  const meta = pages.find((p) => p.page_key === pageKey);
  const title = meta?.title || pageKey;
  const firstCategory = meta?.categories?.[0];

  const handleClick = (e) => {
    const link = e.target.closest('.wikilink');
    if (!link) return;
    e.preventDefault();
    const key = link.dataset.pageKey;
    if (!key) return;

    // Resolve to a real page_key. If not a real page, ignore.
    const resolved = resolveTarget(key, pages);
    if (resolved) {
      onOpenPage(resolved);
    } else {
      // mark as missing visually
      link.classList.add('wikilink--missing');
    }
  };

  const html = renderWikiPage(markdown || '');

  return (
    <aside className="reader" onClick={handleClick}>
      <header className="reader__header">
        <div className="reader__breadcrumb">
          <div className="reader__breadcrumb-path">
            {firstCategory ? (
              <>
                {firstCategory}
                <span className="reader__breadcrumb-sep">›</span>
              </>
            ) : null}
            <span className="reader__key">{pageKey}</span>
            {meta?.is_stub && (
              <>
                {' '}
                <span
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 9,
                    color: 'var(--rubric)',
                    border: '1px solid var(--rubric-deep)',
                    padding: '1px 5px',
                    marginLeft: 4,
                  }}
                >
                  STUB
                </span>
              </>
            )}
          </div>
        </div>
        <button className="reader__close" onClick={onClose} title="Close (esc)">
          ✕
        </button>
      </header>
      <div className="reader__body">
        {loading ? (
          <div className="running">
            <span>Loading</span>
            <span className="running__bar" />
          </div>
        ) : (
          <div
            className="reader__content"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </div>
    </aside>
  );
}

// Accept either an exact page_key (pages/foo) or a short term that needs resolving.
function resolveTarget(target, pages) {
  if (pages.find((p) => p.page_key === target)) return target;
  // Try common prefixes.
  const candidates = [
    `pages/${slugify(target)}`,
    `stubs/${slugify(target)}`,
    `categories/${target}`,
  ];
  for (const c of candidates) {
    if (pages.find((p) => p.page_key === c)) return c;
  }
  return null;
}

function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
