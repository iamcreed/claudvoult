import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  Download,
  File as FileIcon,
  Folder,
  FolderPlus,
  Info,
  Pause,
  Play,
  RotateCcw,
  Search,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { api, FileItem, FolderItem, formatBytes, sha256Hex, User } from '../api/client';
import { FileInspectorModal } from './FileInspectorModal';

interface ActiveUploadTask {
  sessionId: string;
  file: File;
  totalChunks: number;
  chunkSizeBytes: number;
  expectedFileHash: string;
  chunkStates: Array<'PENDING' | 'UPLOADING' | 'UPLOADED' | 'DEDUP' | 'FAILED'>;
  paused: boolean;
  status: 'UPLOADING' | 'PAUSED' | 'COMPLETED' | 'ERROR';
  error?: string;
}

interface Props {
  user: User;
  onRefreshDashboard: () => void;
}

export const FileBrowser: React.FC<Props> = ({ user, onRefreshDashboard }) => {
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [sharedFiles, setSharedFiles] = useState<FileItem[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string | null; name: string }>>([
    { id: null, name: 'Root Vault' },
  ]);
  const [trashView, setTrashView] = useState(false);
  const [search, setSearch] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const [replicationFactor, setReplicationFactor] = useState(2);
  const [chunkSizeBytes, setChunkSizeBytes] = useState(256 * 1024); // 256 KB default for responsive UI chunking
  const [selectedFile, setSelectedFile] = useState<FileItem | null>(null);
  const [uploadTasks, setUploadTasks] = useState<ActiveUploadTask[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const pausedRefs = useRef<Record<string, boolean>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);
  const versionTargetRef = useRef<string | null>(null);

  const currentFolderId = breadcrumbs[breadcrumbs.length - 1]?.id ?? null;

  const loadWorkspace = async () => {
    try {
      const res = await api.listFiles({
        folderId: trashView ? undefined : currentFolderId,
        search: search.trim() || undefined,
        trash: trashView,
      });
      setFolders(res.folders);
      setFiles(res.files);
      setSharedFiles(res.sharedWithMe);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to load files');
    }
  };

  useEffect(() => {
    void loadWorkspace();
  }, [currentFolderId, trashView]);

  const updateTask = (sessionId: string, updater: (t: ActiveUploadTask) => ActiveUploadTask) => {
    setUploadTasks((prev) => prev.map((t) => (t.sessionId === sessionId ? updater(t) : t)));
  };

  const runChunkWorkerPool = async (task: ActiveUploadTask, indicesToUpload: number[]) => {
    const queue = [...indicesToUpload];
    const concurrency = 3;

    const worker = async () => {
      while (queue.length > 0) {
        if (pausedRefs.current[task.sessionId]) return;
        const idx = queue.shift()!;
        const start = idx * task.chunkSizeBytes;
        const end = Math.min(task.file.size, start + task.chunkSizeBytes);
        const sliceBuf = await task.file.slice(start, end).arrayBuffer();
        const chunkHash = await sha256Hex(sliceBuf);

        updateTask(task.sessionId, (t) => {
          const next = [...t.chunkStates];
          next[idx] = 'UPLOADING';
          return { ...t, chunkStates: next };
        });

        let attempt = 0;
        let done = false;
        while (attempt < 3 && !done) {
          if (pausedRefs.current[task.sessionId]) return;
          try {
            const res = await api.uploadChunk(task.sessionId, idx, sliceBuf, chunkHash);
            updateTask(task.sessionId, (t) => {
              const next = [...t.chunkStates];
              next[idx] = res.deduplicated ? 'DEDUP' : 'UPLOADED';
              return { ...t, chunkStates: next };
            });
            done = true;
          } catch (err) {
            attempt++;
            if (attempt >= 3) {
              updateTask(task.sessionId, (t) => {
                const next = [...t.chunkStates];
                next[idx] = 'FAILED';
                return {
                  ...t,
                  status: 'ERROR',
                  chunkStates: next,
                  error: err instanceof Error ? err.message : 'Chunk upload failed',
                };
              });
              throw err;
            }
            await new Promise((r) => setTimeout(r, 250 * attempt));
          }
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, indicesToUpload.length) }, () => worker()));

    if (pausedRefs.current[task.sessionId]) {
      updateTask(task.sessionId, (t) => ({ ...t, paused: true, status: 'PAUSED' }));
      return;
    }

    const completed = await api.completeUpload(task.sessionId, task.expectedFileHash);
    updateTask(task.sessionId, (t) => ({ ...t, status: 'COMPLETED' }));
    setNotice(
      `Uploaded "${completed.file.name}" v${completed.version.versionNumber} (${completed.deduplicatedChunks}/${completed.totalChunks} chunks deduplicated).`
    );
    await loadWorkspace();
    onRefreshDashboard();
  };

  const startChunkedUpload = async (file: File, targetFileId: string | null = null) => {
    setNotice(null);
    try {
      const fullBuf = await file.arrayBuffer();
      const expectedFileHash = await sha256Hex(fullBuf);
      const initRes = await api.initiateUpload({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        totalSizeBytes: file.size,
        chunkSizeBytes,
        folderId: targetFileId ? undefined : currentFolderId,
        fileId: targetFileId,
        expectedFileHash,
        replicationFactor,
      });

      const task: ActiveUploadTask = {
        sessionId: initRes.session.id,
        file,
        totalChunks: initRes.session.totalChunks,
        chunkSizeBytes: initRes.session.chunkSizeBytes,
        expectedFileHash,
        chunkStates: Array.from({ length: initRes.session.totalChunks }, () => 'PENDING'),
        paused: false,
        status: 'UPLOADING',
      };

      pausedRefs.current[task.sessionId] = false;
      setUploadTasks((prev) => [task, ...prev]);

      await runChunkWorkerPool(task, initRes.missingChunkIndices);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Upload failed');
    }
  };

  const pauseUpload = (sessionId: string) => {
    pausedRefs.current[sessionId] = true;
    updateTask(sessionId, (t) => ({ ...t, paused: true, status: 'PAUSED' }));
  };

  const resumeUpload = async (task: ActiveUploadTask) => {
    pausedRefs.current[task.sessionId] = false;
    updateTask(task.sessionId, (t) => ({ ...t, paused: false, status: 'UPLOADING', error: undefined }));
    try {
      const statusRes = await api.getUploadStatus(task.sessionId);
      await runChunkWorkerPool(task, statusRes.missingChunkIndices);
    } catch (err) {
      updateTask(task.sessionId, (t) => ({
        ...t,
        status: 'ERROR',
        error: err instanceof Error ? err.message : 'Resume failed',
      }));
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    try {
      await api.createFolder(newFolderName.trim(), currentFolderId);
      setNewFolderName('');
      await loadWorkspace();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to create folder');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Header & Upload Controls */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Vault File Explorer &amp; Chunk Upload Engine</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--muted)' }}>
            SHA-256 content-addressable chunking, parallel transfers, pause/resume recovery, and immutable versioning
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select value={chunkSizeBytes} onChange={(e) => setChunkSizeBytes(Number(e.target.value))}>
            <option value={64 * 1024}>Chunk: 64 KB</option>
            <option value={256 * 1024}>Chunk: 256 KB</option>
            <option value={1024 * 1024}>Chunk: 1 MB</option>
          </select>
          <select value={replicationFactor} onChange={(e) => setReplicationFactor(Number(e.target.value))}>
            <option value={1}>Replication: RF=1</option>
            <option value={2}>Replication: RF=2</option>
            <option value={3}>Replication: RF=3</option>
          </select>
          <button
            className="btn-primary"
            disabled={user.role === 'VIEWER'}
            onClick={() => {
              versionTargetRef.current = null;
              fileInputRef.current?.click();
            }}
          >
            <UploadCloud size={15} />
            Upload File
          </button>
          <input
            ref={fileInputRef}
            type="file"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                void startChunkedUpload(f, versionTargetRef.current);
              }
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {notice && (
        <div className="card" style={{ borderColor: 'var(--accent)', background: 'rgba(56, 189, 248, 0.08)', fontSize: 13 }}>
          {notice}
        </div>
      )}

      {/* Active Upload Sessions Drawer */}
      {uploadTasks.length > 0 && (
        <div className="card" style={{ borderColor: 'var(--accent-2)' }}>
          <h3 style={{ margin: '0 0 10px', fontSize: 14.5 }}>
            Chunked Upload Pipeline ({uploadTasks.length})
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {uploadTasks.map((t) => {
              const doneCount = t.chunkStates.filter((s) => s === 'UPLOADED' || s === 'DEDUP').length;
              const dedupCount = t.chunkStates.filter((s) => s === 'DEDUP').length;
              const pct = Math.round((doneCount / Math.max(1, t.totalChunks)) * 100);
              return (
                <div
                  key={t.sessionId}
                  style={{
                    background: 'var(--bg)',
                    padding: 12,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                    <div>
                      <strong>{t.file.name}</strong>{' '}
                      <span className="mono" style={{ fontSize: 12, color: 'var(--muted)' }}>
                        ({formatBytes(t.file.size)} · {doneCount}/{t.totalChunks} chunks · {pct}%)
                      </span>
                      {dedupCount > 0 && (
                        <span className="badge badge-green" style={{ marginLeft: 8 }}>
                          {dedupCount} dedup hit(s)
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span
                        className={`badge ${
                          t.status === 'COMPLETED'
                            ? 'badge-green'
                            : t.status === 'ERROR'
                            ? 'badge-red'
                            : t.status === 'PAUSED'
                            ? 'badge-amber'
                            : 'badge-blue'
                        }`}
                      >
                        {t.status}
                      </span>
                      {t.status === 'UPLOADING' && (
                        <button className="btn-secondary" style={{ padding: '4px 10px' }} onClick={() => pauseUpload(t.sessionId)}>
                          <Pause size={13} />
                          Pause
                        </button>
                      )}
                      {(t.status === 'PAUSED' || t.status === 'ERROR') && (
                        <button className="btn-primary" style={{ padding: '4px 10px' }} onClick={() => resumeUpload(t)}>
                          <Play size={13} />
                          Resume
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="chunk-bitmap">
                    {t.chunkStates.map((st, idx) => (
                      <div
                        key={idx}
                        className="chunk-cell mono"
                        title={`Chunk #${idx}: ${st}`}
                        style={{
                          background:
                            st === 'DEDUP'
                              ? '#10b981'
                              : st === 'UPLOADED'
                              ? '#38bdf8'
                              : st === 'UPLOADING'
                              ? '#818cf8'
                              : st === 'FAILED'
                              ? '#f43f5e'
                              : '#1e293b',
                          color: st === 'PENDING' ? '#64748b' : '#080d17',
                        }}
                      >
                        {idx}
                      </div>
                    ))}
                  </div>
                  {t.error && <div style={{ color: 'var(--red)', fontSize: 12, marginTop: 6 }}>{t.error}</div>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Toolbar: Breadcrumbs, Search, New Folder, Trash toggle */}
      <div className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          {!trashView ? (
            breadcrumbs.map((b, idx) => (
              <React.Fragment key={b.id || 'root'}>
                {idx > 0 && <ChevronRight size={14} color="var(--muted)" />}
                <button
                  className="btn-secondary"
                  style={{ padding: '5px 10px', fontSize: 12.5 }}
                  onClick={() => setBreadcrumbs(breadcrumbs.slice(0, idx + 1))}
                >
                  {b.name}
                </button>
              </React.Fragment>
            ))
          ) : (
            <span className="badge badge-amber">Trash / Deleted Files</span>
          )}
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadWorkspace();
            }}
            style={{ display: 'flex', gap: 6 }}
          >
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search files..."
              style={{ width: 170 }}
            />
            <button type="submit" className="btn-secondary">
              <Search size={14} />
            </button>
          </form>

          {!trashView && user.role !== 'VIEWER' && (
            <form onSubmit={handleCreateFolder} style={{ display: 'flex', gap: 6 }}>
              <input
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="New folder name"
                style={{ width: 150 }}
              />
              <button type="submit" className="btn-secondary">
                <FolderPlus size={14} />
              </button>
            </form>
          )}

          <button
            className={trashView ? 'btn-primary' : 'btn-secondary'}
            onClick={() => setTrashView((v) => !v)}
          >
            <Trash2 size={14} />
            {trashView ? 'Back to Vault' : 'Trash'}
          </button>
        </div>
      </div>

      {/* Folders & Files Table */}
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Size</th>
              <th>Version</th>
              <th>Replication</th>
              <th>SHA-256</th>
              <th>Visibility</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {folders.map((folder) => (
              <tr key={folder.id}>
                <td>
                  <button
                    style={{
                      background: 'transparent',
                      color: 'var(--accent)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      fontWeight: 600,
                      padding: 0,
                    }}
                    onClick={() => setBreadcrumbs([...breadcrumbs, { id: folder.id, name: folder.name }])}
                  >
                    <Folder size={16} />
                    {folder.name}
                  </button>
                </td>
                <td style={{ color: 'var(--muted)' }}>Folder</td>
                <td>—</td>
                <td>—</td>
                <td>—</td>
                <td>
                  <span className="badge badge-blue">Private</span>
                </td>
                <td style={{ color: 'var(--muted)', fontSize: 12 }}>{folder.path}</td>
              </tr>
            ))}

            {files.map((f) => (
              <tr key={f.id}>
                <td>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
                    <FileIcon size={15} color="var(--muted)" />
                    <span>{f.name}</span>
                  </div>
                </td>
                <td className="mono">{f.currentVersion ? formatBytes(f.currentVersion.sizeBytes) : '—'}</td>
                <td>
                  <span className="badge badge-blue">
                    v{f.currentVersion?.versionNumber || 1} ({f.versionCount} total)
                  </span>
                </td>
                <td className="mono">RF={f.replicationFactor}</td>
                <td className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  {f.currentVersion ? `${f.currentVersion.sha256Hash.slice(0, 14)}...` : '—'}
                </td>
                <td>
                  <span className={`badge ${f.isPrivate ? 'badge-blue' : 'badge-green'}`}>
                    {f.isPrivate ? 'Private' : 'Public'}
                  </span>
                </td>
                <td>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {!trashView ? (
                      <>
                        <button
                          className="btn-secondary"
                          style={{ padding: '5px 9px', fontSize: 12 }}
                          onClick={() => setSelectedFile(f)}
                        >
                          <Info size={13} />
                          Inspect
                        </button>
                        <button
                          className="btn-secondary"
                          style={{ padding: '5px 9px', fontSize: 12 }}
                          onClick={async () => {
                            const res = await api.downloadFileBlob(f.id);
                            const url = URL.createObjectURL(res.blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = f.name;
                            a.click();
                            URL.revokeObjectURL(url);
                            setNotice(
                              res.failover
                                ? `Downloaded ${f.name} via replica failover (${res.servedNodes})`
                                : `Downloaded ${f.name} (${res.servedNodes})`
                            );
                          }}
                        >
                          <Download size={13} />
                        </button>
                        {user.role !== 'VIEWER' && (
                          <button
                            className="btn-secondary"
                            style={{ padding: '5px 9px', fontSize: 12 }}
                            title="Upload New Version"
                            onClick={() => {
                              versionTargetRef.current = f.id;
                              fileInputRef.current?.click();
                            }}
                          >
                            +v
                          </button>
                        )}
                        <button
                          className="btn-danger"
                          style={{ padding: '5px 9px', fontSize: 12 }}
                          onClick={async () => {
                            await api.deleteFile(f.id, false);
                            await loadWorkspace();
                            onRefreshDashboard();
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="btn-secondary"
                          style={{ padding: '5px 9px', fontSize: 12 }}
                          onClick={async () => {
                            await api.restoreFile(f.id);
                            await loadWorkspace();
                            onRefreshDashboard();
                          }}
                        >
                          <RotateCcw size={13} />
                          Restore
                        </button>
                        <button
                          className="btn-danger"
                          style={{ padding: '5px 9px', fontSize: 12 }}
                          onClick={async () => {
                            await api.deleteFile(f.id, true);
                            await loadWorkspace();
                            onRefreshDashboard();
                          }}
                        >
                          Purge &amp; GC
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}

            {folders.length === 0 && files.length === 0 && (
              <tr>
                <td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--muted)' }}>
                  {trashView ? 'Trash is empty.' : 'No files in this folder yet. Upload a file to test chunking & replication.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Shared With Me */}
      {sharedFiles.length > 0 && !trashView && (
        <div className="card">
          <h3 style={{ margin: '0 0 10px', fontSize: 15 }}>Shared With Me ({sharedFiles.length})</h3>
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Version</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {sharedFiles.map((sf) => (
                <tr key={sf.id}>
                  <td>{sf.name}</td>
                  <td className="mono">{sf.currentVersion ? formatBytes(sf.currentVersion.sizeBytes) : '—'}</td>
                  <td>v{sf.currentVersion?.versionNumber || 1}</td>
                  <td>
                    <button className="btn-secondary" onClick={() => setSelectedFile(sf)}>
                      Inspect &amp; Download
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedFile && (
        <FileInspectorModal
          file={selectedFile}
          user={user}
          onClose={() => setSelectedFile(null)}
          onChanged={() => {
            void loadWorkspace();
            onRefreshDashboard();
          }}
        />
      )}
    </div>
  );
};
