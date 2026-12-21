import crypto from 'crypto';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config/env';
import { MetadataStore } from '../metadata/MetadataStore';
import { ChecksumMismatchError, ChunkEngine } from '../storage/ChunkEngine';
import { FileRecord, FileVersionRecord, UploadSessionRecord, UserRecord } from '../types/domain';
import { ForbiddenError } from './AuthService';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export interface InitiateUploadInput {
  filename: string;
  mimeType: string;
  totalSizeBytes: number;
  chunkSizeBytes?: number;
  folderId?: string | null;
  fileId?: string | null;
  expectedFileHash?: string | null;
  replicationFactor?: number;
  ttlMs?: number;
}

export class UploadService {
  constructor(
    private readonly metadata: MetadataStore,
    private readonly chunkEngine: ChunkEngine
  ) {}

  public validateFileConstraints(filename: string, mimeType: string, totalSizeBytes: number, chunkSizeBytes: number): void {
    if (!filename || filename.trim().length === 0) {
      throw new ValidationError('Filename is required');
    }
    const ext = path.extname(filename).toLowerCase();
    if (config.upload.blockedExtensions.includes(ext)) {
      throw new ValidationError(`File extension "${ext}" is blocked by security policy`);
    }

    const mimeAllowed = config.upload.allowedMimePrefixes.some((prefix) => mimeType.toLowerCase().startsWith(prefix));
    if (!mimeAllowed) {
      throw new ValidationError(`MIME type "${mimeType}" is not permitted`);
    }

    if (totalSizeBytes < 0 || totalSizeBytes > config.upload.maxFileSizeBytes) {
      throw new ValidationError(`File size must be between 0 and ${config.upload.maxFileSizeBytes} bytes`);
    }

    if (chunkSizeBytes < 1024 || chunkSizeBytes > config.upload.maxChunkSizeBytes) {
      throw new ValidationError(`Chunk size must be between 1024 and ${config.upload.maxChunkSizeBytes} bytes`);
    }
  }

  public async initiateSession(user: UserRecord, input: InitiateUploadInput): Promise<{
    session: UploadSessionRecord;
    missingChunkIndices: number[];
  }> {
    if (user.role === 'VIEWER') {
      throw new ForbiddenError('VIEWER role cannot initiate uploads');
    }

    const chunkSizeBytes = input.chunkSizeBytes || config.upload.defaultChunkSizeBytes;
    this.validateFileConstraints(input.filename, input.mimeType, input.totalSizeBytes, chunkSizeBytes);

    // Enforce user storage quota
    const usedBytes = await this.metadata.getUserLogicalUsageBytes(user.id);
    if (usedBytes + input.totalSizeBytes > user.storageQuotaBytes) {
      throw new ValidationError(
        `Storage quota exceeded: using ${usedBytes} of ${user.storageQuotaBytes} bytes`
      );
    }

    if (input.folderId) {
      const folder = await this.metadata.findFolderById(input.folderId);
      if (!folder || folder.ownerId !== user.id || folder.isDeleted) {
        throw new ForbiddenError('Target folder not found or access denied');
      }
    }

    if (input.fileId) {
      const file = await this.metadata.findFileById(input.fileId);
      if (!file || file.isDeleted) {
        throw new ValidationError('Target file for new version does not exist');
      }
      if (file.ownerId !== user.id) {
        const share = await this.metadata.findUserShareForFile(file.id, user.id);
        if (!share || share.permission !== 'EDIT') {
          throw new ForbiddenError('You do not have EDIT permission to upload a new version of this file');
        }
      }
    }

    const totalChunks = input.totalSizeBytes === 0 ? 1 : Math.ceil(input.totalSizeBytes / chunkSizeBytes);
    const rf = Math.max(1, Math.min(5, input.replicationFactor || config.upload.defaultReplicationFactor));
    const ttlMs = input.ttlMs || config.upload.sessionTtlMs;
    const expiresAt = new Date(Date.now() + ttlMs);

    const session = await this.metadata.createUploadSession({
      id: uuidv4(),
      userId: user.id,
      folderId: input.folderId || null,
      fileId: input.fileId || null,
      filename: path.basename(input.filename),
      mimeType: input.mimeType,
      totalSizeBytes: input.totalSizeBytes,
      chunkSizeBytes,
      totalChunks,
      expectedFileHash: input.expectedFileHash || null,
      replicationFactor: rf,
      expiresAt,
    });

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'UPLOAD_SESSION_CREATED',
      resourceType: 'UPLOAD_SESSION',
      resourceId: session.id,
      details: {
        filename: session.filename,
        totalSizeBytes: session.totalSizeBytes,
        totalChunks: session.totalChunks,
        replicationFactor: rf,
      },
      severity: 'INFO',
    });

    const missingChunkIndices = Array.from({ length: totalChunks }, (_, i) => i);
    return { session, missingChunkIndices };
  }

  public async getSessionStatus(user: UserRecord, sessionId: string) {
    let session = await this.metadata.findUploadSessionById(sessionId);
    if (!session) throw new ValidationError('Upload session not found');
    if (session.userId !== user.id && user.role !== 'ADMIN') {
      throw new ForbiddenError('Access denied to upload session');
    }

    if (session.status === 'ACTIVE' && new Date() > session.expiresAt) {
      session = await this.metadata.updateUploadSession(session.id, {
        status: 'EXPIRED',
        errorMessage: 'Upload session expired due to TTL',
      });
    }

    const chunks = await this.metadata.listUploadedChunks(session.id);
    const uploadedSet = new Set(chunks.filter((c) => c.status === 'UPLOADED').map((c) => c.chunkIndex));
    const missingChunkIndices: number[] = [];
    for (let i = 0; i < session.totalChunks; i++) {
      if (!uploadedSet.has(i)) missingChunkIndices.push(i);
    }

    const progressPercent =
      session.totalChunks === 0
        ? 100
        : Number(((uploadedSet.size / session.totalChunks) * 100).toFixed(1));

    return {
      session,
      uploadedChunkIndices: Array.from(uploadedSet).sort((a, b) => a - b),
      missingChunkIndices,
      progressPercent,
      chunks,
    };
  }

  public async uploadChunk(
    user: UserRecord,
    sessionId: string,
    chunkIndex: number,
    data: Buffer,
    expectedChunkHash?: string | null
  ) {
    const session = await this.metadata.findUploadSessionById(sessionId);
    if (!session) throw new ValidationError('Upload session not found');
    if (session.userId !== user.id) {
      throw new ForbiddenError('Only session owner can upload chunks');
    }

    if (session.status !== 'ACTIVE') {
      throw new ValidationError(`Cannot upload chunk: session status is ${session.status}`);
    }

    if (new Date() > session.expiresAt) {
      await this.metadata.updateUploadSession(session.id, {
        status: 'EXPIRED',
        errorMessage: 'Upload session expired before chunk arrived',
      });
      throw new ValidationError('Upload session has expired');
    }

    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= session.totalChunks) {
      throw new ValidationError(`Invalid chunkIndex ${chunkIndex} (expected 0..${session.totalChunks - 1})`);
    }

    if (data.length > session.chunkSizeBytes) {
      throw new ValidationError(`Chunk size ${data.length} exceeds session chunkSizeBytes ${session.chunkSizeBytes}`);
    }

    try {
      const stored = await this.chunkEngine.storeChunk(data, expectedChunkHash, session.replicationFactor);
      await this.metadata.recordUploadedChunk({
        id: uuidv4(),
        sessionId: session.id,
        chunkIndex,
        chunkHash: stored.chunkHash,
        sizeBytes: data.length,
        status: 'UPLOADED',
      });

      const updatedSession = await this.metadata.findUploadSessionById(session.id);
      const uploadedRecords = await this.metadata.listUploadedChunks(session.id);
      const uploadedCount = uploadedRecords.filter((c) => c.status === 'UPLOADED').length;

      return {
        chunkIndex,
        chunkHash: stored.chunkHash,
        sizeBytes: data.length,
        deduplicated: stored.deduplicated,
        replicatedToNodes: stored.replicatedToNodes,
        underReplicated: stored.underReplicated,
        uploadedChunks: uploadedCount,
        totalChunks: session.totalChunks,
        bytesUploaded: updatedSession?.bytesUploaded || 0,
      };
    } catch (err) {
      const actualHash = ChunkEngine.sha256(data);
      await this.metadata.recordUploadedChunk({
        id: uuidv4(),
        sessionId: session.id,
        chunkIndex,
        chunkHash: actualHash,
        sizeBytes: data.length,
        status: 'FAILED',
      });

      if (err instanceof ChecksumMismatchError) {
        await this.metadata.createAuditLog({
          id: uuidv4(),
          userId: user.id,
          action: 'CHUNK_CHECKSUM_FAILED',
          resourceType: 'UPLOAD_SESSION',
          resourceId: session.id,
          details: { chunkIndex, expected: err.expected, actual: err.actual },
          severity: 'WARN',
        });
      }
      throw err;
    }
  }

  public async completeSession(
    user: UserRecord,
    sessionId: string,
    overrideExpectedFileHash?: string | null
  ): Promise<{
    file: FileRecord;
    version: FileVersionRecord;
    deduplicatedChunks: number;
    totalChunks: number;
  }> {
    const session = await this.metadata.findUploadSessionById(sessionId);
    if (!session) throw new ValidationError('Upload session not found');
    if (session.userId !== user.id) {
      throw new ForbiddenError('Access denied');
    }
    if (session.status !== 'ACTIVE') {
      throw new ValidationError(`Upload session cannot be completed in state ${session.status}`);
    }
    if (new Date() > session.expiresAt) {
      await this.metadata.updateUploadSession(session.id, { status: 'EXPIRED' });
      throw new ValidationError('Upload session has expired');
    }

    const uploadedRecords = await this.metadata.listUploadedChunks(session.id);
    const validMap = new Map(
      uploadedRecords.filter((c) => c.status === 'UPLOADED').map((c) => [c.chunkIndex, c])
    );

    if (validMap.size !== session.totalChunks) {
      throw new ValidationError(
        `Missing chunks: uploaded ${validMap.size} of ${session.totalChunks}`
      );
    }

    await this.metadata.updateUploadSession(session.id, { status: 'COMPLETING' });

    try {
      // Verify assembled file SHA-256 across ordered chunks from replicated storage
      const fileHasher = crypto.createHash('sha256');
      let assembledSize = 0;
      const versionChunks: Array<{ chunkIndex: number; chunkHash: string; offsetBytes: number; sizeBytes: number }> = [];

      for (let idx = 0; idx < session.totalChunks; idx++) {
        const rec = validMap.get(idx)!;
        const readRes = await this.chunkEngine.readChunkWithFallback(rec.chunkHash);
        fileHasher.update(readRes.data);
        versionChunks.push({
          chunkIndex: idx,
          chunkHash: rec.chunkHash,
          offsetBytes: assembledSize,
          sizeBytes: readRes.data.length,
        });
        assembledSize += readRes.data.length;
      }

      if (assembledSize !== session.totalSizeBytes) {
        throw new ValidationError(
          `Assembled byte count (${assembledSize}) does not match declared totalSizeBytes (${session.totalSizeBytes})`
        );
      }

      const fullFileHash = fileHasher.digest('hex');
      const expectedHash = overrideExpectedFileHash || session.expectedFileHash;
      if (expectedHash && expectedHash.toLowerCase() !== fullFileHash.toLowerCase()) {
        throw new ChecksumMismatchError(expectedHash, fullFileHash);
      }

      let file: FileRecord;
      if (session.fileId) {
        file = (await this.metadata.findFileById(session.fileId))!;
      } else {
        file = await this.metadata.createFile({
          id: uuidv4(),
          name: session.filename,
          folderId: session.folderId,
          ownerId: user.id,
          mimeType: session.mimeType,
          isPrivate: true, // private by default
          tags: [],
          replicationFactor: session.replicationFactor,
        });
      }

      const nextVersionNum = await this.metadata.getNextVersionNumber(file.id);
      const version = await this.metadata.createFileVersion({
        id: uuidv4(),
        fileId: file.id,
        versionNumber: nextVersionNum,
        sizeBytes: assembledSize,
        sha256Hash: fullFileHash,
        totalChunks: session.totalChunks,
        chunkSizeBytes: session.chunkSizeBytes,
        createdById: user.id,
        chunks: versionChunks,
      });

      const updatedFile = (await this.metadata.findFileById(file.id))!;
      await this.metadata.updateUploadSession(session.id, {
        status: 'COMPLETED',
        fileId: updatedFile.id,
        bytesUploaded: assembledSize,
      });

      // Count how many chunks had refCount > 1 (deduplicated)
      let deduplicatedChunks = 0;
      for (const vc of versionChunks) {
        const chunkMeta = await this.metadata.findChunkByHash(vc.chunkHash);
        if (chunkMeta && chunkMeta.refCount > 1) deduplicatedChunks++;
      }

      await this.metadata.createAuditLog({
        id: uuidv4(),
        userId: user.id,
        action: 'FILE_UPLOAD_COMPLETED',
        resourceType: 'FILE',
        resourceId: updatedFile.id,
        details: {
          filename: updatedFile.name,
          versionNumber: version.versionNumber,
          sizeBytes: version.sizeBytes,
          sha256Hash: fullFileHash,
          deduplicatedChunks,
        },
        severity: 'INFO',
      });

      return {
        file: updatedFile,
        version,
        deduplicatedChunks,
        totalChunks: session.totalChunks,
      };
    } catch (err) {
      await this.metadata.updateUploadSession(session.id, {
        status: 'FAILED',
        errorMessage: err instanceof Error ? err.message : 'Upload assembly failed',
      });
      throw err;
    }
  }

  public async cancelSession(user: UserRecord, sessionId: string): Promise<UploadSessionRecord> {
    const session = await this.metadata.findUploadSessionById(sessionId);
    if (!session) throw new ValidationError('Upload session not found');
    if (session.userId !== user.id && user.role !== 'ADMIN') {
      throw new ForbiddenError('Access denied');
    }
    return this.metadata.updateUploadSession(session.id, { status: 'CANCELLED' });
  }
}
