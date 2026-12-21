import React, { useState } from 'react';
import {
  Cpu,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Wrench,
  ZapOff,
} from 'lucide-react';
import { api, DashboardData, formatBytes, User } from '../api/client';

interface Props {
  cluster: DashboardData['cluster'] | null;
  user: User;
  onRefresh: () => void;
}

const NODE_COLORS = ['#38bdf8', '#818cf8', '#10b981', '#f59e0b', '#f472b6', '#a78bfa'];

export const ClusterTopologyPanel: React.FC<Props> = ({ cluster, user, onRefresh }) => {
  const [newNodeId, setNewNodeId] = useState('node-delta');
  const [newNodeName, setNewNodeName] = useState('Vault Node Delta (Asia)');
  const [newNodeRegion, setNewNodeRegion] = useState('ap-southeast-1');
  const [newVnodes, setNewVnodes] = useState(150);

  const [lookupKey, setLookupKey] = useState('chunk-sample-sha256-key');
  const [lookupRf, setLookupRf] = useState(2);
  const [placementResult, setPlacementResult] = useState<{
    key: string;
    hashPosition: number;
    preferenceList: string[];
  } | null>(null);

  const [scrubReport, setScrubReport] = useState<{
    chunksChecked: number;
    replicasVerified: number;
    corruptDetected: number;
    missingDetected: number;
    repairedReplicas: number;
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const isAdmin = user.role === 'ADMIN';

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api.registerNode({
        id: newNodeId.trim(),
        name: newNodeName.trim(),
        region: newNodeRegion.trim(),
        virtualNodes: newVnodes,
      });
      setMsg(`Registered ${newNodeId} onto consistent hash ring.`);
      setNewNodeId(`node-${Math.floor(Math.random() * 900 + 100)}`);
      onRefresh();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to register node');
    } finally {
      setBusy(false);
    }
  };

  const handleSimulateFailure = async (nodeId: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.simulateNodeFailure(nodeId);
      setMsg(
        `Node ${nodeId} forced OFFLINE. Auto-recovery worker executed ${res.recoveryJobsProcessed} job(s) to re-replicate chunks.`
      );
      onRefresh();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Simulation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRecover = async (nodeId: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await api.recoverNode(nodeId);
      setMsg(`Node ${nodeId} recovered and rejoined the consistent hash ring.`);
      onRefresh();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Recovery failed');
    } finally {
      setBusy(false);
    }
  };

  const handleScrub = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.scrubCluster();
      setScrubReport(res.report);
      setMsg(
        `Integrity scrub complete: ${res.report.replicasVerified} verified, ${res.report.corruptDetected} corrupt detected, ${res.report.repairedReplicas} repaired.`
      );
      onRefresh();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Scrub failed');
    } finally {
      setBusy(false);
    }
  };

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.lookupPlacement(lookupKey, lookupRf);
      setPlacementResult(res);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Lookup failed');
    }
  };

  if (!cluster) return null;

  // Build SVG ring arc segments proportional to each node's ring ownership %
  const radius = 84;
  const circumference = 2 * Math.PI * radius;
  let cumulativePct = 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Distributed Cluster &amp; Consistent Hash Ring</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--muted)' }}>
            SHA-256 32-bit hash space ({cluster.totalVirtualNodes} virtual nodes) · Replica placement &amp; chaos testing
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {isAdmin && (
            <button className="btn-primary" onClick={handleScrub} disabled={busy}>
              <Wrench size={14} />
              Run Integrity Scrub
            </button>
          )}
          <button className="btn-secondary" onClick={onRefresh} disabled={busy}>
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>
      </div>

      {msg && (
        <div className="card" style={{ borderColor: 'var(--accent)', background: 'rgba(56, 189, 248, 0.08)', fontSize: 13 }}>
          {msg}
        </div>
      )}

      {!isAdmin && (
        <div className="badge badge-amber" style={{ padding: '8px 12px', borderRadius: 8 }}>
          Viewing in non-admin mode. Sign in as Cluster Admin to register nodes, simulate failures, or run scrubs.
        </div>
      )}

      {/* Ring Visualizer + Key Placement Simulator */}
      <div className="grid-2">
        <div className="card" style={{ display: 'flex', gap: 24, alignItems: 'center', flexWrap: 'wrap' }}>
          <svg width="210" height="210" viewBox="0 0 210 210">
            <circle cx="105" cy="105" r={radius} fill="none" stroke="#1e293b" strokeWidth="20" />
            {cluster.ringDistribution.map((stat, idx) => {
              const segLen = (stat.ringOwnershipPercent / 100) * circumference;
              const offset = -(cumulativePct / 100) * circumference;
              cumulativePct += stat.ringOwnershipPercent;
              const nodeObj = cluster.nodes.find((n) => n.id === stat.nodeId);
              const offline = nodeObj?.status === 'OFFLINE';
              return (
                <circle
                  key={stat.nodeId}
                  cx="105"
                  cy="105"
                  r={radius}
                  fill="none"
                  stroke={offline ? '#475569' : NODE_COLORS[idx % NODE_COLORS.length]}
                  strokeWidth="20"
                  strokeDasharray={`${segLen} ${circumference}`}
                  strokeDashoffset={offset}
                  transform="rotate(-90 105 105)"
                  opacity={offline ? 0.35 : 0.92}
                />
              );
            })}
            <text x="105" y="100" textAnchor="middle" fill="#e2e8f0" fontSize="18" fontWeight="700">
              {cluster.healthyNodeCount}/{cluster.nodes.length}
            </text>
            <text x="105" y="118" textAnchor="middle" fill="#94a3b8" fontSize="11">
              Active Nodes
            </text>
          </svg>

          <div style={{ flex: 1, minWidth: 200 }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 15 }}>Ring Key-Space Ownership</h3>
            {cluster.ringDistribution.map((stat, idx) => {
              const nodeObj = cluster.nodes.find((n) => n.id === stat.nodeId);
              return (
                <div
                  key={stat.nodeId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 8,
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 3,
                        background:
                          nodeObj?.status === 'OFFLINE' ? '#475569' : NODE_COLORS[idx % NODE_COLORS.length],
                      }}
                    />
                    <span className="mono">{stat.nodeId}</span>
                  </div>
                  <div className="mono" style={{ color: 'var(--muted)' }}>
                    {stat.ringOwnershipPercent}% ({stat.vnodes} vnodes)
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="card">
          <h3 style={{ margin: '0 0 10px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Search size={15} color="var(--accent)" />
            Consistent Hash Placement Simulator
          </h3>
          <p style={{ margin: '0 0 12px', fontSize: 12.5, color: 'var(--muted)' }}>
            Inspect clockwise preference list placement for any chunk SHA-256 or object key (automatically skips OFFLINE nodes).
          </p>
          <form onSubmit={handleLookup} style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
            <input
              value={lookupKey}
              onChange={(e) => setLookupKey(e.target.value)}
              placeholder="Chunk hash or key"
              style={{ flex: 1 }}
            />
            <select value={lookupRf} onChange={(e) => setLookupRf(Number(e.target.value))}>
              <option value={1}>RF=1</option>
              <option value={2}>RF=2</option>
              <option value={3}>RF=3</option>
            </select>
            <button type="submit" className="btn-primary">
              Locate
            </button>
          </form>

          {placementResult && (
            <div style={{ background: 'var(--bg)', padding: 12, borderRadius: 8, border: '1px solid var(--border)' }}>
              <div className="mono" style={{ fontSize: 12, color: 'var(--muted)' }}>
                Ring Position: {placementResult.hashPosition.toLocaleString()} / 4,294,967,295
              </div>
              <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {placementResult.preferenceList.map((n, i) => (
                  <span key={n} className={`badge ${i === 0 ? 'badge-blue' : 'badge-green'}`}>
                    {i === 0 ? 'Primary' : `Replica #${i}`}: {n}
                  </span>
                ))}
              </div>
            </div>
          )}

          {scrubReport && (
            <div style={{ marginTop: 12, fontSize: 12, color: 'var(--muted)' }}>
              Last Scrub: {scrubReport.chunksChecked} chunks · {scrubReport.replicasVerified} verified ·{' '}
              {scrubReport.corruptDetected} corrupt · {scrubReport.repairedReplicas} healed
            </div>
          )}
        </div>
      </div>

      {/* Node Cards */}
      <div className="grid-4">
        {cluster.nodes.map((node) => (
          <div key={node.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <div className="mono" style={{ fontWeight: 700, fontSize: 14 }}>
                  {node.id}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>{node.name}</div>
              </div>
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
            </div>

            <div style={{ fontSize: 12, color: 'var(--muted)' }}>
              <div>Region: <span className="mono">{node.region}</span></div>
              <div>Bucket: <span className="mono">{node.bucket}</span></div>
              <div>Used: <span className="mono">{formatBytes(node.usedBytes)}</span></div>
              <div>Virtual Nodes: <span className="mono">{node.virtualNodes}</span></div>
            </div>

            {isAdmin && (
              <div style={{ display: 'flex', gap: 8, marginTop: 'auto', paddingTop: 6 }}>
                {node.status !== 'OFFLINE' ? (
                  <button
                    className="btn-danger"
                    style={{ width: '100%', justifyContent: 'center' }}
                    onClick={() => handleSimulateFailure(node.id)}
                    disabled={busy}
                  >
                    <ZapOff size={13} />
                    Simulate Crash
                  </button>
                ) : (
                  <button
                    className="btn-primary"
                    style={{ width: '100%', justifyContent: 'center' }}
                    onClick={() => handleRecover(node.id)}
                    disabled={busy}
                  >
                    <ShieldAlert size={13} />
                    Recover Node
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Register New Node */}
      {isAdmin && (
        <div className="card">
          <h3 style={{ margin: '0 0 10px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Cpu size={15} color="var(--accent)" />
            Register New Storage Node (Dynamic Ring Rebalance)
          </h3>
          <form onSubmit={handleRegister} style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <input
              required
              value={newNodeId}
              onChange={(e) => setNewNodeId(e.target.value)}
              placeholder="node-delta"
              style={{ width: 150 }}
            />
            <input
              required
              value={newNodeName}
              onChange={(e) => setNewNodeName(e.target.value)}
              placeholder="Node Display Name"
              style={{ flex: 1, minWidth: 200 }}
            />
            <input
              required
              value={newNodeRegion}
              onChange={(e) => setNewNodeRegion(e.target.value)}
              placeholder="ap-southeast-1"
              style={{ width: 150 }}
            />
            <input
              type="number"
              min={10}
              max={500}
              value={newVnodes}
              onChange={(e) => setNewVnodes(Number(e.target.value))}
              style={{ width: 100 }}
            />
            <button type="submit" className="btn-primary" disabled={busy}>
              <Plus size={14} />
              Register Node
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
