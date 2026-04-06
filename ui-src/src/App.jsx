import { useCallback, useEffect, useState } from 'react';
import { api } from './lib/api.js';
import LibrarySidebar from './components/LibrarySidebar.jsx';
import ChatPane from './components/ChatPane.jsx';
import GraphView from './components/GraphView.jsx';
import PageReader from './components/PageReader.jsx';
import AdminModal from './components/AdminModal.jsx';

export default function App() {
  const [info, setInfo] = useState(null);
  const [pages, setPages] = useState([]);
  const [categories, setCategories] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [activeSession, setActiveSession] = useState('default');
  const [readerPageKey, setReaderPageKey] = useState(null);
  const [adminModal, setAdminModal] = useState(null); // { kind, ... }
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sessionReloadTick, setSessionReloadTick] = useState(0);
  const [centerView, setCenterView] = useState('chat'); // 'chat' | 'graph'

  const reloadCorpus = useCallback(async () => {
    const [i, p, c, s] = await Promise.all([
      api.info(),
      api.pages(),
      api.categories(),
      api.sessions(),
    ]);
    setInfo(i);
    setPages(p);
    setCategories(c);
    setSessions(s);
  }, []);

  useEffect(() => {
    reloadCorpus();
  }, [reloadCorpus]);

  const reloadSessions = useCallback(async () => {
    const s = await api.sessions();
    setSessions(s);
  }, []);

  const handleOpenPage = useCallback((pageKey) => {
    setReaderPageKey(pageKey);
  }, []);

  const handleCloseReader = useCallback(() => {
    setReaderPageKey(null);
  }, []);

  const handleSessionChange = useCallback((name) => {
    setActiveSession(name);
    setSessionReloadTick((t) => t + 1);
  }, []);

  const handleNewSession = useCallback(() => {
    const name = window.prompt(
      'New session name:',
      `session-${String(Date.now()).slice(-6)}`,
    );
    if (!name) return;
    setActiveSession(name.trim() || 'default');
    setSessionReloadTick((t) => t + 1);
    setTimeout(reloadSessions, 200);
  }, [reloadSessions]);

  const handleDeleteSession = useCallback(
    async (name) => {
      if (!window.confirm(`Delete session "${name}"?`)) return;
      await api.deleteSession(name);
      if (activeSession === name) setActiveSession('default');
      reloadSessions();
    },
    [activeSession, reloadSessions],
  );

  const handleAdminAction = useCallback((kind) => {
    setAdminModal({ kind });
  }, []);

  const handleSessionChanged = useCallback(() => {
    // Called after each chat turn; refresh session list.
    reloadSessions();
  }, [reloadSessions]);

  const classes = ['reading-room'];
  if (readerPageKey) classes.push('reader-open');
  if (sidebarCollapsed) classes.push('sidebar-collapsed');

  return (
    <div className={classes.join(' ')}>
      <LibrarySidebar
        info={info}
        pages={pages}
        categories={categories}
        sessions={sessions}
        activeSession={activeSession}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        onOpenPage={handleOpenPage}
        onSelectSession={handleSessionChange}
        onDeleteSession={handleDeleteSession}
        onAdminAction={handleAdminAction}
      />
      <div className="center-pane">
        <div className="view-toggle">
          <button
            className={`view-toggle__btn ${centerView === 'chat' ? 'active' : ''}`}
            onClick={() => setCenterView('chat')}
            title="Chat"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </button>
          <button
            className={`view-toggle__btn ${centerView === 'graph' ? 'active' : ''}`}
            onClick={() => setCenterView('graph')}
            title="Knowledge graph"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <circle cx="6" cy="6" r="3" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <circle cx="18" cy="18" r="3" />
              <line x1="8.5" y1="7.5" x2="15.5" y2="16.5" />
              <line x1="15.5" y1="7.5" x2="8.5" y2="16.5" />
              <line x1="6" y1="9" x2="6" y2="15" />
              <line x1="18" y1="9" x2="18" y2="15" />
            </svg>
          </button>
        </div>
        {centerView === 'chat' ? (
          <ChatPane
            session={activeSession}
            sessions={sessions}
            reloadTick={sessionReloadTick}
            onOpenPage={handleOpenPage}
            onSessionChange={handleSessionChange}
            onNewSession={handleNewSession}
            onSessionChanged={handleSessionChanged}
            onSlashCommand={handleAdminAction}
          />
        ) : (
          <GraphView onOpenPage={handleOpenPage} />
        )}
      </div>
      {readerPageKey && (
        <PageReader
          pageKey={readerPageKey}
          pages={pages}
          onOpenPage={handleOpenPage}
          onClose={handleCloseReader}
        />
      )}
      {adminModal && (
        <AdminModal
          modal={adminModal}
          onClose={() => {
            setAdminModal(null);
            reloadCorpus();
          }}
        />
      )}
    </div>
  );
}
