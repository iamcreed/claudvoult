export type UserRole = 'ADMIN' | 'USER' | 'VIEWER';
export type NodeStatus = 'HEALTHY' | 'DEGRADED' | 'OFFLINE';
export type ReplicaStatus = 'HEALTHY' | 'CORRUPT' | 'MISSING' | 'SYNCING';
export type UploadSessionStatus = 'ACTIVE' | 'COMPLETING' | 'COMPLETED' | 'EXPIRED' | 'FAILED' | 'CANCELLED';
export type ChunkUploadStatus = 'UPLOADED' | 'FAILED';
export type SharePermission = 'VIEW' | 'DOWNLOAD' | 'EDIT';
export type JobStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  role: UserRole;
  storageQuotaBytes: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface FolderRecord {
  id: string;
  name: string;
  ownerId: string;
  parentId: string | null;
  path: string;
  isDeleted: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FileRecord {
  id: string;
  name: string;
  folderId: string | null;
  ownerId: string;
  mimeType: string;
  currentVersionId: string | null;
  isPrivate: boolean;
  isDeleted: boolean;
  deletedAt: Date | null;
  tags: string[];
  replicationFactor: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface FileVersionRecord {
  id: string;
  fileId: string;
  versionNumber: number;
  sizeBytes: number;
  sha256Hash: string;
  totalChunks: number;
  chunkSizeBytes: number;
  createdById: string;
  createdAt: Date;
}

export interface ChunkRecord {
  hash: string;
  sizeBytes: number;
  refCount: number;
  createdAt: Date;
}

export interface FileVersionChunkRecord {
  id: string;
  versionId: string;
  chunkIndex: number;
  chunkHash: string;
  offsetBytes: number;
  sizeBytes: number;
}

export interface StorageNodeRecord {
  id: string;
  name: string;
  endpoint: string;
  bucket: string;
  region: string;
  status: NodeStatus;
  capacityBytes: number;
  usedBytes: number;
  virtualNodes: number;
  lastHeartbeatAt: Date;
  latencyMs: number;
  simulatedFailure: boolean;
  createdAt: Date;
}

export interface ChunkReplicaRecord {
  id: string;
  chunkHash: string;
  nodeId: string;
  storageKey: string;
  status: ReplicaStatus;
  checksumVerifiedAt: Date;
  createdAt: Date;
}

export interface UploadSessionRecord {
  id: string;
  userId: string;
  folderId: string | null;
  fileId: string | null;
  filename: string;
  mimeType: string;
  totalSizeBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;
  expectedFileHash: string | null;
  replicationFactor: number;
  status: UploadSessionStatus;
  bytesUploaded: number;
  errorMessage: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadChunkRecordDTO {
  id: string;
  sessionId: string;
  chunkIndex: number;
  chunkHash: string;
  sizeBytes: number;
  status: ChunkUploadStatus;
  receivedAt: Date;
}

export interface FileShareRecord {
  id: string;
  fileId: string;
  sharedById: string;
  sharedWithUserId: string | null;
  shareToken: string | null;
  permission: SharePermission;
  expiresAt: Date | null;
  maxDownloads: number | null;
  downloadCount: number;
  isRevoked: boolean;
  createdAt: Date;
}

export interface AuditLogRecord {
  id: string;
  userId: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  details: Record<string, unknown>;
  severity: 'INFO' | 'WARN' | 'ERROR';
  createdAt: Date;
}

export interface BackgroundJobRecord {
  id: string;
  type: 'REPLICATE_CHUNK' | 'SCRUB_INTEGRITY' | 'RECOVER_NODE' | 'EXPIRE_SESSIONS' | 'HEALTH_CHECK';
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  error: string | null;
  createdAt: Date;
  processedAt: Date | null;
}

export interface FileWithDetails extends FileRecord {
  currentVersion: FileVersionRecord | null;
  versionCount: number;
  shareCount: number;
}
