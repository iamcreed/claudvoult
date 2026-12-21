import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config/env';
import { MetadataStore } from '../metadata/MetadataStore';
import { ChunkEngine } from '../storage/ChunkEngine';
import { FileRecord, FileVersionRecord, FolderRecord, SharePermission, UserRecord } from '../types/domain';
import { ForbiddenError, UnauthorizedError } from './AuthService';
import { ValidationError } from './UploadService';

export interface SignedDownloadPayload {
  fileId: string;
  versionId: string;
  userId: string;
  exp: number;
}

export class FileService {
  constructor(
    private readonly metadata: MetadataStore,
    private readonly chunkEngine: ChunkEngine
  ) {}

  public async createFolder(user: UserRecord, name: string, parentId: string | null = null): Promise<FolderRecord> {
    if (user.role === 'VIEWER') throw new ForbiddenError('VIEWER role cannot create folders');
    if (!name || !name.trim()) throw new ValidationError('Folder name is required');

    let parentPath = '';
    if (parentId) {
      const parent = await this.metadata.findFolderById(parentId);
      if (!parent || parent.ownerId !== user.id || parent.isDeleted) {
        throw new ForbiddenError('Parent folder not found');
      }
      parentPath = parent.path;
    }

    const cleanName = name.trim().replace(/[/\\]/g, '_');
    const folder = await this.metadata.createFolder({
      id: uuidv4(),
      name: cleanName,
      ownerId: user.id,
      parentId,
      path: `${parentPath}/${cleanName}`,
    });

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'FOLDER_CREATED',
      resourceType: 'FOLDER',
      resourceId: folder.id,
      details: { path: folder.path },
      severity: 'INFO',
    });

    return folder;
  }

  public async listWorkspace(user: UserRecord, options: { folderId?: string | null; search?: string; trash?: boolean } = {}) {
    const folders = options.trash
      ? []
      : await this.metadata.listFolders(user.id, options.folderId ?? null, false);

    const allFiles = await this.metadata.listFiles(user.id, {
      folderId: options.trash ? undefined : options.search ? undefined : (options.folderId ?? null),
      includeDeleted: Boolean(options.trash),
      search: options.search,
    });

    const files = options.trash ? allFiles.filter((f) => f.isDeleted) : allFiles.filter((f) => !f.isDeleted);
    const sharedWithMe = options.trash || options.folderId ? [] : await this.metadata.listSharedWithUserFiles(user.id);

    return { folders, files, sharedWithMe };
  }

  public async assertFileAccess(
    user: UserRecord,
    fileId: string,
    required: 'VIEW' | 'DOWNLOAD' | 'EDIT' | 'OWNER'
  ): Promise<FileRecord> {
    const file = await this.metadata.findFileById(fileId);
    if (!file) throw new ValidationError('File not found');

    if (file.ownerId === user.id) return file;

    if (required === 'OWNER') {
      throw new ForbiddenError('Only file owner can perform this action');
    }

    // Check explicit user share
    const share = await this.metadata.findUserShareForFile(file.id, user.id);
    if (share && !share.isRevoked && (!share.expiresAt || new Date() <= share.expiresAt)) {
      const rank: Record<SharePermission, number> = { VIEW: 1, DOWNLOAD: 2, EDIT: 3 };
      const reqRank = required === 'VIEW' ? 1 : required === 'DOWNLOAD' ? 2 : 3;
      if (rank[share.permission] >= reqRank) {
        return file;
      }
    }

    // Public file allows VIEW/DOWNLOAD to authenticated users
    if (!file.isPrivate && (required === 'VIEW' || required === 'DOWNLOAD')) {
      return file;
    }

    throw new ForbiddenError('Access denied: file is private');
  }

  public async getFileDetails(user: UserRecord, fileId: string) {
    const file = await this.assertFileAccess(user, fileId, 'VIEW');
    const versions = await this.metadata.listFileVersions(file.id);
    const shares = file.ownerId === user.id ? await this.metadata.listFileShares(file.id) : [];

    const currentVersion = versions.find((v) => v.id === file.currentVersionId) || versions[0] || null;
    const chunkPlacements: Array<{
      chunkIndex: number;
      chunkHash: string;
      sizeBytes: number;
      replicas: Array<{ nodeId: string; status: string }>;
    }> = [];

    if (currentVersion) {
      const vChunks = await this.metadata.getVersionChunks(currentVersion.id);
      for (const vc of vChunks) {
        const replicas = await this.metadata.listReplicasForChunk(vc.chunkHash);
        chunkPlacements.push({
          chunkIndex: vc.chunkIndex,
          chunkHash: vc.chunkHash,
          sizeBytes: vc.sizeBytes,
          replicas: replicas.map((r) => ({ nodeId: r.nodeId, status: r.status })),
        });
      }
    }

    return {
      file,
      currentVersion,
      versions,
      shares,
      chunkPlacements,
    };
  }

  public async updateFileMetadata(
    user: UserRecord,
    fileId: string,
    patch: { name?: string; folderId?: string | null; isPrivate?: boolean; tags?: string[]; replicationFactor?: number }
  ): Promise<FileRecord> {
    await this.assertFileAccess(user, fileId, 'OWNER');
    if (patch.folderId) {
      const folder = await this.metadata.findFolderById(patch.folderId);
      if (!folder || folder.ownerId !== user.id || folder.isDeleted) {
        throw new ForbiddenError('Target folder not found');
      }
    }
    return this.metadata.updateFile(fileId, patch);
  }

  public async softDeleteFile(user: UserRecord, fileId: string): Promise<FileRecord> {
    await this.assertFileAccess(user, fileId, 'OWNER');
    const updated = await this.metadata.updateFile(fileId, { isDeleted: true, deletedAt: new Date() });
    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'FILE_MOVED_TO_TRASH',
      resourceType: 'FILE',
      resourceId: fileId,
      details: { name: updated.name },
      severity: 'INFO',
    });
    return updated;
  }

  public async restoreFileFromTrash(user: UserRecord, fileId: string): Promise<FileRecord> {
    await this.assertFileAccess(user, fileId, 'OWNER');
    const updated = await this.metadata.updateFile(fileId, { isDeleted: false, deletedAt: null });
    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'FILE_RESTORED_FROM_TRASH',
      resourceType: 'FILE',
      resourceId: fileId,
      details: { name: updated.name },
      severity: 'INFO',
    });
    return updated;
  }

  public async permanentlyDeleteFile(user: UserRecord, fileId: string): Promise<{ garbageCollectedChunks: number }> {
    const file = await this.assertFileAccess(user, fileId, 'OWNER');
    const { dereferencedChunkHashes } = await this.metadata.permanentlyDeleteFile(fileId);
    const gcCount = await this.chunkEngine.garbageCollectUnreferencedChunks(dereferencedChunkHashes);

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'FILE_PERMANENTLY_DELETED',
      resourceType: 'FILE',
      resourceId: fileId,
      details: { name: file.name, garbageCollectedChunks: gcCount },
      severity: 'WARN',
    });

    return { garbageCollectedChunks: gcCount };
  }

  public async restoreVersion(user: UserRecord, fileId: string, versionId: string): Promise<FileVersionRecord> {
    const file = await this.assertFileAccess(user, fileId, 'EDIT');
    if (file.isDeleted) throw new ValidationError('Cannot restore version of a deleted file');

    const targetVersion = await this.metadata.findFileVersionById(versionId);
    if (!targetVersion || targetVersion.fileId !== file.id) {
      throw new ValidationError('Version not found for this file');
    }

    const oldChunks = await this.metadata.getVersionChunks(targetVersion.id);
    // Increment chunk refcounts because a new immutable version references these chunks
    for (const c of oldChunks) {
      await this.metadata.upsertChunkIncrementRef(c.chunkHash, c.sizeBytes);
    }

    const nextVersionNumber = await this.metadata.getNextVersionNumber(file.id);
    const restoredVersion = await this.metadata.createFileVersion({
      id: uuidv4(),
      fileId: file.id,
      versionNumber: nextVersionNumber,
      sizeBytes: targetVersion.sizeBytes,
      sha256Hash: targetVersion.sha256Hash,
      totalChunks: targetVersion.totalChunks,
      chunkSizeBytes: targetVersion.chunkSizeBytes,
      createdById: user.id,
      chunks: oldChunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        chunkHash: c.chunkHash,
        offsetBytes: c.offsetBytes,
        sizeBytes: c.sizeBytes,
      })),
    });

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'FILE_VERSION_RESTORED',
      resourceType: 'FILE',
      resourceId: file.id,
      details: {
        restoredFromVersion: targetVersion.versionNumber,
        newVersionNumber: restoredVersion.versionNumber,
        sha256Hash: restoredVersion.sha256Hash,
      },
      severity: 'INFO',
    });

    return restoredVersion;
  }

  public createSignedDownloadToken(user: UserRecord, fileId: string, versionId: string, expiresInSeconds = 300): {
    token: string;
    expiresAt: Date;
  } {
    const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
    const payload: SignedDownloadPayload = { fileId, versionId, userId: user.id, exp };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', config.signedUrlSecret).update(encoded).digest('base64url');
    return {
      token: `${encoded}.${sig}`,
      expiresAt: new Date(exp * 1000),
    };
  }

  public verifySignedDownloadToken(token: string): SignedDownloadPayload {
    const parts = token.split('.');
    if (parts.length !== 2) throw new UnauthorizedError('Malformed signed download token');
    const [encoded, providedSig] = parts;
    const expectedSig = crypto.createHmac('sha256', config.signedUrlSecret).update(encoded).digest('base64url');

    const a = Buffer.from(providedSig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new UnauthorizedError('Invalid signed download URL signature');
    }

    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedDownloadPayload;
    if (Math.floor(Date.now() / 1000) > payload.exp) {
      throw new UnauthorizedError('Signed download URL has expired');
    }
    return payload;
  }

  public async downloadVersion(
    fileId: string,
    versionId?: string | null,
    actorUserId?: string | null
  ): Promise<{
    file: FileRecord;
    version: FileVersionRecord;
    buffer: Buffer;
    hadFailover: boolean;
    servedFromNodes: string[];
  }> {
    const file = await this.metadata.findFileById(fileId);
    if (!file || file.isDeleted) throw new ValidationError('File not found or in trash');

    const targetVersionId = versionId || file.currentVersionId;
    if (!targetVersionId) throw new ValidationError('File has no uploaded versions');

    const version = await this.metadata.findFileVersionById(targetVersionId);
    if (!version || version.fileId !== file.id) throw new ValidationError('File version not found');

    const vChunks = await this.metadata.getVersionChunks(version.id);
    const buffers: Buffer[] = [];
    const servedFromNodes = new Set<string>();
    let hadFailover = false;

    const fullHasher = crypto.createHash('sha256');
    for (const vc of vChunks) {
      const readRes = await this.chunkEngine.readChunkWithFallback(vc.chunkHash);
      buffers.push(readRes.data);
      fullHasher.update(readRes.data);
      servedFromNodes.add(readRes.servedFromNodeId);
      if (readRes.hadFailover) hadFailover = true;
    }

    const assembled = Buffer.concat(buffers);
    const actualHash = fullHasher.digest('hex');
    if (actualHash !== version.sha256Hash) {
      throw new Error(`End-to-end file integrity check failed: expected ${version.sha256Hash}, got ${actualHash}`);
    }

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: actorUserId || null,
      action: 'FILE_DOWNLOADED',
      resourceType: 'FILE',
      resourceId: file.id,
      details: {
        versionNumber: version.versionNumber,
        sizeBytes: assembled.length,
        hadFailover,
        servedFromNodes: Array.from(servedFromNodes),
      },
      severity: hadFailover ? 'WARN' : 'INFO',
    });

    return {
      file,
      version,
      buffer: assembled,
      hadFailover,
      servedFromNodes: Array.from(servedFromNodes),
    };
  }
}
