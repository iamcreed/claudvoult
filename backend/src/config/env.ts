import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  port: number;
  nodeEnv: string;
  jwtSecret: string;
  signedUrlSecret: string;
  dbMode: 'postgres' | 'sqlite';
  databaseUrl: string;
  sqlitePath: string;
  storageDriver: 'minio' | 'local';
  localDataDir: string;
  minio: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    region: string;
    forcePathStyle: boolean;
  };
  queueDriver: 'redis' | 'memory';
  redisUrl: string;
  upload: {
    defaultChunkSizeBytes: number;
    maxChunkSizeBytes: number;
    maxFileSizeBytes: number;
    sessionTtlMs: number;
    defaultReplicationFactor: number;
    allowedMimePrefixes: string[];
    blockedExtensions: string[];
  };
  worker: {
    pollIntervalMs: number;
    healthCheckIntervalMs: number;
    scrubIntervalMs: number;
  };
  corsOrigin: string;
}

const rootDataDir = process.env.CLOUDVAULT_DATA_DIR
  ? path.resolve(process.env.CLOUDVAULT_DATA_DIR)
  : path.resolve(process.cwd(), '.cloudvault-data');

const dbUrl = process.env.DATABASE_URL || '';
const inferredDbMode: 'postgres' | 'sqlite' =
  process.env.DB_MODE === 'postgres' || (process.env.DB_MODE !== 'sqlite' && dbUrl.startsWith('postgresql://'))
    ? 'postgres'
    : 'sqlite';

const inferredStorageDriver: 'minio' | 'local' =
  process.env.STORAGE_DRIVER === 'minio' ? 'minio' : 'local';

const inferredQueueDriver: 'redis' | 'memory' =
  process.env.QUEUE_DRIVER === 'redis' ? 'redis' : 'memory';

export const config: AppConfig = {
  port: Number(process.env.PORT || 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  jwtSecret: process.env.JWT_SECRET || 'cloudvault-dev-jwt-secret-change-in-prod-32chars',
  signedUrlSecret: process.env.SIGNED_URL_SECRET || 'cloudvault-dev-signed-url-secret-change-in-prod',
  dbMode: inferredDbMode,
  databaseUrl: dbUrl,
  sqlitePath: process.env.SQLITE_PATH || path.join(rootDataDir, 'cloudvault.db'),
  storageDriver: inferredStorageDriver,
  localDataDir: rootDataDir,
  minio: {
    endpoint: process.env.MINIO_ENDPOINT || 'http://localhost:9000',
    accessKey: process.env.MINIO_ACCESS_KEY || 'minioadmin',
    secretKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
    region: process.env.MINIO_REGION || 'us-east-1',
    forcePathStyle: true,
  },
  queueDriver: inferredQueueDriver,
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  upload: {
    defaultChunkSizeBytes: Number(process.env.DEFAULT_CHUNK_SIZE_BYTES || 1024 * 1024), // 1 MB
    maxChunkSizeBytes: Number(process.env.MAX_CHUNK_SIZE_BYTES || 10 * 1024 * 1024), // 10 MB
    maxFileSizeBytes: Number(process.env.MAX_FILE_SIZE_BYTES || 5 * 1024 * 1024 * 1024), // 5 GB
    sessionTtlMs: Number(process.env.UPLOAD_SESSION_TTL_MS || 24 * 60 * 60 * 1000), // 24 hours
    defaultReplicationFactor: Number(process.env.DEFAULT_REPLICATION_FACTOR || 2),
    allowedMimePrefixes: [
      'text/',
      'image/',
      'application/pdf',
      'application/json',
      'application/zip',
      'application/x-zip-compressed',
      'application/octet-stream',
      'application/vnd.',
      'application/msword',
      'video/',
      'audio/',
    ],
    blockedExtensions: ['.exe', '.bat', '.cmd', '.msi', '.scr', '.pif', '.vbs', '.ps1'],
  },
  worker: {
    pollIntervalMs: Number(process.env.WORKER_POLL_INTERVAL_MS || 1500),
    healthCheckIntervalMs: Number(process.env.HEALTH_CHECK_INTERVAL_MS || 10000),
    scrubIntervalMs: Number(process.env.SCRUB_INTERVAL_MS || 30000),
  },
  corsOrigin: process.env.CORS_ORIGIN || '*',
};
