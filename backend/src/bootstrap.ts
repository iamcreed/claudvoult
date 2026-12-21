import { config } from './config/env';
import { MetadataStore } from './metadata/MetadataStore';
import { PrismaMetadataStore } from './metadata/PrismaMetadataStore';
import { SqliteMetadataStore } from './metadata/SqliteMetadataStore';
import { BackgroundWorker } from './queue/BackgroundWorker';
import { MemoryQueueBackend, QueueBackend, RedisQueueBackend } from './queue/QueueBackend';
import { AuthService } from './services/AuthService';
import { DashboardService } from './services/DashboardService';
import { FileService } from './services/FileService';
import { ShareService } from './services/ShareService';
import { UploadService } from './services/UploadService';
import { ChunkEngine } from './storage/ChunkEngine';
import { StorageClusterManager } from './storage/StorageClusterManager';
import { LocalDiskNodeDriver, MinioNodeDriver, StorageNodeDriver } from './storage/StorageNodeDriver';

export interface CloudVaultRuntime {
  metadata: MetadataStore;
  driver: StorageNodeDriver;
  queue: QueueBackend;
  cluster: StorageClusterManager;
  chunkEngine: ChunkEngine;
  authService: AuthService;
  uploadService: UploadService;
  fileService: FileService;
  shareService: ShareService;
  dashboardService: DashboardService;
  worker: BackgroundWorker;
  shutdown(): Promise<void>;
}

export interface BootstrapOptions {
  dbMode?: 'postgres' | 'sqlite';
  sqlitePath?: string;
  storageDriver?: 'minio' | 'local';
  localDataDir?: string;
  queueDriver?: 'redis' | 'memory';
  seedDefaults?: boolean;
}

export async function createRuntime(options: BootstrapOptions = {}): Promise<CloudVaultRuntime> {
  const dbMode = options.dbMode || config.dbMode;
  const storageDriver = options.storageDriver || config.storageDriver;
  const queueDriver = options.queueDriver || config.queueDriver;

  const metadata: MetadataStore =
    dbMode === 'postgres'
      ? new PrismaMetadataStore()
      : new SqliteMetadataStore(options.sqlitePath || config.sqlitePath);

  await metadata.init();

  const driver: StorageNodeDriver =
    storageDriver === 'minio'
      ? new MinioNodeDriver(config.minio)
      : new LocalDiskNodeDriver(options.localDataDir || config.localDataDir);

  const queue: QueueBackend =
    queueDriver === 'redis' ? new RedisQueueBackend(config.redisUrl) : new MemoryQueueBackend();

  await queue.connect().catch(() => {
    // Graceful fallback if Redis is temporarily unavailable during startup
  });

  const cluster = new StorageClusterManager(metadata, driver);
  await cluster.initDefaultCluster();

  const chunkEngine = new ChunkEngine(metadata, driver, cluster);
  const authService = new AuthService(metadata);
  if (options.seedDefaults !== false) {
    await authService.seedDefaultUsers();
  }

  const uploadService = new UploadService(metadata, chunkEngine);
  const fileService = new FileService(metadata, chunkEngine);
  const shareService = new ShareService(metadata, fileService);
  const dashboardService = new DashboardService(metadata, cluster);
  const worker = new BackgroundWorker(metadata, cluster, chunkEngine);

  return {
    metadata,
    driver,
    queue,
    cluster,
    chunkEngine,
    authService,
    uploadService,
    fileService,
    shareService,
    dashboardService,
    worker,
    async shutdown() {
      worker.stop();
      await queue.disconnect().catch(() => {});
      await metadata.close().catch(() => {});
    },
  };
}
