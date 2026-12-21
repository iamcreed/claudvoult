import {
  AuditLogRecord,
  BackgroundJobRecord,
  ChunkRecord,
  ChunkReplicaRecord,
  FileRecord,
  FileShareRecord,
  FileVersionChunkRecord,
  FileVersionRecord,
  FileWithDetails,
  FolderRecord,
  JobStatus,
  NodeStatus,
  ReplicaStatus,
  SharePermission,
  StorageNodeRecord,
  UploadChunkRecordDTO,
  UploadSessionRecord,
  UploadSessionStatus,
  UserRecord,
  UserRole,
} from '../types/domain';

export interface MetadataStore {
  init(): Promise<void>;
  close(): Promise<void>;

  // Users
  createUser(input: {
    id: string;
    email: string;
    name: string;
    passwordHash: string;
    role: UserRole;
    storageQuotaBytes: number;
  }): Promise<UserRecord>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  listUsers(): Promise<UserRecord[]>;
  getUserLogicalUsageBytes(userId: string): Promise<number>;

  // Folders
  createFolder(input: {
    id: string;
    name: string;
    ownerId: string;
    parentId: string | null;
    path: string;
  }): Promise<FolderRecord>;
  findFolderById(id: string): Promise<FolderRecord | null>;
  listFolders(ownerId: string, parentId: string | null, includeDeleted?: boolean): Promise<FolderRecord[]>;
  softDeleteFolder(id: string): Promise<void>;
  restoreFolder(id: string): Promise<void>;
  renameFolder(id: string, name: string, path: string): Promise<FolderRecord>;

  // Files & Versions
  createFile(input: {
    id: string;
    name: string;
    folderId: string | null;
    ownerId: string;
    mimeType: string;
    isPrivate: boolean;
    tags: string[];
    replicationFactor: number;
  }): Promise<FileRecord>;
  findFileById(id: string): Promise<FileRecord | null>;
  listFiles(ownerId: string, options?: { folderId?: string | null; includeDeleted?: boolean; search?: string }): Promise<FileWithDetails[]>;
  listSharedWithUserFiles(userId: string): Promise<FileWithDetails[]>;
  updateFile(
    id: string,
    patch: Partial<Pick<FileRecord, 'name' | 'folderId' | 'currentVersionId' | 'isPrivate' | 'isDeleted' | 'deletedAt' | 'tags' | 'replicationFactor'>>
  ): Promise<FileRecord>;
  permanentlyDeleteFile(id: string): Promise<{ dereferencedChunkHashes: string[] }>;

  createFileVersion(input: {
    id: string;
    fileId: string;
    versionNumber: number;
    sizeBytes: number;
    sha256Hash: string;
    totalChunks: number;
    chunkSizeBytes: number;
    createdById: string;
    chunks: Array<{ chunkIndex: number; chunkHash: string; offsetBytes: number; sizeBytes: number }>;
  }): Promise<FileVersionRecord>;
  findFileVersionById(versionId: string): Promise<FileVersionRecord | null>;
  listFileVersions(fileId: string): Promise<FileVersionRecord[]>;
  getNextVersionNumber(fileId: string): Promise<number>;
  getVersionChunks(versionId: string): Promise<FileVersionChunkRecord[]>;

  // Content-Addressable Chunks & Replicas
  upsertChunkIncrementRef(hash: string, sizeBytes: number): Promise<{ chunk: ChunkRecord; isNew: boolean }>;
  findChunkByHash(hash: string): Promise<ChunkRecord | null>;
  listAllChunks(): Promise<ChunkRecord[]>;
  decrementChunkRef(hash: string): Promise<ChunkRecord | null>;
  deleteChunkIfUnreferenced(hash: string): Promise<boolean>;

  upsertChunkReplica(input: {
    id: string;
    chunkHash: string;
    nodeId: string;
    storageKey: string;
    status: ReplicaStatus;
  }): Promise<ChunkReplicaRecord>;
  listReplicasForChunk(chunkHash: string): Promise<ChunkReplicaRecord[]>;
  listReplicasForNode(nodeId: string): Promise<ChunkReplicaRecord[]>;
  listAllReplicas(): Promise<ChunkReplicaRecord[]>;
  updateReplicaStatus(chunkHash: string, nodeId: string, status: ReplicaStatus, verifiedAt?: Date): Promise<void>;
  deleteReplica(chunkHash: string, nodeId: string): Promise<void>;

  // Storage Nodes
  upsertStorageNode(input: {
    id: string;
    name: string;
    endpoint: string;
    bucket: string;
    region: string;
    status: NodeStatus;
    capacityBytes: number;
    usedBytes: number;
    virtualNodes: number;
    latencyMs: number;
    simulatedFailure: boolean;
  }): Promise<StorageNodeRecord>;
  findStorageNodeById(id: string): Promise<StorageNodeRecord | null>;
  listStorageNodes(): Promise<StorageNodeRecord[]>;
  updateStorageNode(
    id: string,
    patch: Partial<Pick<StorageNodeRecord, 'status' | 'usedBytes' | 'lastHeartbeatAt' | 'latencyMs' | 'simulatedFailure' | 'virtualNodes'>>
  ): Promise<StorageNodeRecord>;
  deleteStorageNode(id: string): Promise<void>;

  // Upload Sessions
  createUploadSession(input: {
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
    expiresAt: Date;
  }): Promise<UploadSessionRecord>;
  findUploadSessionById(id: string): Promise<UploadSessionRecord | null>;
  listUploadSessions(options?: { userId?: string; status?: UploadSessionStatus; limit?: number }): Promise<UploadSessionRecord[]>;
  updateUploadSession(
    id: string,
    patch: Partial<Pick<UploadSessionRecord, 'status' | 'bytesUploaded' | 'errorMessage' | 'fileId' | 'expiresAt'>>
  ): Promise<UploadSessionRecord>;
  recordUploadedChunk(input: {
    id: string;
    sessionId: string;
    chunkIndex: number;
    chunkHash: string;
    sizeBytes: number;
    status: 'UPLOADED' | 'FAILED';
  }): Promise<UploadChunkRecordDTO>;
  listUploadedChunks(sessionId: string): Promise<UploadChunkRecordDTO[]>;
  expireStaleUploadSessions(now?: Date): Promise<UploadSessionRecord[]>;

  // File Shares
  createFileShare(input: {
    id: string;
    fileId: string;
    sharedById: string;
    sharedWithUserId: string | null;
    shareToken: string | null;
    permission: SharePermission;
    expiresAt: Date | null;
    maxDownloads: number | null;
  }): Promise<FileShareRecord>;
  listFileShares(fileId: string): Promise<FileShareRecord[]>;
  findShareByToken(token: string): Promise<FileShareRecord | null>;
  findUserShareForFile(fileId: string, userId: string): Promise<FileShareRecord | null>;
  incrementShareDownloadCount(shareId: string): Promise<void>;
  revokeFileShare(shareId: string): Promise<void>;

  // Audit Logs & Background Jobs
  createAuditLog(input: {
    id: string;
    userId: string | null;
    action: string;
    resourceType: string;
    resourceId: string;
    details: Record<string, unknown>;
    severity: 'INFO' | 'WARN' | 'ERROR';
  }): Promise<AuditLogRecord>;
  listAuditLogs(options?: { limit?: number; action?: string; userId?: string }): Promise<AuditLogRecord[]>;

  enqueueJob(input: {
    id: string;
    type: BackgroundJobRecord['type'];
    payload: Record<string, unknown>;
  }): Promise<BackgroundJobRecord>;
  claimNextPendingJob(): Promise<BackgroundJobRecord | null>;
  completeJob(id: string): Promise<void>;
  failJob(id: string, error: string): Promise<void>;
  listJobs(options?: { status?: JobStatus; limit?: number }): Promise<BackgroundJobRecord[]>;

  // Aggregate metrics
  getStorageMetrics(): Promise<{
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
  }>;
}
