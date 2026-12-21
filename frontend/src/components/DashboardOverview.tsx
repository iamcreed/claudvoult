import React from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  Files,
  HardDrive,
  Layers,
  RefreshCw,
} from 'lucide-react';
import { DashboardData, formatBytes } from '../api/client';

interface Props {
  data: DashboardData | null;
  loading: boolean;
  onRefresh: () => void;
}

export const DashboardOverview: React.FC<Props> = ({ data, loading, onRefresh }) => {
  if (!data) {
    return (
      <div className="card" style={{ padding: 40, textAlign: 'center', color: 'var(--muted)' }}>
        Loading storage telemetry...
      </div>
    );
  }

  const { storage, activity, cluster, recentLogs, backgroundJobs } = data;
  const quotaPct = Math.min(
    100,
    storage.userQuotaBytes > 0 ? Math.round((storage.userLogicalUsageBytes / storage.userQuotaBytes) * 100) : 0
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Storage Telemetry &amp; Cluster Overview</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--muted)' }}>
            Real-time deduplication efficiency, replica durability, node health, and upload pipeline monitoring
          </p>
        </div>
        <button className="btn-secondary" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={14} />
          Refresh
        </button>
      </div>

      {/* KPI Row */}
      <div className="grid-4">
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--muted)', fontSize: 12 }}>
            <span>Logical vs Physical Storage</span>
            <Database size={16} color="var(--accent)" />
          </div>
          <div style={{ fontSize: 22, fontWeight: 700, marginTop: 8 }}>{formatBytes(storage.totalLogicalBytes)}</div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
            Physical unique chunks: <span className="mono">{formatBytes(storage.totalPhysicalBytes)}</span>
          </div>
          <div style={{ marginTop: 8 }}>
            <span className="badge badge-green">
              Dedup Saved {storage.dedupRatioPercent}% ({formatBytes(storage.dedupSavingsBytes)})
            </span>
          </div>
        </div>

        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--muted)', fontSize: 12 }}>
            <span>Objects &amp; Versions</span>
            <Files size={16} color="var(--accent-2)" />
          </div>
          <div style={{ fontSize: 22, fontWeight: 700, marginTop: 8 }}>{storage.totalFiles} Active Files</div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
            {storage.totalVersions} immutable versions · {storage.uniqueChunks} content chunks
          </div>
          <div style={{ marginTop: 8, fontSize: 12, color: 'var(--muted)' }}>
            Quota: {formatBytes(storage.userLogicalUsageBytes)} / {formatBytes(storage.userQuotaBytes)} ({quotaPct}%)
          </div>
        </div>

        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--muted)', fontSize: 12 }}>
            <span>Replica Durability</span>
            <Layers size={16} color="var(--green)" />
          </div>
          <div style={{ fontSize: 22, fontWeight: 700, marginTop: 8 }}>
            {storage.healthyReplicas} Healthy Replicas
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
            Replicated footprint: <span className="mono">{formatBytes(storage.totalReplicatedBytes)}</span>
          </div>
          <div style={{ marginTop: 8 }}>
            {storage.degradedOrCorruptReplicas > 0 ? (
              <span className="badge badge-amber">
                {storage.degradedOrCorruptReplicas} Degraded / Missing Replicas
              </span>
            ) : (
              <span className="badge badge-green">Zero Integrity Alerts</span>
            )}
          </div>
        </div>

        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--muted)', fontSize: 12 }}>
            <span>Cluster Nodes &amp; Transfers</span>
            <HardDrive size={16} color="var(--amber)" />
          </div>
          <div style={{ fontSize: 22, fontWeight: 700, marginTop: 8 }}>
            {cluster.healthyNodeCount} / {cluster.nodes.length} Online
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
            Recent uploads: {activity.recentUploads} · Downloads: {activity.recentDownloads}
          </div>
          <div style={{ marginTop: 8 }}>
            <span className={activity.failedOrExpiredSessions.length > 0 ? 'badge badge-red' : 'badge badge-blue'}>
              {activity.failedOrExpiredSessions.length} Failed/Expired Uploads
            </span>
          </div>
        </div>
      </div>

      {/* Node Health + Failed Upload Monitoring */}
      <div className="grid-2">
        <div className="card">
          <h3 style={{ margin: '0 0 12px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
            <HardDrive size={16} color="var(--accent)" />
            Storage Node Health
          </h3>
          <table>
            <thead>
              <tr>
                <th>Node</th>
                <th>Region</th>
                <th>Status</th>
                <th>Used</th>
                <th>Latency</th>
              </tr>
            </thead>
            <tbody>
              {cluster.nodes.map((node) => (
                <tr key={node.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{node.id}</div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>{node.virtualNodes} vnodes</div>
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>{node.region}</td>
                  <td>
                    <span
                      className={`badge ${
                        node.status === 'HEALTHY'
                          ? 'badge-green'
                          : node.status === 'DEGRADED'
                          ? 'badge-amber'
                          : 'badge-red'
                      }`}
                    >
                      {node.status}
                    </span>
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>{formatBytes(node.usedBytes)}</td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {node.latencyMs >= 0 ? `${node.latencyMs} ms` : 'timeout'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card">
          <h3 style={{ margin: '0 0 12px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={16} color="var(--amber)" />
            Failed &amp; Expired Upload Monitoring
          </h3>
          {activity.failedOrExpiredSessions.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
              <CheckCircle2 size={22} color="var(--green)" style={{ marginBottom: 6 }} />
              <div>No failed or expired upload sessions recorded.</div>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>File</th>
                  <th>Status</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {activity.failedOrExpiredSessions.slice(0, 6).map((s) => (
                  <tr key={s.id}>
                    <td>{s.filename}</td>
                    <td>
                      <span className="badge badge-red">{s.status}</span>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--muted)' }}>{s.errorMessage || 'Session error'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h4 style={{ margin: '16px 0 8px', fontSize: 13, color: 'var(--muted)' }}>
            Background Worker Queue ({backgroundJobs.length} recent)
          </h4>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {backgroundJobs.slice(0, 8).map((j) => (
              <span
                key={j.id}
                className={`badge ${
                  j.status === 'COMPLETED' ? 'badge-green' : j.status === 'FAILED' ? 'badge-red' : 'badge-amber'
                }`}
              >
                {j.type}: {j.status}
              </span>
            ))}
            {backgroundJobs.length === 0 && (
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>Worker queue idle</span>
            )}
          </div>
        </div>
      </div>

      {/* Audit Activity Feed */}
      <div className="card">
        <h3 style={{ margin: '0 0 12px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Activity size={16} color="var(--accent-2)" />
          Recent System &amp; Storage Activity
        </h3>
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Severity</th>
              <th>Event</th>
              <th>Resource</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {recentLogs.slice(0, 15).map((log) => (
              <tr key={log.id}>
                <td className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  {new Date(log.createdAt).toLocaleTimeString()}
                </td>
                <td>
                  <span
                    className={`badge ${
                      log.severity === 'ERROR'
                        ? 'badge-red'
                        : log.severity === 'WARN'
                        ? 'badge-amber'
                        : 'badge-blue'
                    }`}
                  >
                    {log.severity}
                  </span>
                </td>
                <td className="mono" style={{ fontSize: 12 }}>{log.action}</td>
                <td className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  {log.resourceType}:{log.resourceId.slice(0, 10)}
                </td>
                <td className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  {JSON.stringify(log.details)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
