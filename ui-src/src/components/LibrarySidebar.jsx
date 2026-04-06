import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

const ADMIN_BUTTONS = [
  { kind: 'compile', label: 'Compile' },
  { kind: 'stubs', label: 'Stubs' },
  { kind: 'lint', label: 'Lint' },
  { kind: 'link-repair', label: 'Repair' },
  { kind: 'backfill-aliases', label: 'Backfill' },
  { kind: 'clip', label: 'Clip URL' },
];

const ACCEPTED_EXTENSIONS = ['.md', '.txt', '.markdown', '.rst', '.org', '.html', '.htm', '.pdf'];

export default function LibrarySidebar({
  info,
  pages,
  categories,
  sessions,
  activeSession,
  collapsed,
  onToggleCollapse,
  onOpenPage,
  onSelectSession,
  onDeleteSession,
  onAdminAction,
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [expandedCats, setExpandedCats] = useState(new Set());
  const searchBoxRef = useRef(null);
  const fileInputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploadState, setUploadState] = useState(null); // null | 'uploading' | { saved, rejected }
  const dragCounter = useRef(0);

  const handleFiles = useCallback(async (fileList) => {
    const files = Array.from(fileList).filter((f) => {
      const ext = '.' + f.name.split('.').pop().toLowerCase();
      return ACCEPTED_EXTENSIONS.includes(ext);
    });
    if (files.length === 0) {
      setUploadState({ saved: [], rejected: [{ name: '(all files)', reason: 'no supported formats' }] });
      setTimeout(() => setUploadState(null), 3000);
      return;
    }
    setUploadState('uploading');
    try {
      const result = await api.upload(files);
      setUploadState(result);
      setTimeout(() => setUploadState(null), 4000);
    } catch (err) {
      setUploadState({ saved: [], rejected: [{ name: 'upload', reason: String(err) }] });
      setTimeout(() => setUploadState(null), 4000);
    }
  }, []);

  // Global drag-and-drop (works even when sidebar is collapsed)
  useEffect(() => {
    const onDragEnter = (e) => {
      e.preventDefault();
      dragCounter.current++;
      if (dragCounter.current === 1) setDragOver(true);
    };
    const onDragOver = (e) => e.preventDefault();
    const onDragLeave = (e) => {
      e.preventDefault();
      dragCounter.current--;
      if (dragCounter.current <= 0) { dragCounter.current = 0; setDragOver(false); }
    };
    const onDrop = (e) => {
      e.preventDefault();
      dragCounter.current = 0;
      setDragOver(false);
      if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
    };
    document.addEventListener('dragenter', onDragEnter);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('dragleave', onDragLeave);
    document.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('dragenter', onDragEnter);
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('dragleave', onDragLeave);
      document.removeEventListener('drop', onDrop);
    };
  }, [handleFiles]);

  // Debounced search
  useEffect(() => {
    if (!query.trim()) {
      setResults([]);
      return;
    }
    setSearching(true);
    const t = setTimeout(async () => {
      try {
        const hits = await api.search(query, 12);
        setResults(hits);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 180);
    return () => clearTimeout(t);
  }, [query]);

  // Close search results on outside click
  useEffect(() => {
    const handler = (e) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target)) {
        setResults([]);
      }
    };
    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  }, []);

  const toggleCat = (name) => {
    setExpandedCats((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const pagesByCategory = (cat) =>
    pages.filter((p) => p.categories?.includes(cat));

  if (collapsed) {
    return (
      <aside className="library collapsed">
        <div className="library__rail">
          <button
            className="library__rail-icon"
            onClick={onToggleCollapse}
            title="Expand library"
          >
            ⟩
          </button>
          <span className="library__rail-icon">wikicompile</span>
        </div>
      </aside>
    );
  }

  return (
    <aside className="library">
      <header className="library__masthead">
        <div className="library__masthead-top">
          <div>
            <div className="library__wordmark">
              wiki<span className="library__wordmark-accent">compile</span>
            </div>
            <div className="library__subtitle">The Reading Room</div>
          </div>
          <button
            className="library__collapse-btn"
            onClick={onToggleCollapse}
            title="Collapse"
          >
            ⟨
          </button>
        </div>
        {info && (
          <div className="library__stats">
            <div className="library__stat">
              <div className="library__stat-value">{info.articles}</div>
              <div className="library__stat-label">Articles</div>
            </div>
            <div className="library__stat">
              <div className="library__stat-value">{info.stubs}</div>
              <div className="library__stat-label">Stubs</div>
            </div>
            <div className="library__stat">
              <div className="library__stat-value">{info.categories}</div>
              <div className="library__stat-label">Categories</div>
            </div>
            <div className="library__stat">
              <div className="library__stat-value">{info.aliases}</div>
              <div className="library__stat-label">Aliases</div>
            </div>
          </div>
        )}
      </header>

      <div className="library__search" ref={searchBoxRef}>
        <span className="library__search-icon">⌕</span>
        <input
          className="library__search-input"
          placeholder="search the stacks…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onFocus={() => query && results.length && setResults([...results])}
        />
        {results.length > 0 && (
          <div className="library__search-results">
            {results.map((h, i) => (
              <div
                key={h.page_key}
                className="library__search-result"
                onClick={() => {
                  onOpenPage(h.page_key);
                  setResults([]);
                  setQuery('');
                }}
              >
                <span className="library__search-result-num">
                  {String(i + 1).padStart(2, '0')}
                </span>
                <span className="library__search-result-title">{h.title}</span>
                <span className="library__search-result-score">{h.score}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="library__body">
        <section className="library__section">
          <div className="library__section-header">
            <span>Sessions</span>
            <span className="library__section-action" title="New session" onClick={() => onSelectSession(
              window.prompt('Session name:', `session-${String(Date.now()).slice(-6)}`) || 'default',
            )}>+ new</span>
          </div>
          <div className="library__sessions">
            {sessions.length === 0 && (
              <div className="library__session">
                <span className="library__session-num">—</span>
                <span
                  className="library__session-name"
                  style={{ color: 'var(--paper-muted)', fontStyle: 'italic', fontSize: 12 }}
                >
                  (no sessions yet)
                </span>
              </div>
            )}
            {sessions.map((s, i) => (
              <div
                key={s.name}
                className={`library__session ${s.name === activeSession ? 'active' : ''}`}
                onClick={() => onSelectSession(s.name)}
              >
                <span className="library__session-num">
                  {String(i + 1).padStart(2, '0')}
                </span>
                <span className="library__session-name">{s.name}</span>
                <span className="library__session-turns">{s.turns}t</span>
                <button
                  className="library__session-delete"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteSession(s.name);
                  }}
                  title="Delete session"
                >
                  ✕
                </button>
              </div>
            ))}
            {!sessions.find((s) => s.name === activeSession) && (
              <div className="library__session active">
                <span className="library__session-num">
                  {String(sessions.length + 1).padStart(2, '0')}
                </span>
                <span className="library__session-name">{activeSession}</span>
                <span className="library__session-turns">new</span>
              </div>
            )}
          </div>
        </section>

        <section className="library__section">
          <div className="library__section-header">
            <span>Categories</span>
          </div>
          <div className="library__categories">
            {categories.map((c) => {
              const expanded = expandedCats.has(c.name);
              return (
                <div
                  key={c.name}
                  className={`library__category ${expanded ? 'expanded' : ''}`}
                >
                  <div
                    className="library__category-head"
                    onClick={() => toggleCat(c.name)}
                  >
                    <span className="library__category-chevron">›</span>
                    <span className="library__category-name">{c.name}</span>
                    <span className="library__category-count">{c.article_count}</span>
                  </div>
                  {expanded && (
                    <div style={{ padding: '2px 0 6px 28px' }}>
                      {pagesByCategory(c.name).map((p, i) => (
                        <div
                          key={p.page_key}
                          onClick={() => onOpenPage(p.page_key)}
                          style={{
                            display: 'flex',
                            gap: 8,
                            padding: '4px 18px 4px 0',
                            cursor: 'pointer',
                            fontSize: 12,
                            color: 'var(--paper-secondary)',
                          }}
                        >
                          <span
                            style={{
                              fontFamily: 'var(--font-mono)',
                              fontSize: 9,
                              color: 'var(--paper-whisper)',
                              minWidth: 18,
                            }}
                          >
                            {String(i + 1).padStart(2, '0')}
                          </span>
                          <span
                            style={{
                              flex: 1,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {p.title}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <div className="library__dropzone-area">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ACCEPTED_EXTENSIONS.join(',')}
          style={{ display: 'none' }}
          onChange={(e) => { if (e.target.files.length) handleFiles(e.target.files); e.target.value = ''; }}
        />
        <button
          className="library__dropzone-btn"
          onClick={() => fileInputRef.current?.click()}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
          Upload files
        </button>
        {uploadState === 'uploading' && (
          <div className="library__upload-status uploading">Uploading...</div>
        )}
        {uploadState && uploadState !== 'uploading' && (
          <div className="library__upload-status">
            {uploadState.saved.length > 0 && (
              <span className="library__upload-ok">
                {uploadState.saved.length} file{uploadState.saved.length > 1 ? 's' : ''} added
              </span>
            )}
            {uploadState.rejected.length > 0 && (
              <span className="library__upload-err">
                {uploadState.rejected.length} rejected
              </span>
            )}
          </div>
        )}
      </div>

      <div className="library__actions">
        {ADMIN_BUTTONS.map((b) => (
          <button
            key={b.kind}
            className="library__action-btn"
            onClick={() => onAdminAction(b.kind)}
          >
            {b.label}
          </button>
        ))}
      </div>

      {dragOver && (
        <div className="dropzone-overlay">
          <div className="dropzone-overlay__inner">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            <div className="dropzone-overlay__text">Drop files into raw/</div>
            <div className="dropzone-overlay__hint">.pdf .md .txt .html .rst .org</div>
          </div>
        </div>
      )}
    </aside>
  );
}
