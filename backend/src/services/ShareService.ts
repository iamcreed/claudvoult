import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { MetadataStore } from '../metadata/MetadataStore';
import { FileShareRecord, SharePermission, UserRecord } from '../types/domain';
import { ForbiddenError } from './AuthService';
import { FileService } from './FileService';
import { ValidationError } from './UploadService';

export class ShareService {
  constructor(
    private readonly metadata: MetadataStore,
    private readonly fileService: FileService
  ) {}

  public async shareWithUser(
    owner: UserRecord,
    fileId: string,
    targetEmail: string,
    permission: SharePermission,
    expiresAt?: Date | null
  ): Promise<FileShareRecord> {
    await this.fileService.assertFileAccess(owner, fileId, 'OWNER');
    const targetUser = await this.metadata.findUserByEmail(targetEmail);
    if (!targetUser) throw new ValidationError(`User with email ${targetEmail} not found`);
    if (targetUser.id === owner.id) throw new ValidationError('Cannot share a file with yourself');

    const share = await this.metadata.createFileShare({
      id: uuidv4(),
      fileId,
      sharedById: owner.id,
      sharedWithUserId: targetUser.id,
      shareToken: null,
      permission,
      expiresAt: expiresAt || null,
      maxDownloads: null,
    });

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: owner.id,
      action: 'FILE_SHARED_WITH_USER',
      resourceType: 'FILE_SHARE',
      resourceId: share.id,
      details: { fileId, targetEmail, permission },
      severity: 'INFO',
    });

    return share;
  }

  public async createShareLink(
    owner: UserRecord,
    fileId: string,
    options: { permission?: SharePermission; expiresInSeconds?: number; maxDownloads?: number | null } = {}
  ): Promise<FileShareRecord> {
    await this.fileService.assertFileAccess(owner, fileId, 'OWNER');
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = options.expiresInSeconds
      ? new Date(Date.now() + options.expiresInSeconds * 1000)
      : null;

    const share = await this.metadata.createFileShare({
      id: uuidv4(),
      fileId,
      sharedById: owner.id,
      sharedWithUserId: null,
      shareToken: token,
      permission: options.permission || 'DOWNLOAD',
      expiresAt,
      maxDownloads: options.maxDownloads ?? null,
    });

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: owner.id,
      action: 'SHARE_LINK_CREATED',
      resourceType: 'FILE_SHARE',
      resourceId: share.id,
      details: { fileId, expiresAt, maxDownloads: share.maxDownloads },
      severity: 'INFO',
    });

    return share;
  }

  public async resolveAndConsumeShareLink(token: string) {
    const share = await this.metadata.findShareByToken(token);
    if (!share || share.isRevoked) {
      throw new ForbiddenError('Share link is invalid or has been revoked');
    }
    if (share.expiresAt && new Date() > share.expiresAt) {
      throw new ForbiddenError('Share link has expired');
    }
    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      throw new ForbiddenError('Share link download limit has been reached');
    }

    await this.metadata.incrementShareDownloadCount(share.id);
    return this.fileService.downloadVersion(share.fileId, null, null);
  }

  public async revokeShare(user: UserRecord, fileId: string, shareId: string): Promise<void> {
    await this.fileService.assertFileAccess(user, fileId, 'OWNER');
    const shares = await this.metadata.listFileShares(fileId);
    const target = shares.find((s) => s.id === shareId);
    if (!target) throw new ValidationError('Share record not found');
    await this.metadata.revokeFileShare(shareId);

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'FILE_SHARE_REVOKED',
      resourceType: 'FILE_SHARE',
      resourceId: shareId,
      details: { fileId },
      severity: 'INFO',
    });
  }
}
