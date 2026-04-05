import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';

const MODAL_CONFIG = {
  compile: {
    title: 'Compile',
    num: '01',
    description: 'Compile new or changed files in raw/ into wiki pages.',
    action: () => api.compile(),
    autoRun: true,
  },
  stubs: {
    title: 'Generate Stubs',
    num: '02',
    description: 'Create stub pages for frequent dangling wikilinks.',
    action: () => api.stubs(2, 10),
    autoRun: true,
  },
  lint: {
    title: 'Lint Wiki',
    num: '03',
    description: 'Find dangling wikilinks, orphan pages, and candidates.',
    action: () => api.lint(),
    autoRun: true,
  },
  'link-repair': {
    title: 'Link Repair',
    num: '04',
    description: 'Map dangling wikilinks to canonical pages via LLM aliases.',
    action: () => api.linkRepair(1),
    autoRun: true,
  },
  'backfill-aliases': {
    title: 'Backfill Aliases',
    num: '05',
    description: 'Ask the LLM to emit aliases for every page.',
    action: () => api.backfillAliases(false),
    autoRun: false, // expensive, user confirms
  },
  clip: {
    title: 'Clip URL',
    num: '06',
    description: 'Fetch a URL into raw/ and then compile it.',
    autoRun: false,
  },
};

export default function AdminModal({ modal, onClose }) {
  const cfg = MODAL_CONFIG[modal.kind];
  const [state, setState] = useState('idle'); // idle | running | done | error
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [formUrl, setFormUrl] = useState(modal.url || '');
  const [formImages, setFormImages] = useState(false);

  // Close on escape
  useEffect(() => {
    const h = (e) => e.key === 'Escape' && state !== 'running' && onClose();
    document.addEventListener('keydown', h);
    return () => document.removeEventListener('keydown', h);
  }, [onClose, state]);

  const run = async (actionFn) => {
    setState('running');
    setError(null);
    try {
      const res = await actionFn();
      setResult(res);
      setState('done');
    } catch (err) {
      setError(err.message || String(err));
      setState('error');
    }
  };

  useEffect(() => {
    if (cfg?.autoRun && state === 'idle') {
      run(cfg.action);
    }
  }, [cfg, state]);

  if (!cfg) return null;

  return (
    <div className="modal-scrim" onClick={(e) => e.target === e.currentTarget && state !== 'running' && onClose()}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header className="modal__header">
          <div className="modal__title-group">
            <span className="modal__num">N°{cfg.num}</span>
            <h2 className="modal__title">{cfg.title}</h2>
          </div>
          <button className="modal__close" onClick={onClose} disabled={state === 'running'}>
            ✕
          </button>
        </header>
        <div className="modal__body">
          <p style={{ color: 'var(--paper-secondary)', fontSize: 13, lineHeight: 1.6, marginBottom: 16 }}>
            {cfg.description}
          </p>

          {modal.kind === 'clip' && state !== 'running' && state !== 'done' && (
            <div>
              <div className="field">
                <label className="field__label">URL</label>
                <input
                  className="field__input"
                  value={formUrl}
                  onChange={(e) => setFormUrl(e.target.value)}
                  placeholder="https://en.wikipedia.org/wiki/..."
                  autoFocus
                />
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 12, color: 'var(--paper-secondary)' }}>
                <input
                  type="checkbox"
                  checked={formImages}
                  onChange={(e) => setFormImages(e.target.checked)}
                />
                download referenced images
              </label>
            </div>
          )}

          {state === 'running' && (
            <div className="running">
              <span>Running</span>
              <span className="running__bar" />
            </div>
          )}

          {state === 'done' && result && <ResultDisplay kind={modal.kind} result={result} />}
          {state === 'error' && (
            <div style={{ padding: '16px 0', color: 'var(--rubric-bright)', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
              Error: {error}
            </div>
          )}
        </div>
        <div className="modal__actions">
          {modal.kind === 'clip' && state !== 'running' && state !== 'done' && (
            <button
              className="btn btn--primary"
              onClick={() => run(() => api.clip(formUrl, formImages).then(async (r) => {
                // After clipping, auto-compile to ingest.
                const comp = await api.compile();
                return { clip: r, compile: comp };
              }))}
              disabled={!formUrl}
            >
              Clip & Compile
            </button>
          )}
          {cfg.kind === 'backfill-aliases' || modal.kind === 'backfill-aliases' ? (
            state === 'idle' && (
              <button className="btn btn--primary" onClick={() => run(cfg.action)}>
                Run
              </button>
            )
          ) : null}
          <button className="btn btn--ghost" onClick={onClose} disabled={state === 'running'}>
            {state === 'done' || state === 'error' ? 'Close' : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ResultDisplay({ kind, result }) {
  if (kind === 'compile') {
    return (
      <div>
        <CountsSummary counts={result.counts} />
        <ResultTable
          columns={['status', 'source', 'page', 'message']}
          rows={result.results.slice(0, 40)}
          getCell={(row, col) => {
            if (col === 'status') return <span className={`status-tag status-tag--${row.status}`}>{row.status}</span>;
            return row[col] || '—';
          }}
        />
        {result.results.length > 40 && (
          <div style={{ marginTop: 8, fontSize: 11, color: 'var(--paper-muted)', fontFamily: 'var(--font-mono)' }}>
            … {result.results.length - 40} more rows
          </div>
        )}
      </div>
    );
  }

  if (kind === 'stubs') {
    return (
      <div>
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--paper-secondary)' }}>
          Generated {result.results.length} stub(s).
        </div>
        <ResultTable
          columns={['status', 'term', 'page_key']}
          rows={result.results}
          getCell={(row, col) => {
            if (col === 'status') return <span className={`status-tag status-tag--${row.status === 'created' ? 'created' : 'skipped'}`}>{row.status}</span>;
            return row[col] || '—';
          }}
        />
      </div>
    );
  }

  if (kind === 'lint') {
    return (
      <div>
        <div style={{ display: 'flex', gap: 20, marginBottom: 14, fontFamily: 'var(--font-mono)', fontSize: 11 }}>
          <div>
            <div style={{ color: 'var(--paper-muted)', fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase' }}>Dangling</div>
            <div style={{ color: 'var(--rubric-bright)', fontSize: 20, fontFamily: 'var(--font-display)', fontWeight: 400 }}>
              {result.dangling_count}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--paper-muted)', fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase' }}>Orphans</div>
            <div style={{ color: 'var(--paper-primary)', fontSize: 20, fontFamily: 'var(--font-display)', fontWeight: 400 }}>
              {result.orphan_pages.length}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--paper-muted)', fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase' }}>Candidates</div>
            <div style={{ color: 'var(--brass)', fontSize: 20, fontFamily: 'var(--font-display)', fontWeight: 400 }}>
              {result.top_candidates.length}
            </div>
          </div>
        </div>
        {result.top_candidates.length > 0 && (
          <div style={{ marginTop: 16 }}>
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 9, color: 'var(--paper-muted)', textTransform: 'uppercase', letterSpacing: '0.12em', marginBottom: 6 }}>
              Top candidates for new articles
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {result.top_candidates.map((t) => (
                <span
                  key={t}
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 10,
                    padding: '3px 8px',
                    border: '1px solid var(--rule-hairline)',
                    color: 'var(--paper-secondary)',
                  }}
                >
                  {t}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  if (kind === 'link-repair') {
    const entries = Object.entries(result.mapped || {});
    return (
      <div>
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--paper-secondary)' }}>
          Mapped {entries.length} dangling targets · {result.unmapped_count} unmapped
        </div>
        <ResultTable
          columns={['target', 'page_key']}
          rows={entries.map(([target, page_key]) => ({ target, page_key }))}
          getCell={(row, col) => row[col]}
        />
      </div>
    );
  }

  if (kind === 'backfill-aliases') {
    const pageEntries = Object.entries(result.added || {});
    return (
      <div>
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--paper-secondary)' }}>
          Added aliases for {pageEntries.length} page(s)
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {pageEntries.map(([page, aliases]) => (
            <div key={page} style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
              <div style={{ color: 'var(--brass)', marginBottom: 3 }}>{page}</div>
              <div style={{ color: 'var(--paper-secondary)', paddingLeft: 12 }}>
                {aliases.join(' · ')}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (kind === 'clip') {
    return (
      <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
        <div style={{ color: 'var(--brass)', marginBottom: 6 }}>
          Clipped: {result.clip.title || '(no title)'}
        </div>
        <div style={{ color: 'var(--paper-secondary)', fontSize: 10, marginBottom: 12 }}>
          {result.clip.html_path}
        </div>
        {result.compile && <CountsSummary counts={result.compile.counts} />}
      </div>
    );
  }

  return (
    <pre style={{ fontSize: 11, color: 'var(--paper-secondary)', overflow: 'auto' }}>
      {JSON.stringify(result, null, 2)}
    </pre>
  );
}

function CountsSummary({ counts }) {
  return (
    <div style={{ display: 'flex', gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
      {Object.entries(counts || {}).map(([k, v]) => (
        <div key={k} style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
          <span style={{ fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 400, color: 'var(--paper-primary)' }}>
            {v}
          </span>
          <span className={`status-tag status-tag--${k}`}>{k}</span>
        </div>
      ))}
    </div>
  );
}

function ResultTable({ columns, rows, getCell }) {
  return (
    <table className="result-table">
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c}>{c}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {columns.map((c) => (
              <td key={c}>{getCell(row, c)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
