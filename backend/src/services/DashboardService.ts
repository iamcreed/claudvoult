import { MetadataStore } from '../metadata/MetadataStore';
import { StorageClusterManager } from '../storage/StorageClusterManager';
import { UserRecord } from '../types/domain';

export class DashboardService {
  constructor(
    private readonly metadata: MetadataStore,
    private readonly cluster: StorageClusterManager
  ) {}

  public async getOverview(user: UserRecord) {
    const [storage, topology, recentLogs, allSessions, jobs, userLogicalUsageBytes] = await Promise.all([
      this.metadata.getStorageMetrics(),
      this.cluster.getTopologyOverview(),
      this.metadata.listAuditLogs({ limit: 40 }),
      this.metadata.listUploadSessions({ limit: 50 }),
      this.metadata.listJobs({ limit: 30 }),
      this.metadata.getUserLogicalUsageBytes(user.id),
    ]);

    const dedupSavingsBytes = Math.max(0, storage.totalLogicalBytes - storage.totalPhysicalBytes);
    const dedupRatioPercent =
      storage.totalLogicalBytes > 0
        ? Number(((dedupSavingsBytes / storage.totalLogicalBytes) * 100).toFixed(2))
        : 0;

    const failedOrExpiredSessions = allSessions.filter(
      (s) => s.status === 'FAILED' || s.status === 'EXPIRED'
    );
    const activeSessions = allSessions.filter((s) => s.status === 'ACTIVE' || s.status === 'COMPLETING');

    const uploadEvents = recentLogs.filter((l) => l.action === 'FILE_UPLOAD_COMPLETED').length;
    const downloadEvents = recentLogs.filter((l) => l.action === 'FILE_DOWNLOADED').length;

    return {
      storage: {
        ...storage,
        dedupSavingsBytes,
        dedupRatioPercent,
        userLogicalUsageBytes,
        userQuotaBytes: user.storageQuotaBytes,
      },
      activity: {
        recentUploads: uploadEvents,
        recentDownloads: downloadEvents,
        activeSessions,
        failedOrExpiredSessions,
      },
      cluster: topology,
      recentLogs,
      backgroundJobs: jobs,
    };
  }
}
