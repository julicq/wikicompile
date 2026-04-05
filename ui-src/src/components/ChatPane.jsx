import { useCallback, useEffect, useRef, useState } from 'react';
import { api, streamChat } from '../lib/api.js';
import { renderChatMarkdown } from '../lib/markdown.js';

const SLASH_COMMANDS = [
  { cmd: '/search', args: '<query>', desc: 'Full-text search across the wiki', action: 'search' },
  { cmd: '/clip', args: '<url>', desc: 'Clip a URL into raw/ and compile', action: 'clip' },
  { cmd: '/compile', args: '', desc: 'Compile new or changed sources', action: 'compile' },
  { cmd: '/stubs', args: '', desc: 'Generate stub pages for frequent dangling links', action: 'stubs' },
  { cmd: '/lint', args: '', desc: 'Find dangling wikilinks and orphan pages', action: 'lint' },
  { cmd: '/link-repair', args: '', desc: 'Auto-map dangling links to existing pages', action: 'link-repair' },
  { cmd: '/backfill-aliases', args: '', desc: 'Ask LLM to emit aliases for every page', action: 'backfill-aliases' },
  { cmd: '/alias', args: '<target> <page_key>', desc: 'Manually alias a target to a page', action: 'alias' },
];

const EMPTY_PROMPTS = [
  "Compare DPR, ColBERT, and BM25 — what indexing structure does each use?",
  "Trace the evolution from REALM through Atlas. What changed at each step?",
  "How does Self-RAG decide when to retrieve?",
];

export default function ChatPane({
  session,
  sessions,
  reloadTick,
  onOpenPage,
  onSessionChange,
  onNewSession,
  onSessionChanged,
  onSlashCommand,
}) {
  const [sessionData, setSessionData] = useState(null);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [streamSources, setStreamSources] = useState([]);
  const [retrieving, setRetrieving] = useState(false);
  const [palette, setPalette] = useState({ open: false, filter: '', focused: 0 });
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [slashResult, setSlashResult] = useState(null); // inline result card for /search
  const messagesRef = useRef(null);
  const inputRef = useRef(null);
  const [expandedSources, setExpandedSources] = useState(new Set());

  // Load session turns
  const loadSession = useCallback(async () => {
    try {
      const data = await api.session(session);
      setSessionData(data);
    } catch {
      setSessionData({ name: session, turns: [], seen_pages: [], summary: '', summarized_turns: 0 });
    }
  }, [session]);

  useEffect(() => {
    loadSession();
  }, [loadSession, reloadTick]);

  // Auto-scroll to bottom when content grows
  useEffect(() => {
    if (messagesRef.current) {
      messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
    }
  }, [sessionData?.turns?.length, streamText, streaming, slashResult]);

  // Autoresize textarea
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, [input]);

  // Restore focus to composer when streaming ends (textarea was disabled).
  useEffect(() => {
    if (!streaming && inputRef.current) {
      inputRef.current.focus();
    }
  }, [streaming]);

  // Handle slash-command detection: palette only while typing the command name
  // (before the first space). Once they're typing args, close the palette so
  // Enter submits the full command instead of re-selecting /search.
  useEffect(() => {
    if (input.startsWith('/') && !input.includes(' ')) {
      const filter = input.slice(1).toLowerCase();
      setPalette({ open: true, filter, focused: 0 });
    } else {
      setPalette((p) => (p.open ? { open: false, filter: '', focused: 0 } : p));
    }
  }, [input]);

  const filteredCommands = SLASH_COMMANDS.filter(
    (c) =>
      palette.filter === '' ||
      c.cmd.slice(1).startsWith(palette.filter.split(' ')[0]),
  );

  const runSlashCommand = async (commandLine) => {
    const [cmd, ...args] = commandLine.trim().split(/\s+/);
    const rest = args.join(' ');
    switch (cmd) {
      case '/search': {
        if (!rest) {
          setSlashResult({ title: 'search', body: 'Usage: /search <query>', num: shortNum() });
          return;
        }
        const hits = await api.search(rest, 10);
        setSlashResult({
          title: `search · "${rest}"`,
          num: shortNum(),
          hits,
        });
        break;
      }
      case '/clip': {
        onSlashCommand('clip', { url: rest });
        break;
      }
      case '/compile':
        onSlashCommand('compile');
        break;
      case '/stubs':
        onSlashCommand('stubs');
        break;
      case '/lint':
        onSlashCommand('lint');
        break;
      case '/link-repair':
        onSlashCommand('link-repair');
        break;
      case '/backfill-aliases':
        onSlashCommand('backfill-aliases');
        break;
      case '/alias': {
        const [target, pageKey] = args;
        if (!target || !pageKey) {
          setSlashResult({ title: 'alias', body: 'Usage: /alias <target> <page_key>', num: shortNum() });
          return;
        }
        try {
          await api.aliasSet(target, pageKey);
          setSlashResult({ title: 'alias', body: `Aliased "${target}" → ${pageKey}`, num: shortNum() });
        } catch (err) {
          setSlashResult({ title: 'alias · error', body: String(err), num: shortNum() });
        }
        break;
      }
      default:
        setSlashResult({ title: 'unknown', body: `Unknown command: ${cmd}`, num: shortNum() });
    }
  };

  const submit = async (text) => {
    const q = text.trim();
    if (!q || streaming) return;
    if (q.startsWith('/')) {
      setInput('');
      setPalette({ open: false, filter: '', focused: 0 });
      await runSlashCommand(q);
      return;
    }
    setInput('');
    setStreaming(true);
    setRetrieving(true);
    setStreamText('');
    setStreamSources([]);
    setSlashResult(null);

    // Optimistically append the user turn.
    setSessionData((prev) => ({
      ...prev,
      turns: [
        ...(prev?.turns || []),
        { role: 'user', content: q, sources: [], created_at: new Date().toISOString() },
      ],
    }));

    await streamChat(session, q, {
      onChunk: (t) => {
        setRetrieving(false);
        setStreamText((prev) => prev + t);
      },
      onDone: (meta) => {
        setStreaming(false);
        setStreamSources(meta.sources || []);
        // Commit the streamed message into sessionData, then clear.
        setSessionData((prev) => ({
          ...prev,
          turns: [
            ...(prev?.turns || []),
            {
              role: 'assistant',
              content: streamTextBufferRef.current,
              sources: meta.sources || [],
              created_at: new Date().toISOString(),
            },
          ],
        }));
        setStreamText('');
        setStreamSources([]);
        onSessionChanged?.();
        loadSession();
      },
      onError: (err) => {
        setStreaming(false);
        setRetrieving(false);
        setStreamText('');
        setSessionData((prev) => ({
          ...prev,
          turns: [
            ...(prev?.turns || []),
            {
              role: 'assistant',
              content: `_Error: ${err.message}_`,
              sources: [],
              created_at: new Date().toISOString(),
            },
          ],
        }));
      },
    });
  };

  // Stash the latest stream text via ref so onDone can commit it.
  const streamTextBufferRef = useRef('');
  useEffect(() => {
    streamTextBufferRef.current = streamText;
  }, [streamText]);

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (palette.open && filteredCommands.length > 0) {
        const chosen = filteredCommands[palette.focused];
        setInput(`${chosen.cmd} `);
        inputRef.current?.focus();
        return;
      }
      submit(input);
    } else if (e.key === 'ArrowDown' && palette.open) {
      e.preventDefault();
      setPalette((p) => ({ ...p, focused: Math.min(p.focused + 1, filteredCommands.length - 1) }));
    } else if (e.key === 'ArrowUp' && palette.open) {
      e.preventDefault();
      setPalette((p) => ({ ...p, focused: Math.max(p.focused - 1, 0) }));
    } else if (e.key === 'Escape') {
      setPalette({ open: false, filter: '', focused: 0 });
    }
  };

  // Close session menu on outside click
  useEffect(() => {
    const handler = (e) => {
      if (!e.target.closest('.chat__session')) setSessionMenuOpen(false);
    };
    if (sessionMenuOpen) {
      document.addEventListener('click', handler);
      return () => document.removeEventListener('click', handler);
    }
  }, [sessionMenuOpen]);

  const toggleSources = (idx) => {
    setExpandedSources((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const handleCitationClick = (e) => {
    const citation = e.target.closest('.citation');
    if (!citation) return;
    e.preventDefault();
    const key = citation.dataset.pageKey;
    if (key) onOpenPage(key);
  };

  const turns = sessionData?.turns || [];
  const hasHistory = turns.length > 0 || streaming || slashResult;

  return (
    <main className="chat">
      <header className="chat__header">
        <div className="chat__session" style={{ position: 'relative' }}>
          <span className="chat__session-label">Session</span>
          <span
            className="chat__session-name chat__session-name-btn"
            onClick={(e) => {
              e.stopPropagation();
              setSessionMenuOpen((v) => !v);
            }}
          >
            {session}
          </span>
          {sessionMenuOpen && (
            <div className="session-menu">
              <div className="session-menu__head">Switch session</div>
              {sessions.map((s, i) => (
                <div
                  key={s.name}
                  className="session-menu__item"
                  onClick={() => {
                    onSessionChange(s.name);
                    setSessionMenuOpen(false);
                  }}
                >
                  <span className="session-menu__item-num">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <span className="session-menu__item-name">{s.name}</span>
                  <span className="session-menu__item-turns">{s.turns} turns</span>
                </div>
              ))}
              <button
                className="session-menu__new"
                onClick={() => {
                  setSessionMenuOpen(false);
                  onNewSession();
                }}
              >
                New session
              </button>
            </div>
          )}
        </div>
        <div className="chat__session-meta">
          <span>
            {turns.length} turns
          </span>
          {sessionData?.summarized_turns > 0 && (
            <span>{sessionData.summarized_turns} summarized</span>
          )}
          <span>{sessionData?.seen_pages?.length || 0} pages in context</span>
        </div>
      </header>

      <div
        className="chat__messages"
        ref={messagesRef}
        onClick={handleCitationClick}
      >
        {!hasHistory && (
          <div className="chat__empty">
            <div className="chat__empty-mark">⁂</div>
            <div className="chat__empty-title">The Reading Room is quiet.</div>
            <div className="chat__empty-body">
              Ask a question about the corpus. Answers will cite their sources,
              and citations open the full text in the reader. Slash commands
              (<code style={{ color: 'var(--brass)', fontFamily: 'var(--font-mono)', fontSize: 13 }}>/</code>)
              drive ingest and housekeeping.
            </div>
            <div className="chat__empty-prompts">
              {EMPTY_PROMPTS.map((prompt) => (
                <div
                  key={prompt}
                  className="chat__empty-prompt"
                  onClick={() => submit(prompt)}
                >
                  {prompt}
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="chat__messages-inner">
          {turns.map((turn, i) => (
            <Turn
              key={i}
              turn={turn}
              index={i}
              expanded={expandedSources.has(i)}
              onToggleSources={() => toggleSources(i)}
              onOpenPage={onOpenPage}
            />
          ))}
          {streaming && (
            <div className="message message--assistant">
              <div className="message__marker">
                <span className="message__num">
                  N°{String(turns.length + 1).padStart(3, '0')}
                </span>
                <span className="message__rule" />
              </div>
              <div className="message__content">
                {retrieving && (
                  <div className="retrieval-indicator">
                    <span>Consulting the catalog</span>
                    <span className="retrieval-indicator__dots">
                      <span className="retrieval-indicator__dot" />
                      <span className="retrieval-indicator__dot" />
                      <span className="retrieval-indicator__dot" />
                    </span>
                  </div>
                )}
                {streamText && (
                  <div
                    className="message__prose"
                    dangerouslySetInnerHTML={{
                      __html:
                        renderChatMarkdown(streamText, onOpenPage).html +
                        '<span class="streaming-cursor"></span>',
                    }}
                  />
                )}
              </div>
            </div>
          )}
          {slashResult && <SlashResultCard result={slashResult} onOpenPage={onOpenPage} />}
        </div>
      </div>

      <div className="composer">
        <div className="composer__inner">
          {palette.open && filteredCommands.length > 0 && (
            <div className="command-palette">
              <div className="command-palette__head">
                <span>Slash commands</span>
                <span style={{ color: 'var(--paper-faint)' }}>
                  ↑↓ to navigate · enter to select · esc to close
                </span>
              </div>
              {filteredCommands.map((c, i) => (
                <div
                  key={c.cmd}
                  className={`command-palette__item ${i === palette.focused ? 'focused' : ''}`}
                  onClick={() => {
                    setInput(`${c.cmd} `);
                    setPalette({ open: false, filter: '', focused: 0 });
                    inputRef.current?.focus();
                  }}
                >
                  <span className="command-palette__item-cmd">{c.cmd}</span>
                  <span className="command-palette__item-desc">{c.desc}</span>
                  <span className="command-palette__item-args">{c.args}</span>
                </div>
              ))}
            </div>
          )}
          <div className="composer__field">
            <span className="composer__mark">?</span>
            <textarea
              ref={inputRef}
              className="composer__input"
              placeholder="Ask the wiki, or type / for commands…"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={1}
              disabled={streaming}
            />
            <button
              className="composer__submit"
              onClick={() => submit(input)}
              disabled={!input.trim() || streaming}
            >
              Send <span className="composer__submit-key">↵</span>
            </button>
          </div>
          <div className="composer__hint">
            <span>
              {streaming ? 'Streaming…' : 'Ready'}
            </span>
            <div className="composer__hint-keys">
              <span>
                <span className="composer__hint-key-combo">/</span> commands
              </span>
              <span>
                <span className="composer__hint-key-combo">↵</span> send
              </span>
              <span>
                <span className="composer__hint-key-combo">⇧↵</span> newline
              </span>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

function Turn({ turn, index, expanded, onToggleSources, onOpenPage }) {
  if (turn.role === 'user') {
    return (
      <div className="message message--user">
        <div className="message__head">
          <span className="message__role">Query</span>
          <span className="message__num">
            N°{String(index + 1).padStart(3, '0')}
          </span>
        </div>
        <div className="message__body">{turn.content}</div>
      </div>
    );
  }

  const { html } = renderChatMarkdown(turn.content, onOpenPage);
  const sources = turn.sources || [];

  return (
    <div className="message message--assistant">
      <div className="message__marker">
        <span className="message__num">
          N°{String(index + 1).padStart(3, '0')}
        </span>
        <span className="message__rule" />
      </div>
      <div className="message__content">
        <div
          className="message__prose"
          dangerouslySetInnerHTML={{ __html: html }}
        />
        {sources.length > 0 && (
          <div className={`message__sources ${expanded ? 'expanded' : ''}`}>
            <div className="message__sources-head" onClick={onToggleSources}>
              <span className="message__sources-label">Sources</span>
              <span className="message__sources-count">
                {String(sources.length).padStart(2, '0')}
              </span>
              <span className="message__sources-toggle">›</span>
            </div>
            <div className="message__sources-list">
              {sources.map((key, i) => (
                <div
                  key={key}
                  className="message__source-entry"
                  onClick={() => onOpenPage(key)}
                >
                  <span className="message__source-num">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <span className="message__source-key">{key}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function SlashResultCard({ result, onOpenPage }) {
  return (
    <div className="system-card">
      <div className="system-card__head">
        <span className="system-card__title">command · {result.title}</span>
        <span className="system-card__num">N°{result.num}</span>
      </div>
      <div className="system-card__body">
        {result.body && <pre>{result.body}</pre>}
        {result.hits && result.hits.length === 0 && (
          <div style={{ color: 'var(--paper-muted)', fontStyle: 'italic', fontFamily: 'var(--font-body)', fontSize: 13 }}>
            No matches in the corpus.
          </div>
        )}
        {result.hits && result.hits.length > 0 && (
          <div>
            {result.hits.map((h, i) => (
              <div
                key={h.page_key}
                className="system-card__row"
                onClick={() => onOpenPage(h.page_key)}
                style={{ cursor: 'pointer' }}
              >
                <span className="system-card__row-label">
                  {String(i + 1).padStart(2, '0')} · {h.score}
                </span>
                <span className="system-card__row-value">{h.title}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function shortNum() {
  return String(Date.now()).slice(-4);
}
