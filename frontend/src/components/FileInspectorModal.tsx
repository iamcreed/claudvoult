import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  History,
  Link2,
  Lock,
  RotateCcw,
  Share2,
  ShieldAlert,
  Unlock,
  X,
} from 'lucide-react';
import { api, FileItem, FileVersionItem, formatBytes, User } from '../api/client';

interface Props {
  file: FileItem;
  user: User;
  onClose: () => void;
  onChanged: () => void;
}

export const FileInspectorModal: React.FC<Props> = ({ file, user, onClose, onChanged }) => {
  const [details, setDetails] = useState<Awaited<ReturnType<typeof api.getFileDetails>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [signedUrl, setSignedUrl] = useState<string | null>(null);
  const [shareLinkUrl, setShareLinkUrl] = useState<string | null>(null);
  const [shareEmail, setShareEmail] = useState('engineer@cloudvault.io');
  const [sharePerm, setSharePerm] = useState<'VIEW' | 'DOWNLOAD' | 'EDIT'>('DOWNLOAD');
  const [copied, setCopied] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getFileDetails(file.id);
      setDetails(res);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to load details');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [file.id]);

  const handleDownload = async (version?: FileVersionItem) => {
    setStatusMsg(null);
    try {
      const res = await api.downloadFileBlob(file.id, version?.id);
      const url = URL.createObjectURL(res.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      a.click();
      URL.revokeObjectURL(url);
      setStatusMsg(
        res.failover
          ? `Downloaded via automatic replica failover from: ${res.servedNodes}`
          : `Downloaded & SHA-256 verified from node(s): ${res.servedNodes}`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Download failed');
    }
  };

  const handleRestoreVersion = async (v: FileVersionItem) => {
    try {
      await api.restoreVersion(file.id, v.id);
      setStatusMsg(`Restored v${v.versionNumber} as new latest version.`);
      await load();
      onChanged();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Restore failed');
    }
  };

  const handleTogglePrivacy = async () => {
    if (!details) return;
    try {
      await api.updateFile(file.id, { isPrivate: !details.file.isPrivate });
      await load();
      onChanged();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Update failed');
    }
  };

  const handleGenerateSignedUrl = async () => {
    try {
      const res = await api.createSignedUrl(file.id, details?.currentVersion?.id);
      setSignedUrl(`${window.location.origin}${res.url}`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Signed URL failed');
    }
  };

  const handleShareUser = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.shareWithUser(file.id, shareEmail, sharePerm);
      setStatusMsg(`Shared with ${shareEmail} (${sharePerm})`);
      await load();
      onChanged();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Share failed');
    }
  };

  const handleCreateShareLink = async () => {
    try {
      const res = await api.createShareLink(file.id, 10);
      setShareLinkUrl(`${window.location.origin}${res.shareUrl}`);
      await load();
      onChanged();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Share link failed');
    }
  };

  const handleSimulateBitRot = async (chunkHash: string, nodeId: string) => {
    try {
      await api.simulateBitRot(chunkHash, nodeId);
      setStatusMsg(
        `Simulated bit-rot on ${nodeId} for chunk ${chunkHash.slice(0, 12)}... Next download or scrub will detect & auto-heal from healthy replica!`
      );
      await load();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Bit-rot simulation failed');
    }
  };

  const copyText = (text: string) => {
    void navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 18 }}>{file.name}</h3>
            <div className="mono" style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>
              ID: {file.id} · {file.mimeType} · RF={file.replicationFactor}
            </div>
          </div>
          <button className="btn-secondary" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {statusMsg && (
          <div
            className="card"
            style={{
              marginBottom: 14,
              borderColor: 'var(--accent)',
              background: 'rgba(56, 189, 248, 0.08)',
              fontSize: 12.5,
            }}
          >
            {statusMsg}
          </div>
        )}

        {loading || !details ? (
          <div style={{ padding: 28, textAlign: 'center', color: 'var(--muted)' }}>Loading file metadata...</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* Quick Actions */}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn-primary" onClick={() => handleDownload()}>
                <Download size={14} />
                Download Verified Latest
              </button>
              <button className="btn-secondary" onClick={handleGenerateSignedUrl}>
                <Link2 size={14} />
                Generate Signed URL (5m)
              </button>
              {details.file.ownerId === user.id && (
                <button className="btn-secondary" onClick={handleTogglePrivacy}>
                  {details.file.isPrivate ? <Lock size={14} /> : <Unlock size={14} />}
                  {details.file.isPrivate ? 'Private (Click to Make Public)' : 'Public (Click to Make Private)'}
                </button>
              )}
            </div>

            {signedUrl && (
              <div style={{ background: 'var(--bg)', padding: 10, borderRadius: 8, border: '1px solid var(--border)' }}>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 4 }}>HMAC-Signed Download URL:</div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input readOnly value={signedUrl} className="mono" style={{ flex: 1, fontSize: 11.5 }} />
                  <button className="btn-secondary" onClick={() => copyText(signedUrl)}>
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
              </div>
            )}

            {/* Version History */}
            <div className="card" style={{ background: 'var(--bg)' }}>
              <h4 style={{ margin: '0 0 10px', fontSize: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
                <History size={15} color="var(--accent)" />
                Immutable Version History ({details.versions.length})
              </h4>
              <table>
                <thead>
                  <tr>
                    <th>Ver</th>
                    <th>Size</th>
                    <th>SHA-256</th>
                    <th>Chunks</th>
                    <th>Created</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {details.versions.map((v) => {
                    const isCurrent = v.id === details.file.currentVersionId;
                    return (
                      <tr key={v.id}>
                        <td>
                          <span className={`badge ${isCurrent ? 'badge-green' : 'badge-blue'}`}>
                            v{v.versionNumber} {isCurrent ? '(Current)' : ''}
                          </span>
                        </td>
                        <td className="mono">{formatBytes(v.sizeBytes)}</td>
                        <td className="mono" style={{ fontSize: 11 }}>{v.sha256Hash.slice(0, 16)}...</td>
                        <td className="mono">{v.totalChunks}</td>
                        <td style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {new Date(v.createdAt).toLocaleString()}
                        </td>
                        <td style={{ display: 'flex', gap: 6 }}>
                          <button className="btn-secondary" style={{ padding: '4px 9px', fontSize: 12 }} onClick={() => handleDownload(v)}>
                            <Download size={12} />
                          </button>
                          {!isCurrent && (
                            <button
                              className="btn-secondary"
                              style={{ padding: '4px 9px', fontSize: 12 }}
                              onClick={() => handleRestoreVersion(v)}
                            >
                              <RotateCcw size={12} />
                              Restore
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Chunk & Replica Placement Map */}
            <div className="card" style={{ background: 'var(--bg)' }}>
              <h4 style={{ margin: '0 0 10px', fontSize: 14 }}>
                Chunk &amp; Consistent-Hash Replica Map ({details.chunkPlacements.length} chunks)
              </h4>
              <div style={{ maxHeight: 220, overflowY: 'auto' }}>
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Chunk SHA-256</th>
                      <th>Size</th>
                      <th>Node Replicas</th>
                    </tr>
                  </thead>
                  <tbody>
                    {details.chunkPlacements.map((cp) => (
                      <tr key={cp.chunkIndex}>
                        <td className="mono">{cp.chunkIndex}</td>
                        <td className="mono" style={{ fontSize: 11.5 }}>{cp.chunkHash.slice(0, 20)}...</td>
                        <td className="mono">{formatBytes(cp.sizeBytes)}</td>
                        <td>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {cp.replicas.map((r) => (
                              <span
                                key={r.nodeId}
                                className={`badge ${
                                  r.status === 'HEALTHY'
                                    ? 'badge-green'
                                    : r.status === 'CORRUPT'
                                    ? 'badge-red'
                                    : 'badge-amber'
                                }`}
                              >
                                {r.nodeId}: {r.status}
                                {user.role === 'ADMIN' && r.status === 'HEALTHY' && (
                                  <button
                                    title="Simulate disk bit-rot on this replica"
                                    style={{
                                      background: 'transparent',
                                      color: 'inherit',
                                      padding: 0,
                                      marginLeft: 4,
                                    }}
                                    onClick={() => handleSimulateBitRot(cp.chunkHash, r.nodeId)}
                                  >
                                    <ShieldAlert size={11} />
                                  </button>
                                )}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Sharing (Owner Only) */}
            {details.file.ownerId === user.id && (
              <div className="card" style={{ background: 'var(--bg)' }}>
                <h4 style={{ margin: '0 0 10px', fontSize: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Share2 size={15} color="var(--accent-2)" />
                  Access Control &amp; Sharing
                </h4>
                <form onSubmit={handleShareUser} style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
                  <input
                    type="email"
                    required
                    value={shareEmail}
                    onChange={(e) => setShareEmail(e.target.value)}
                    placeholder="user@cloudvault.io"
                    style={{ flex: 1 }}
                  />
                  <select value={sharePerm} onChange={(e) => setSharePerm(e.target.value as 'VIEW' | 'DOWNLOAD' | 'EDIT')}>
                    <option value="VIEW">VIEW</option>
                    <option value="DOWNLOAD">DOWNLOAD</option>
                    <option value="EDIT">EDIT</option>
                  </select>
                  <button type="submit" className="btn-primary">
                    Share with User
                  </button>
                  <button type="button" className="btn-secondary" onClick={handleCreateShareLink}>
                    <Link2 size={14} />
                    Create Public Link
                  </button>
                </form>

                {shareLinkUrl && (
                  <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                    <input readOnly value={shareLinkUrl} className="mono" style={{ flex: 1, fontSize: 11.5 }} />
                    <button className="btn-secondary" onClick={() => copyText(shareLinkUrl)}>
                      <Copy size={14} />
                    </button>
                  </div>
                )}

                {details.shares.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {details.shares.map((s) => (
                      <div
                        key={s.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          fontSize: 12,
                          padding: '6px 10px',
                          background: 'var(--surface)',
                          borderRadius: 6,
                        }}
                      >
                        <span className="mono">
                          {s.shareToken ? `Link (${s.downloadCount}/${s.maxDownloads ?? '∞'} dl)` : `User ${s.sharedWithUserId?.slice(0, 8)}`} · {s.permission}
                        </span>
                        {s.isRevoked ? (
                          <span className="badge badge-red">Revoked</span>
                        ) : (
                          <button
                            className="btn-danger"
                            style={{ padding: '3px 8px', fontSize: 11 }}
                            onClick={async () => {
                              await api.revokeShare(file.id, s.id);
                              await load();
                            }}
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
