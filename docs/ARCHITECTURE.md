# CloudVault Storage Architecture

CloudVault is a distributed object and chunked file storage platform engineered for integrity, resumability, content-addressable deduplication, and multi-node replica durability.

## High-Level Data Flow

```mermaid
flowchart LR
  Client[React + WebCrypto Client] -->|1. Initiate / Chunk PUT / Complete| API[Node.js + Express API Server]
  API -->|2. Upload Session & ACL| UploadMgr[UploadService]
  UploadMgr -->|3. SHA-256 Verify & Dedup| ChunkEng[ChunkEngine]
  ChunkEng -->|4. Consistent Hash Placement| Cluster[StorageClusterManager]
  Cluster -->|5. Multi-Node Write RF=N| Storage[(MinIO S3 / Local Node Drivers)]
  API --> Meta[MetadataStore]
  Meta -->|Production| PG[(PostgreSQL + Prisma)]
  Meta -->|Standalone/Test| SQLite[(node:sqlite)]
  API -->|Async Repair / Scrub Jobs| Queue[(Redis / BackgroundJob Table)]
  Worker[BackgroundWorker Process] -->|Poll & Execute| Queue
  Worker -->|Read Healthy -> Heal Replica| ChunkEng
```

## Architectural Layers

1. **Client Tier (`frontend/`)**:
   - Computes per-chunk and full-file SHA-256 digests in-browser via WebCrypto (`crypto.subtle.digest`).
   - Splits files into configurable chunks (64 KB – 1 MB+ in UI, up to 10 MB supported) and uploads with a parallel worker pool (`concurrency = 3`) and exponential-backoff retries.
   - Supports Pause/Resume via `GET /api/uploads/:sessionId` returning `missingChunkIndices`.

2. **API & Upload Orchestration (`backend/src/routes`, `backend/src/services`)**:
   - **AuthService**: `scrypt` salted password hashing, JWT Bearer authentication, RBAC (`ADMIN`, `USER`, `VIEWER`).
   - **UploadService**: Enforces file extension blocklist, MIME allowlist, file/chunk size limits, per-user logical storage quotas, session TTL expiration, per-chunk checksum verification, and atomic version commit.
   - **FileService & ShareService**: Hierarchical folders, private-by-default ACLs, HMAC-SHA256 signed download URLs, share links with expiration/download limits, soft-delete trash/restore, permanent delete with chunk garbage collection, and immutable version restoration.

3. **Storage & Distributed Systems Engine (`backend/src/storage`)**:
   - **ConsistentHashRing**: SHA-256 32-bit ring (`0 .. 2^32 - 1`) with 150 virtual nodes per physical node and clockwise preference list selection that skips `OFFLINE` nodes.
   - **StorageNodeDriver**: Abstract driver with `MinioNodeDriver` (`@aws-sdk/client-s3` + presigned URLs) and `LocalDiskNodeDriver` (atomic temp-file + rename writes per node directory).
   - **ChunkEngine**: Content-addressable deduplication (`chunks/<aa>/<bb>/<sha256>`), synchronous multi-node replication up to `RF`, transparent failover on read when a node is offline or corrupted, and cluster-wide integrity scrubbing.

4. **Metadata & Background Processing (`backend/src/metadata`, `backend/src/queue`)**:
   - **MetadataStore**: Dual-adapter repository (`PrismaMetadataStore` for PostgreSQL in Docker/production, `SqliteMetadataStore` via `node:sqlite` for standalone/test runs).
   - **BackgroundWorker**: Polls and executes `REPLICATE_CHUNK`, `RECOVER_NODE`, `SCRUB_INTEGRITY`, `EXPIRE_SESSIONS`, and `HEALTH_CHECK` jobs, backed by Redis (`ioredis`) in distributed mode.
