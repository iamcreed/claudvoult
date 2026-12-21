import React, { useEffect, useState } from 'react';
import {
  Activity,
  BookOpen,
  FolderOpen,
  HardDrive,
  LogOut,
  Network,
} from 'lucide-react';
import { api, DashboardData, User } from './api/client';
import { AuthScreen } from './components/AuthScreen';
import { ClusterTopologyPanel } from './components/ClusterTopologyPanel';
import { DashboardOverview } from './components/DashboardOverview';
import { FileBrowser } from './components/FileBrowser';

type Tab = 'dashboard' | 'files' | 'cluster';

export const App: React.FC = () => {
  const [user, setUser] = useState<User | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [tab, setTab] = useState<Tab>('dashboard');
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [loadingDash, setLoadingDash] = useState(false);

  const loadDashboard = async () => {
    setLoadingDash(true);
    try {
      const data = await api.getDashboard();
      setDashboard(data);
    } catch {
      // handled gracefully
    } finally {
      setLoadingDash(false);
    }
  };

  useEffect(() => {
    const init = async () => {
      if (!api.getToken()) {
        setCheckingAuth(false);
        return;
      }
      try {
        const res = await api.me();
        setUser(res.user);
      } catch {
        api.setToken(null);
      } finally {
        setCheckingAuth(false);
      }
    };
    void init();
  }, []);

  useEffect(() => {
    if (user) {
      void loadDashboard();
    }
  }, [user]);

  if (checkingAuth) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--muted)' }}>
        Connecting to CloudVault...
      </div>
    );
  }

  if (!user) {
    return <AuthScreen onAuthenticated={(u) => setUser(u)} />;
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <HardDrive size={18} />
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16 }}>CloudVault</div>
            <div style={{ fontSize: 11, color: 'var(--muted)' }}>Distributed Storage</div>
          </div>
        </div>

        <button className={`nav-item ${tab === 'dashboard' ? 'active' : ''}`} onClick={() => setTab('dashboard')}>
          <Activity size={16} />
          Telemetry &amp; Dashboard
        </button>
        <button className={`nav-item ${tab === 'files' ? 'active' : ''}`} onClick={() => setTab('files')}>
          <FolderOpen size={16} />
          Vault Files &amp; Uploads
        </button>
        <button className={`nav-item ${tab === 'cluster' ? 'active' : ''}`} onClick={() => setTab('cluster')}>
          <Network size={16} />
          Cluster &amp; Hash Ring
        </button>

        <a
          href="/api/docs"
          target="_blank"
          rel="noreferrer"
          className="nav-item"
          style={{ textDecoration: 'none', marginTop: 8 }}
        >
          <BookOpen size={16} />
          OpenAPI / Swagger
        </a>

        <div style={{ marginTop: 'auto', paddingTop: 14, borderTop: '1px solid var(--border)' }}>
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>{user.name}</div>
          <div className="mono" style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 8 }}>
            {user.email} · {user.role}
          </div>
          <button
            className="btn-secondary"
            style={{ width: '100%', justifyContent: 'center' }}
            onClick={() => {
              api.setToken(null);
              setUser(null);
            }}
          >
            <LogOut size={14} />
            Sign Out
          </button>
        </div>
      </aside>

      <main className="main-area">
        {tab === 'dashboard' && (
          <DashboardOverview data={dashboard} loading={loadingDash} onRefresh={loadDashboard} />
        )}
        {tab === 'files' && <FileBrowser user={user} onRefreshDashboard={loadDashboard} />}
        {tab === 'cluster' && (
          <ClusterTopologyPanel
            cluster={dashboard?.cluster || null}
            user={user}
            onRefresh={loadDashboard}
          />
        )}
      </main>
    </div>
  );
};
