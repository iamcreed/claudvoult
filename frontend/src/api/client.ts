const API_BASE = '/api';

export type UserRole = 'ADMIN' | 'USER' | 'VIEWER';

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  storageQuotaBytes: number;
}

export interface FolderItem {
  id: string;
  name: string;
  parentId: string | null;
  path: string;
  createdAt: string;
}

export interface FileVersionItem {
  id: string;
  fileId: string;
  versionNumber: number;
  sizeBytes: number;
  sha256Hash: string;
  totalChunks: number;
  chunkSizeBytes: number;
  createdAt: string;
}

export interface FileItem {
  id: string;
  name: string;
  folderId: string | null;
  ownerId: string;
  mimeType: string;
  currentVersionId: string | null;
  isPrivate: boolean;
  isDeleted: boolean;
  tags: string[];
  replicationFactor: number;
  createdAt: string;
  updatedAt: string;
  currentVersion: FileVersionItem | null;
  versionCount: number;
  shareCount: number;
}

export interface StorageNodeItem {
  id: string;
  name: string;
  endpoint: string;
  bucket: string;
  region: string;
  status: 'HEALTHY' | 'DEGRADED' | 'OFFLINE';
  capacityBytes: number;
  usedBytes: number;
  virtualNodes: number;
  lastHeartbeatAt: string;
  latencyMs: number;
  simulatedFailure: boolean;
}

export interface RingStat {
  nodeId: string;
  vnodes: number;
  ringOwnershipPercent: number;
  sampleKeyPercent: number;
}

export interface DashboardData {
  storage: {
    totalUsers: number;
    totalFiles: number;
    trashedFiles: number;
    totalVersions: number;
    uniqueChunks: number;
    totalLogicalBytes: number;
    totalPhysicalBytes: number;
    totalReplicatedBytes: number;
    healthyReplicas: number;
    degradedOrCorruptReplicas: number;
    dedupSavingsBytes: number;
    dedupRatioPercent: number;
    userLogicalUsageBytes: number;
    userQuotaBytes: number;
  };
  activity: {
    recentUploads: number;
    recentDownloads: number;
    activeSessions: Array<{
      id: string;
      filename: string;
      status: string;
      bytesUploaded: number;
      totalSizeBytes: number;
    }>;
    failedOrExpiredSessions: Array<{
      id: string;
      filename: string;
      status: string;
      errorMessage: string | null;
      updatedAt: string;
    }>;
  };
  cluster: {
    nodes: StorageNodeItem[];
    ringDistribution: RingStat[];
    totalVirtualNodes: number;
    healthyNodeCount: number;
  };
  recentLogs: Array<{
    id: string;
    action: string;
    resourceType: string;
    resourceId: string;
    details: Record<string, unknown>;
    severity: 'INFO' | 'WARN' | 'ERROR';
    createdAt: string;
  }>;
  backgroundJobs: Array<{
    id: string;
    type: string;
    status: string;
    attempts: number;
    error: string | null;
    createdAt: string;
  }>;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 2)} ${sizes[i]}`;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

class ApiClient {
  private token: string | null = localStorage.getItem('cloudvault_token');

  public setToken(token: string | null) {
    this.token = token;
    if (token) localStorage.setItem('cloudvault_token', token);
    else localStorage.removeItem('cloudvault_token');
  }

  public getToken(): string | null {
    return this.token;
  }

  public async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`);
    if (init.body && !(init.body instanceof ArrayBuffer) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(errBody.error || `HTTP ${res.status}`);
    }
    return res.json() as Promise<T>;
  }

  public async login(email: string, password: string) {
    const res = await this.request<{ user: User; token: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    this.setToken(res.token);
    return res;
  }

  public async register(email: string, name: string, password: string) {
    const res = await this.request<{ user: User; token: string }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, name, password }),
    });
    this.setToken(res.token);
    return res;
  }

  public async me() {
    return this.request<{ user: User; usedBytes: number }>('/auth/me');
  }

  public async getDashboard() {
    return this.request<DashboardData>('/dashboard');
  }

  public async listFiles(params: { folderId?: string | null; search?: string; trash?: boolean } = {}) {
    const qs = new URLSearchParams();
    if (params.folderId) qs.set('folderId', params.folderId);
    if (params.search) qs.set('search', params.search);
    if (params.trash) qs.set('trash', 'true');
    return this.request<{ folders: FolderItem[]; files: FileItem[]; sharedWithMe: FileItem[] }>(
      `/files?${qs.toString()}`
    );
  }

  public async createFolder(name: string, parentId: string | null) {
    return this.request<{ folder: FolderItem }>('/folders', {
      method: 'POST',
      body: JSON.stringify({ name, parentId }),
    });
  }

  public async getFileDetails(fileId: string) {
    return this.request<{
      file: FileItem;
      currentVersion: FileVersionItem | null;
      versions: FileVersionItem[];
      shares: Array<{
        id: string;
        sharedWithUserId: string | null;
        shareToken: string | null;
        permission: string;
        expiresAt: string | null;
        maxDownloads: number | null;
        downloadCount: number;
        isRevoked: boolean;
      }>;
      chunkPlacements: Array<{
        chunkIndex: number;
        chunkHash: string;
        sizeBytes: number;
        replicas: Array<{ nodeId: string; status: string }>;
      }>;
    }>(`/files/${fileId}`);
  }

  public async updateFile(fileId: string, patch: { name?: string; isPrivate?: boolean; replicationFactor?: number }) {
    return this.request<{ file: FileItem }>(`/files/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  public async deleteFile(fileId: string, permanent = false) {
    return this.request<{ ok: boolean }>(`/files/${fileId}?permanent=${permanent}`, {
      method: 'DELETE',
    });
  }

  public async restoreFile(fileId: string) {
    return this.request<{ file: FileItem }>(`/files/${fileId}/restore`, { method: 'POST' });
  }

  public async restoreVersion(fileId: string, versionId: string) {
    return this.request<{ version: FileVersionItem }>(`/files/${fileId}/versions/${versionId}/restore`, {
      method: 'POST',
    });
  }

  public async createSignedUrl(fileId: string, versionId?: string) {
    return this.request<{ url: string; expiresAt: string }>(`/files/${fileId}/signed-url`, {
      method: 'POST',
      body: JSON.stringify({ versionId, expiresInSeconds: 300 }),
    });
  }

  public async downloadFileBlob(fileId: string, versionId?: string) {
    const qs = versionId ? `?versionId=${encodeURIComponent(versionId)}` : '';
    const res = await fetch(`${API_BASE}/files/${fileId}/download${qs}`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || 'Download failed');
    }
    const blob = await res.blob();
    return {
      blob,
      failover: res.headers.get('X-CloudVault-Failover') === 'true',
      servedNodes: res.headers.get('X-CloudVault-Served-Nodes') || '',
    };
  }

  public async shareWithUser(fileId: string, email: string, permission: 'VIEW' | 'DOWNLOAD' | 'EDIT') {
    return this.request(`/files/${fileId}/shares/user`, {
      method: 'POST',
      body: JSON.stringify({ email, permission }),
    });
  }

  public async createShareLink(fileId: string, maxDownloads?: number | null) {
    return this.request<{ shareUrl: string; share: { id: string } }>(`/files/${fileId}/shares/link`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'DOWNLOAD', expiresInSeconds: 86400, maxDownloads: maxDownloads ?? null }),
    });
  }

  public async revokeShare(fileId: string, shareId: string) {
    return this.request(`/files/${fileId}/shares/${shareId}`, { method: 'DELETE' });
  }

  // ---- Upload Session APIs ----
  public async initiateUpload(input: {
    filename: string;
    mimeType: string;
    totalSizeBytes: number;
    chunkSizeBytes: number;
    folderId?: string | null;
    fileId?: string | null;
    expectedFileHash?: string;
    replicationFactor?: number;
  }) {
    return this.request<{
      session: { id: string; totalChunks: number; chunkSizeBytes: number; expiresAt: string };
      missingChunkIndices: number[];
    }>('/uploads/initiate', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  public async getUploadStatus(sessionId: string) {
    return this.request<{
      session: { id: string; status: string; totalChunks: number; bytesUploaded: number };
      missingChunkIndices: number[];
      uploadedChunkIndices: number[];
      progressPercent: number;
    }>(`/uploads/${sessionId}`);
  }

  public async uploadChunk(sessionId: string, chunkIndex: number, data: ArrayBuffer, chunkHash: string) {
    return this.request<{
      chunkIndex: number;
      deduplicated: boolean;
      replicatedToNodes: string[];
    }>(`/uploads/${sessionId}/chunks/${chunkIndex}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-chunk-sha256': chunkHash,
      },
      body: data,
    });
  }

  public async completeUpload(sessionId: string, expectedFileHash: string) {
    return this.request<{
      file: FileItem;
      version: FileVersionItem;
      deduplicatedChunks: number;
      totalChunks: number;
    }>(`/uploads/${sessionId}/complete`, {
      method: 'POST',
      body: JSON.stringify({ expectedFileHash }),
    });
  }

  // ---- Cluster & Consistent Hashing ----
  public async getTopology() {
    return this.request<DashboardData['cluster']>('/cluster/topology');
  }

  public async lookupPlacement(key: string, rf = 2) {
    return this.request<{ key: string; hashPosition: number; preferenceList: string[] }>(
      `/cluster/placement/${encodeURIComponent(key)}?rf=${rf}`
    );
  }

  public async registerNode(input: { id: string; name: string; region: string; virtualNodes: number }) {
    return this.request<{ node: StorageNodeItem }>('/cluster/nodes', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  public async simulateNodeFailure(nodeId: string) {
    return this.request<{ node: StorageNodeItem; recoveryJobsProcessed: number }>(
      `/cluster/nodes/${nodeId}/simulate-failure`,
      { method: 'POST' }
    );
  }

  public async recoverNode(nodeId: string) {
    return this.request<{ node: StorageNodeItem }>(`/cluster/nodes/${nodeId}/recover`, {
      method: 'POST',
    });
  }

  public async scrubCluster() {
    return this.request<{
      report: {
        chunksChecked: number;
        replicasVerified: number;
        corruptDetected: number;
        missingDetected: number;
        repairedReplicas: number;
        unrecoverableChunks: string[];
      };
    }>('/cluster/scrub', { method: 'POST' });
  }

  public async simulateBitRot(chunkHash: string, nodeId: string) {
    return this.request<{ ok: boolean }>('/cluster/simulate-bit-rot', {
      method: 'POST',
      body: JSON.stringify({ chunkHash, nodeId }),
    });
  }
}

export const api = new ApiClient();
