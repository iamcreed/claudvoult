import { PrismaClient } from '@prisma/client';
import { MetadataStore } from './MetadataStore';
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

export class PrismaMetadataStore implements MetadataStore {
  private prisma: PrismaClient;

  constructor(prisma?: PrismaClient) {
    this.prisma = prisma || new PrismaClient();
  }

  public async init(): Promise<void> {
    await this.prisma.$connect();
  }

  public async close(): Promise<void> {
    await this.prisma.$disconnect();
  }

  private mapFile(f: {
    id: string;
    name: string;
    folderId: string | null;
    ownerId: string;
    mimeType: string;
    currentVersionId: string | null;
    isPrivate: boolean;
    isDeleted: boolean;
    deletedAt: Date | null;
    tags: string;
    replicationFactor: number;
    createdAt: Date;
    updatedAt: Date;
  }): FileRecord {
    return {
      ...f,
      tags: JSON.parse(f.tags || '[]'),
    };
  }

  public async createUser(input: {
    id: string;
    email: string;
    name: string;
    passwordHash: string;
    role: UserRole;
    storageQuotaBytes: number;
  }): Promise<UserRecord> {
    const u = await this.prisma.user.create({
      data: {
        id: input.id,
        email: input.email.toLowerCase(),
        name: input.name,
        passwordHash: input.passwordHash,
        role: input.role,
        storageQuotaBytes: BigInt(input.storageQuotaBytes),
      },
    });
    return { ...u, storageQuotaBytes: Number(u.storageQuotaBytes) };
  }

  public async findUserByEmail(email: string): Promise<UserRecord | null> {
    const u = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    return u ? { ...u, storageQuotaBytes: Number(u.storageQuotaBytes) } : null;
  }

  public async findUserById(id: string): Promise<UserRecord | null> {
    const u = await this.prisma.user.findUnique({ where: { id } });
    return u ? { ...u, storageQuotaBytes: Number(u.storageQuotaBytes) } : null;
  }

  public async listUsers(): Promise<UserRecord[]> {
    const users = await this.prisma.user.findMany({ orderBy: { createdAt: 'desc' } });
    return users.map((u) => ({ ...u, storageQuotaBytes: Number(u.storageQuotaBytes) }));
  }

  public async getUserLogicalUsageBytes(userId: string): Promise<number> {
    const files = await this.prisma.file.findMany({
      where: { ownerId: userId, isDeleted: false, currentVersionId: { not: null } },
      select: { currentVersionId: true },
    });
    const versionIds = files.map((f) => f.currentVersionId!).filter(Boolean);
    if (versionIds.length === 0) return 0;
    const agg = await this.prisma.fileVersion.aggregate({
      where: { id: { in: versionIds } },
      _sum: { sizeBytes: true },
    });
    return Number(agg._sum.sizeBytes || 0);
  }

  public async createFolder(input: {
    id: string;
    name: string;
    ownerId: string;
    parentId: string | null;
    path: string;
  }): Promise<FolderRecord> {
    return this.prisma.folder.create({ data: input });
  }

  public async findFolderById(id: string): Promise<FolderRecord | null> {
    return this.prisma.folder.findUnique({ where: { id } });
  }

  public async listFolders(ownerId: string, parentId: string | null, includeDeleted = false): Promise<FolderRecord[]> {
    return this.prisma.folder.findMany({
      where: {
        ownerId,
        parentId,
        ...(includeDeleted ? {} : { isDeleted: false }),
      },
      orderBy: { name: 'asc' },
    });
  }

  public async softDeleteFolder(id: string): Promise<void> {
    await this.prisma.folder.update({ where: { id }, data: { isDeleted: true, deletedAt: new Date() } });
  }

  public async restoreFolder(id: string): Promise<void> {
    await this.prisma.folder.update({ where: { id }, data: { isDeleted: false, deletedAt: null } });
  }

  public async renameFolder(id: string, name: string, path: string): Promise<FolderRecord> {
    return this.prisma.folder.update({ where: { id }, data: { name, path } });
  }

  public async createFile(input: {
    id: string;
    name: string;
    folderId: string | null;
    ownerId: string;
    mimeType: string;
    isPrivate: boolean;
    tags: string[];
    replicationFactor: number;
  }): Promise<FileRecord> {
    const f = await this.prisma.file.create({
      data: {
        id: input.id,
        name: input.name,
        folderId: input.folderId,
        ownerId: input.ownerId,
        mimeType: input.mimeType,
        isPrivate: input.isPrivate,
        tags: JSON.stringify(input.tags),
        replicationFactor: input.replicationFactor,
      },
    });
    return this.mapFile(f);
  }

  public async findFileById(id: string): Promise<FileRecord | null> {
    const f = await this.prisma.file.findUnique({ where: { id } });
    return f ? this.mapFile(f) : null;
  }

  public async listFiles(
    ownerId: string,
    options: { folderId?: string | null; includeDeleted?: boolean; search?: string } = {}
  ): Promise<FileWithDetails[]> {
    const files = await this.prisma.file.findMany({
      where: {
        ownerId,
        ...(options.includeDeleted ? {} : { isDeleted: false }),
        ...(options.folderId !== undefined ? { folderId: options.folderId } : {}),
        ...(options.search ? { name: { contains: options.search, mode: 'insensitive' } } : {}),
      },
      include: {
        versions: { orderBy: { versionNumber: 'desc' } },
        shares: { where: { isRevoked: false } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    return files.map((f) => {
      const base = this.mapFile(f);
      const current = f.versions.find((v) => v.id === f.currentVersionId) || f.versions[0] || null;
      return {
        ...base,
        currentVersion: current ? { ...current, sizeBytes: Number(current.sizeBytes) } : null,
        versionCount: f.versions.length,
        shareCount: f.shares.length,
      };
    });
  }

  public async listSharedWithUserFiles(userId: string): Promise<FileWithDetails[]> {
    const shares = await this.prisma.fileShare.findMany({
      where: { sharedWithUserId: userId, isRevoked: false },
      include: {
        file: {
          include: {
            versions: { orderBy: { versionNumber: 'desc' } },
            shares: { where: { isRevoked: false } },
          },
        },
      },
    });

    const seen = new Set<string>();
    const out: FileWithDetails[] = [];
    for (const s of shares) {
      if (s.file.isDeleted || seen.has(s.file.id)) continue;
      seen.add(s.file.id);
      const base = this.mapFile(s.file);
      const current = s.file.versions.find((v) => v.id === s.file.currentVersionId) || s.file.versions[0] || null;
      out.push({
        ...base,
        currentVersion: current ? { ...current, sizeBytes: Number(current.sizeBytes) } : null,
        versionCount: s.file.versions.length,
        shareCount: s.file.shares.length,
      });
    }
    return out;
  }

  public async updateFile(
    id: string,
    patch: Partial<Pick<FileRecord, 'name' | 'folderId' | 'currentVersionId' | 'isPrivate' | 'isDeleted' | 'deletedAt' | 'tags' | 'replicationFactor'>>
  ): Promise<FileRecord> {
    const f = await this.prisma.file.update({
      where: { id },
      data: {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.folderId !== undefined ? { folderId: patch.folderId } : {}),
        ...(patch.currentVersionId !== undefined ? { currentVersionId: patch.currentVersionId } : {}),
        ...(patch.isPrivate !== undefined ? { isPrivate: patch.isPrivate } : {}),
        ...(patch.isDeleted !== undefined ? { isDeleted: patch.isDeleted } : {}),
        ...(patch.deletedAt !== undefined ? { deletedAt: patch.deletedAt } : {}),
        ...(patch.tags !== undefined ? { tags: JSON.stringify(patch.tags) } : {}),
        ...(patch.replicationFactor !== undefined ? { replicationFactor: patch.replicationFactor } : {}),
      },
    });
    return this.mapFile(f);
  }

  public async permanentlyDeleteFile(id: string): Promise<{ dereferencedChunkHashes: string[] }> {
    const versions = await this.listFileVersions(id);
    const deref: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      for (const v of versions) {
        const chunks = await tx.fileVersionChunk.findMany({ where: { versionId: v.id } });
        for (const vc of chunks) {
          await tx.chunk.update({ where: { hash: vc.chunkHash }, data: { refCount: { decrement: 1 } } });
          deref.push(vc.chunkHash);
        }
      }
      await tx.file.delete({ where: { id } });
    });
    return { dereferencedChunkHashes: Array.from(new Set(deref)) };
  }

  public async createFileVersion(input: {
    id: string;
    fileId: string;
    versionNumber: number;
    sizeBytes: number;
    sha256Hash: string;
    totalChunks: number;
    chunkSizeBytes: number;
    createdById: string;
    chunks: Array<{ chunkIndex: number; chunkHash: string; offsetBytes: number; sizeBytes: number }>;
  }): Promise<FileVersionRecord> {
    const v = await this.prisma.$transaction(async (tx) => {
      const created = await tx.fileVersion.create({
        data: {
          id: input.id,
          fileId: input.fileId,
          versionNumber: input.versionNumber,
          sizeBytes: BigInt(input.sizeBytes),
          sha256Hash: input.sha256Hash,
          totalChunks: input.totalChunks,
          chunkSizeBytes: input.chunkSizeBytes,
          createdById: input.createdById,
          chunks: {
            create: input.chunks.map((c) => ({
              chunkIndex: c.chunkIndex,
              chunkHash: c.chunkHash,
              offsetBytes: BigInt(c.offsetBytes),
              sizeBytes: c.sizeBytes,
            })),
          },
        },
      });
      await tx.file.update({ where: { id: input.fileId }, data: { currentVersionId: created.id } });
      return created;
    });
    return { ...v, sizeBytes: Number(v.sizeBytes) };
  }

  public async findFileVersionById(versionId: string): Promise<FileVersionRecord | null> {
    const v = await this.prisma.fileVersion.findUnique({ where: { id: versionId } });
    return v ? { ...v, sizeBytes: Number(v.sizeBytes) } : null;
  }

  public async listFileVersions(fileId: string): Promise<FileVersionRecord[]> {
    const rows = await this.prisma.fileVersion.findMany({ where: { fileId }, orderBy: { versionNumber: 'desc' } });
    return rows.map((v) => ({ ...v, sizeBytes: Number(v.sizeBytes) }));
  }

  public async getNextVersionNumber(fileId: string): Promise<number> {
    const agg = await this.prisma.fileVersion.aggregate({ where: { fileId }, _max: { versionNumber: true } });
    return (agg._max.versionNumber || 0) + 1;
  }

  public async getVersionChunks(versionId: string): Promise<FileVersionChunkRecord[]> {
    const rows = await this.prisma.fileVersionChunk.findMany({ where: { versionId }, orderBy: { chunkIndex: 'asc' } });
    return rows.map((r) => ({ ...r, offsetBytes: Number(r.offsetBytes) }));
  }

  public async upsertChunkIncrementRef(hash: string, sizeBytes: number): Promise<{ chunk: ChunkRecord; isNew: boolean }> {
    const existing = await this.prisma.chunk.findUnique({ where: { hash } });
    if (existing) {
      const updated = await this.prisma.chunk.update({ where: { hash }, data: { refCount: { increment: 1 } } });
      return { chunk: updated, isNew: false };
    }
    const created = await this.prisma.chunk.create({ data: { hash, sizeBytes, refCount: 1 } });
    return { chunk: created, isNew: true };
  }

  public async findChunkByHash(hash: string): Promise<ChunkRecord | null> {
    return this.prisma.chunk.findUnique({ where: { hash } });
  }

  public async listAllChunks(): Promise<ChunkRecord[]> {
    return this.prisma.chunk.findMany();
  }

  public async decrementChunkRef(hash: string): Promise<ChunkRecord | null> {
    const existing = await this.prisma.chunk.findUnique({ where: { hash } });
    if (!existing) return null;
    return this.prisma.chunk.update({ where: { hash }, data: { refCount: Math.max(0, existing.refCount - 1) } });
  }

  public async deleteChunkIfUnreferenced(hash: string): Promise<boolean> {
    const res = await this.prisma.chunk.deleteMany({ where: { hash, refCount: { lte: 0 } } });
    return res.count > 0;
  }

  public async upsertChunkReplica(input: {
    id: string;
    chunkHash: string;
    nodeId: string;
    storageKey: string;
    status: ReplicaStatus;
  }): Promise<ChunkReplicaRecord> {
    return this.prisma.chunkReplica.upsert({
      where: { chunkHash_nodeId: { chunkHash: input.chunkHash, nodeId: input.nodeId } },
      update: { storageKey: input.storageKey, status: input.status, checksumVerifiedAt: new Date() },
      create: { ...input, checksumVerifiedAt: new Date() },
    });
  }

  public async listReplicasForChunk(chunkHash: string): Promise<ChunkReplicaRecord[]> {
    return this.prisma.chunkReplica.findMany({ where: { chunkHash } });
  }

  public async listReplicasForNode(nodeId: string): Promise<ChunkReplicaRecord[]> {
    return this.prisma.chunkReplica.findMany({ where: { nodeId } });
  }

  public async listAllReplicas(): Promise<ChunkReplicaRecord[]> {
    return this.prisma.chunkReplica.findMany();
  }

  public async updateReplicaStatus(chunkHash: string, nodeId: string, status: ReplicaStatus, verifiedAt?: Date): Promise<void> {
    await this.prisma.chunkReplica.update({
      where: { chunkHash_nodeId: { chunkHash, nodeId } },
      data: { status, checksumVerifiedAt: verifiedAt || new Date() },
    });
  }

  public async deleteReplica(chunkHash: string, nodeId: string): Promise<void> {
    await this.prisma.chunkReplica.deleteMany({ where: { chunkHash, nodeId } });
  }

  public async upsertStorageNode(input: {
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
  }): Promise<StorageNodeRecord> {
    const n = await this.prisma.storageNode.upsert({
      where: { id: input.id },
      update: {
        name: input.name,
        endpoint: input.endpoint,
        bucket: input.bucket,
        region: input.region,
        status: input.status,
        capacityBytes: BigInt(input.capacityBytes),
        usedBytes: BigInt(input.usedBytes),
        virtualNodes: input.virtualNodes,
        latencyMs: input.latencyMs,
        simulatedFailure: input.simulatedFailure,
        lastHeartbeatAt: new Date(),
      },
      create: {
        ...input,
        capacityBytes: BigInt(input.capacityBytes),
        usedBytes: BigInt(input.usedBytes),
      },
    });
    return { ...n, capacityBytes: Number(n.capacityBytes), usedBytes: Number(n.usedBytes) };
  }

  public async findStorageNodeById(id: string): Promise<StorageNodeRecord | null> {
    const n = await this.prisma.storageNode.findUnique({ where: { id } });
    return n ? { ...n, capacityBytes: Number(n.capacityBytes), usedBytes: Number(n.usedBytes) } : null;
  }

  public async listStorageNodes(): Promise<StorageNodeRecord[]> {
    const rows = await this.prisma.storageNode.findMany({ orderBy: { id: 'asc' } });
    return rows.map((n) => ({ ...n, capacityBytes: Number(n.capacityBytes), usedBytes: Number(n.usedBytes) }));
  }

  public async updateStorageNode(
    id: string,
    patch: Partial<Pick<StorageNodeRecord, 'status' | 'usedBytes' | 'lastHeartbeatAt' | 'latencyMs' | 'simulatedFailure' | 'virtualNodes'>>
  ): Promise<StorageNodeRecord> {
    const n = await this.prisma.storageNode.update({
      where: { id },
      data: {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.usedBytes !== undefined ? { usedBytes: BigInt(patch.usedBytes) } : {}),
        ...(patch.lastHeartbeatAt !== undefined ? { lastHeartbeatAt: patch.lastHeartbeatAt } : {}),
        ...(patch.latencyMs !== undefined ? { latencyMs: patch.latencyMs } : {}),
        ...(patch.simulatedFailure !== undefined ? { simulatedFailure: patch.simulatedFailure } : {}),
        ...(patch.virtualNodes !== undefined ? { virtualNodes: patch.virtualNodes } : {}),
      },
    });
    return { ...n, capacityBytes: Number(n.capacityBytes), usedBytes: Number(n.usedBytes) };
  }

  public async deleteStorageNode(id: string): Promise<void> {
    await this.prisma.storageNode.delete({ where: { id } });
  }

  public async createUploadSession(input: {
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
  }): Promise<UploadSessionRecord> {
    const s = await this.prisma.uploadSession.create({
      data: {
        ...input,
        totalSizeBytes: BigInt(input.totalSizeBytes),
        bytesUploaded: BigInt(0),
      },
    });
    return { ...s, totalSizeBytes: Number(s.totalSizeBytes), bytesUploaded: Number(s.bytesUploaded) };
  }

  public async findUploadSessionById(id: string): Promise<UploadSessionRecord | null> {
    const s = await this.prisma.uploadSession.findUnique({ where: { id } });
    return s ? { ...s, totalSizeBytes: Number(s.totalSizeBytes), bytesUploaded: Number(s.bytesUploaded) } : null;
  }

  public async listUploadSessions(options: { userId?: string; status?: UploadSessionStatus; limit?: number } = {}): Promise<UploadSessionRecord[]> {
    const rows = await this.prisma.uploadSession.findMany({
      where: {
        ...(options.userId ? { userId: options.userId } : {}),
        ...(options.status ? { status: options.status } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: options.limit || 50,
    });
    return rows.map((s) => ({ ...s, totalSizeBytes: Number(s.totalSizeBytes), bytesUploaded: Number(s.bytesUploaded) }));
  }

  public async updateUploadSession(
    id: string,
    patch: Partial<Pick<UploadSessionRecord, 'status' | 'bytesUploaded' | 'errorMessage' | 'fileId' | 'expiresAt'>>
  ): Promise<UploadSessionRecord> {
    const s = await this.prisma.uploadSession.update({
      where: { id },
      data: {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.bytesUploaded !== undefined ? { bytesUploaded: BigInt(patch.bytesUploaded) } : {}),
        ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
        ...(patch.fileId !== undefined ? { fileId: patch.fileId } : {}),
        ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      },
    });
    return { ...s, totalSizeBytes: Number(s.totalSizeBytes), bytesUploaded: Number(s.bytesUploaded) };
  }

  public async recordUploadedChunk(input: {
    id: string;
    sessionId: string;
    chunkIndex: number;
    chunkHash: string;
    sizeBytes: number;
    status: 'UPLOADED' | 'FAILED';
  }): Promise<UploadChunkRecordDTO> {
    const rec = await this.prisma.uploadChunkRecord.upsert({
      where: { sessionId_chunkIndex: { sessionId: input.sessionId, chunkIndex: input.chunkIndex } },
      update: { chunkHash: input.chunkHash, sizeBytes: input.sizeBytes, status: input.status, receivedAt: new Date() },
      create: input,
    });
    const agg = await this.prisma.uploadChunkRecord.aggregate({
      where: { sessionId: input.sessionId, status: 'UPLOADED' },
      _sum: { sizeBytes: true },
    });
    await this.prisma.uploadSession.update({
      where: { id: input.sessionId },
      data: { bytesUploaded: BigInt(agg._sum.sizeBytes || 0) },
    });
    return rec;
  }

  public async listUploadedChunks(sessionId: string): Promise<UploadChunkRecordDTO[]> {
    return this.prisma.uploadChunkRecord.findMany({ where: { sessionId }, orderBy: { chunkIndex: 'asc' } });
  }

  public async expireStaleUploadSessions(now = new Date()): Promise<UploadSessionRecord[]> {
    const stale = await this.prisma.uploadSession.findMany({
      where: { status: 'ACTIVE', expiresAt: { lte: now } },
    });
    if (stale.length > 0) {
      await this.prisma.uploadSession.updateMany({
        where: { status: 'ACTIVE', expiresAt: { lte: now } },
        data: { status: 'EXPIRED', errorMessage: 'Upload session expired due to TTL' },
      });
    }
    return stale.map((s) => ({
      ...s,
      status: 'EXPIRED' as UploadSessionStatus,
      totalSizeBytes: Number(s.totalSizeBytes),
      bytesUploaded: Number(s.bytesUploaded),
    }));
  }

  public async createFileShare(input: {
    id: string;
    fileId: string;
    sharedById: string;
    sharedWithUserId: string | null;
    shareToken: string | null;
    permission: SharePermission;
    expiresAt: Date | null;
    maxDownloads: number | null;
  }): Promise<FileShareRecord> {
    return this.prisma.fileShare.create({ data: input });
  }

  public async listFileShares(fileId: string): Promise<FileShareRecord[]> {
    return this.prisma.fileShare.findMany({ where: { fileId }, orderBy: { createdAt: 'desc' } });
  }

  public async findShareByToken(token: string): Promise<FileShareRecord | null> {
    return this.prisma.fileShare.findUnique({ where: { shareToken: token } });
  }

  public async findUserShareForFile(fileId: string, userId: string): Promise<FileShareRecord | null> {
    return this.prisma.fileShare.findFirst({ where: { fileId, sharedWithUserId: userId, isRevoked: false } });
  }

  public async incrementShareDownloadCount(shareId: string): Promise<void> {
    await this.prisma.fileShare.update({ where: { id: shareId }, data: { downloadCount: { increment: 1 } } });
  }

  public async revokeFileShare(shareId: string): Promise<void> {
    await this.prisma.fileShare.update({ where: { id: shareId }, data: { isRevoked: true } });
  }

  public async createAuditLog(input: {
    id: string;
    userId: string | null;
    action: string;
    resourceType: string;
    resourceId: string;
    details: Record<string, unknown>;
    severity: 'INFO' | 'WARN' | 'ERROR';
  }): Promise<AuditLogRecord> {
    const log = await this.prisma.auditLog.create({
      data: {
        ...input,
        details: JSON.stringify(input.details),
      },
    });
    return {
      ...log,
      details: JSON.parse(log.details),
      severity: log.severity as 'INFO' | 'WARN' | 'ERROR',
    };
  }

  public async listAuditLogs(options: { limit?: number; action?: string; userId?: string } = {}): Promise<AuditLogRecord[]> {
    const rows = await this.prisma.auditLog.findMany({
      where: {
        ...(options.action ? { action: options.action } : {}),
        ...(options.userId ? { userId: options.userId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: options.limit || 100,
    });
    return rows.map((log) => ({
      ...log,
      details: JSON.parse(log.details || '{}'),
      severity: log.severity as 'INFO' | 'WARN' | 'ERROR',
    }));
  }

  public async enqueueJob(input: {
    id: string;
    type: BackgroundJobRecord['type'];
    payload: Record<string, unknown>;
  }): Promise<BackgroundJobRecord> {
    const j = await this.prisma.backgroundJob.create({
      data: {
        id: input.id,
        type: input.type,
        payload: JSON.stringify(input.payload),
      },
    });
    return {
      ...j,
      type: j.type as BackgroundJobRecord['type'],
      payload: JSON.parse(j.payload),
    };
  }

  public async claimNextPendingJob(): Promise<BackgroundJobRecord | null> {
    const next = await this.prisma.backgroundJob.findFirst({
      where: { status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
    });
    if (!next) return null;
    const updated = await this.prisma.backgroundJob.update({
      where: { id: next.id },
      data: { status: 'PROCESSING', attempts: { increment: 1 } },
    });
    return {
      ...updated,
      type: updated.type as BackgroundJobRecord['type'],
      payload: JSON.parse(updated.payload),
    };
  }

  public async completeJob(id: string): Promise<void> {
    await this.prisma.backgroundJob.update({
      where: { id },
      data: { status: 'COMPLETED', processedAt: new Date() },
    });
  }

  public async failJob(id: string, error: string): Promise<void> {
    await this.prisma.backgroundJob.update({
      where: { id },
      data: { status: 'FAILED', error, processedAt: new Date() },
    });
  }

  public async listJobs(options: { status?: JobStatus; limit?: number } = {}): Promise<BackgroundJobRecord[]> {
    const rows = await this.prisma.backgroundJob.findMany({
      where: { ...(options.status ? { status: options.status } : {}) },
      orderBy: { createdAt: 'desc' },
      take: options.limit || 50,
    });
    return rows.map((j) => ({
      ...j,
      type: j.type as BackgroundJobRecord['type'],
      payload: JSON.parse(j.payload),
    }));
  }

  public async getStorageMetrics() {
    const [totalUsers, totalFiles, trashedFiles, versionAgg, chunkAgg, healthyReplicas, degradedOrCorruptReplicas] =
      await Promise.all([
        this.prisma.user.count(),
        this.prisma.file.count({ where: { isDeleted: false } }),
        this.prisma.file.count({ where: { isDeleted: true } }),
        this.prisma.fileVersion.aggregate({ _count: true, _sum: { sizeBytes: true } }),
        this.prisma.chunk.aggregate({ _count: true, _sum: { sizeBytes: true } }),
        this.prisma.chunkReplica.findMany({
          where: { status: 'HEALTHY' },
          include: { chunk: { select: { sizeBytes: true } } },
        }),
        this.prisma.chunkReplica.count({ where: { status: { not: 'HEALTHY' } } }),
      ]);

    const totalReplicatedBytes = healthyReplicas.reduce((sum, r) => sum + r.chunk.sizeBytes, 0);
    return {
      totalUsers,
      totalFiles,
      trashedFiles,
      totalVersions: versionAgg._count,
      uniqueChunks: chunkAgg._count,
      totalLogicalBytes: Number(versionAgg._sum.sizeBytes || 0),
      totalPhysicalBytes: Number(chunkAgg._sum.sizeBytes || 0),
      totalReplicatedBytes,
      healthyReplicas: healthyReplicas.length,
      degradedOrCorruptReplicas,
    };
  }
}
