# Low-Level Design (LLD) — CloudVault

## 1. Module Breakdown (`backend/src/`)

| Module | Key Classes / Files | Responsibilities |
| :--- | :--- | :--- |
| Config | `config/env.ts` | Parses env vars for DB (`postgres`/`sqlite`), Storage (`minio`/`local`), Queue (`redis`/`memory`), upload limits, and secrets. |
| Consistent Hashing | `storage/ConsistentHashRing.ts` | Builds sorted uint32 ring from `SHA-256(nodeId#vnode-i)`, binary search lookup (`O(log(N*V))`), clockwise distinct-node preference list, ring distribution & movement metrics. |
| Storage Drivers | `storage/StorageNodeDriver.ts` | `StorageNodeDriver` interface; `MinioNodeDriver` (`@aws-sdk/client-s3` + presigned URLs); `LocalDiskNodeDriver` (atomic temp-file + rename writes, bit-rot simulation). |
| Cluster Manager | `storage/StorageClusterManager.ts` | Node registration/deregistration, default 3-node bootstrap (`node-alpha`, `node-beta`, `node-gamma`), heartbeat pings, simulated failure & recovery. |
| Chunk Engine | `storage/ChunkEngine.ts` | SHA-256 hashing, deduplication (`upsertChunkIncrementRef`), multi-node replication, read failover, `repairChunk`, `scrubClusterIntegrity`, chunk garbage collection. |
| Metadata Store | `metadata/MetadataStore.ts`, `PrismaMetadataStore.ts`, `SqliteMetadataStore.ts` | Relational persistence for Users, Folders, Files, FileVersions, Chunks, Replicas, UploadSessions, Shares, AuditLogs, and BackgroundJobs. |
| Services | `services/AuthService.ts`, `UploadService.ts`, `FileService.ts`, `ShareService.ts`, `DashboardService.ts` | Business rules, validation, RBAC, HMAC signed URLs, versioning, sharing, and telemetry aggregation. |
| Worker | `queue/BackgroundWorker.ts`, `queue/QueueBackend.ts` | Job claiming & execution (`REPLICATE_CHUNK`, `RECOVER_NODE`, `SCRUB_INTEGRITY`, `EXPIRE_SESSIONS`, `HEALTH_CHECK`). |

## 2. Key Algorithms & Data Structures

### Content-Addressable Storage Key Layout
Chunks are addressed strictly by their SHA-256 hex digest using two-level prefix sharding:
`chunks/<hash[0..1]>/<hash[2..3]>/<hash>`
This prevents directory inode saturation on local filesystems and improves S3/MinIO key partitioning.

### Signed Download Token Format
Tokens issued by `FileService.createSignedDownloadToken` use URL-safe Base64 + HMAC-SHA256:
`<base64url(JSON({ fileId, versionId, userId, exp }))>.<base64url(HMAC_SHA256(secret, payload))>`
Verification uses `crypto.timingSafeEqual` to prevent timing side-channels and rejects expired timestamps.

### Reference-Counted Garbage Collection
- Uploading or restoring a version increments `Chunk.refCount` for every referenced chunk hash.
- Soft-deleting a file (`isDeleted = true`) preserves versions and chunks for Trash recovery.
- Permanently deleting a file decrements `Chunk.refCount` transactionally; `ChunkEngine.garbageCollectUnreferencedChunks` deletes physical objects from all `StorageNode`s and removes the `Chunk` row only when `refCount <= 0`.
