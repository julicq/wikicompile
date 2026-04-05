import { useCallback, useEffect, useState } from 'react';
import { api } from './lib/api.js';
import LibrarySidebar from './components/LibrarySidebar.jsx';
import ChatPane from './components/ChatPane.jsx';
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
