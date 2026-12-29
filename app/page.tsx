'use client';

import { useEffect, useState } from 'react';
import Sidebar from './components/Sidebar';
import RightSidebar from './components/RightSidebar';
import ChatView from './components/ChatView';
import OrgView from './components/OrgView';
import StatusView from './components/StatusView';
import ActivityView from './components/ActivityView';
import SettingsView from './components/SettingsView';
import AddAgentView from './components/AddAgentView';
import ConnectionsView from './components/ConnectionsView';

type Tab = 'chat' | 'org' | 'status' | 'activity' | 'add' | 'connections' | 'settings';

export default function Home() {
  const [tab, setTab] = useState<Tab>('chat');
  const [config, setConfig] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [token, setToken] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  async function refreshConfig() {
    const res = await fetch('/api/config');
    if (res.status === 401) {
      setNeedsAuth(true);
      setLoading(false);
      return;
    }
    const data = await res.json();
    setConfig(data);
    setNeedsAuth(false);
    setLoading(false);
  }

  async function bootstrap() {
    setLoading(true);
    await fetch('/api/session');
    await refreshConfig();
  }

  async function submitToken(event: React.FormEvent) {
    event.preventDefault();
    setAuthError(null);
    const res = await fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      setAuthError('That admin token was not accepted.');
      return;
    }
    setToken('');
    await refreshConfig();
  }

  useEffect(() => {
    bootstrap();
  }, []);

  if (loading) {
    return <div className="empty-state">Loading...</div>;
  }

  if (needsAuth) {
    return (
      <div className="empty-state">
        <h1>Dashboard locked</h1>
        <p>
          Enter the install admin token from <code>CEO_AGENT_ADMIN_TOKEN</code> in your <code>.env</code>.
        </p>
        <form onSubmit={submitToken}>
          <input
            type="password"
            value={token}
            onChange={e => setToken(e.target.value)}
            autoComplete="current-password"
            aria-label="Admin token"
          />
          <button type="submit">Unlock</button>
        </form>
        {authError && <p>{authError}</p>}
      </div>
    );
  }

  if (!config.configured) {
    return (
      <div className="empty-state">
        <h1>No CEO Agent found</h1>
        <p>
          Run <code>npm run setup</code> in your terminal first, then reload this page.
        </p>
      </div>
    );
  }

  return (
      <div className="app-shell">
        <Sidebar agentName={config.agentName} tab={tab} onSelect={setTab} />
        <main className="content">
          {tab === 'chat' && <ChatView config={config} onConfigChange={refreshConfig} />}
          {tab === 'org' && <OrgView />}
          {tab === 'status' && <StatusView />}
          {tab === 'activity' && <ActivityView />}
          {tab === 'add' && <AddAgentView onCreated={refreshConfig} />}
          {tab === 'connections' && <ConnectionsView config={config} onSaved={refreshConfig} />}
          {tab === 'settings' && <SettingsView config={config} onSaved={refreshConfig} />}
        </main>
        {/* Chat-only by design. Org, Status and Activity are full-width tables
            that need the whole main column; a persistent right rail beside them
            would squeeze readable width for no gain, and would duplicate the very
            view the user just opened. The chat surface is where ambient runtime
            context is actually useful -- you are mid-conversation and want to see
            who is working without leaving it. */}
        {tab === 'chat' && <RightSidebar />}
      </div>
    );
  }
