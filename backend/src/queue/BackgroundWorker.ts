import { v4 as uuidv4 } from 'uuid';
import { config } from '../config/env';
import { MetadataStore } from '../metadata/MetadataStore';
import { ChunkEngine } from '../storage/ChunkEngine';
import { StorageClusterManager } from '../storage/StorageClusterManager';
import { BackgroundJobRecord } from '../types/domain';

export class BackgroundWorker {
  private timer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly metadata: MetadataStore,
    private readonly cluster: StorageClusterManager,
    private readonly chunkEngine: ChunkEngine
  ) {}

  public start(): void {
    if (this.running) return;
    this.running = true;

    this.timer = setInterval(() => {
      void this.tick();
    }, config.worker.pollIntervalMs);

    this.healthTimer = setInterval(() => {
      void this.runPeriodicMaintenance();
    }, config.worker.healthCheckIntervalMs);
  }

  public stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.timer = null;
    this.healthTimer = null;
  }

  public async runPeriodicMaintenance(): Promise<void> {
    try {
      await this.cluster.runHealthChecks();
      const expired = await this.metadata.expireStaleUploadSessions(new Date());
      for (const s of expired) {
        await this.metadata.createAuditLog({
          id: uuidv4(),
          userId: s.userId,
          action: 'UPLOAD_SESSION_EXPIRED',
          resourceType: 'UPLOAD_SESSION',
          resourceId: s.id,
          details: { filename: s.filename },
          severity: 'WARN',
        });
      }
    } catch {
      // keep worker loop resilient
    }
  }

  /** Drains all currently pending background jobs (useful both for worker loop & deterministic tests). */
  public async drainPendingJobs(maxJobs = 100): Promise<number> {
    let processed = 0;
    while (processed < maxJobs) {
      const job = await this.metadata.claimNextPendingJob();
      if (!job) break;
      await this.executeJob(job);
      processed++;
    }
    return processed;
  }

  private async tick(): Promise<void> {
    try {
      await this.drainPendingJobs(10);
    } catch {
      // resilient background loop
    }
  }

  public async executeJob(job: BackgroundJobRecord): Promise<void> {
    try {
      switch (job.type) {
        case 'REPLICATE_CHUNK': {
          const chunkHash = String(job.payload.chunkHash || '');
          const rf = Number(job.payload.targetReplicationFactor || config.upload.defaultReplicationFactor);
          if (chunkHash) {
            await this.chunkEngine.repairChunk(chunkHash, rf);
          }
          break;
        }
        case 'RECOVER_NODE': {
          const failedNodeId = String(job.payload.failedNodeId || '');
          const replicas = failedNodeId
            ? await this.metadata.listReplicasForNode(failedNodeId)
            : await this.metadata.listAllReplicas();
          const uniqueHashes = Array.from(new Set(replicas.map((r) => r.chunkHash)));
          let repairedTotal = 0;
          for (const hash of uniqueHashes) {
            const res = await this.chunkEngine.repairChunk(hash, config.upload.defaultReplicationFactor);
            repairedTotal += res.repaired;
          }
          await this.metadata.createAuditLog({
            id: uuidv4(),
            userId: null,
            action: 'NODE_RECOVERY_WORKFLOW_COMPLETED',
            resourceType: 'STORAGE_NODE',
            resourceId: failedNodeId || 'cluster',
            details: { chunksEvaluated: uniqueHashes.length, replicasRestored: repairedTotal },
            severity: 'INFO',
          });
          break;
        }
        case 'SCRUB_INTEGRITY': {
          await this.chunkEngine.scrubClusterIntegrity(config.upload.defaultReplicationFactor);
          break;
        }
        case 'EXPIRE_SESSIONS': {
          await this.metadata.expireStaleUploadSessions(new Date());
          break;
        }
        case 'HEALTH_CHECK': {
          await this.cluster.runHealthChecks();
          break;
        }
      }
      await this.metadata.completeJob(job.id);
    } catch (err) {
      await this.metadata.failJob(job.id, err instanceof Error ? err.message : 'Unknown worker error');
    }
  }
}
