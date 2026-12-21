# High-Level Design (HLD) — CloudVault

## 1. Design Goals & Non-Functional Requirements
- **Durability & Availability**: Survive single-node crashes and silent disk bit-rot via configurable replication (`RF >= 2`) and read-time checksum verification with automatic failover.
- **Data Integrity**: End-to-end SHA-256 verification at three boundaries:
  1. Per-chunk ingress (`x-chunk-sha256`).
  2. Full-file assembly across ordered chunks on `POST /api/uploads/:id/complete`.
  3. Egress read/download and periodic background integrity scrubbing.
- **Storage Efficiency**: Block-level content-addressable deduplication across files and immutable versions via reference-counted `Chunk` records.
- **Resumability**: Idempotent chunk uploads keyed by `(sessionId, chunkIndex)` with TTL-managed `UploadSession` state.
- **Security**: Private-by-default objects, owner/ACL verification, RBAC (`ADMIN` vs `USER` vs `VIEWER`), and HMAC-signed short-lived download URLs.

## 2. Core Workflows

### A. Chunked Resumable Upload & Replication Flow
1. Client sends `POST /api/uploads/initiate` with filename, MIME, total size, chunk size, replication factor, and optional `expectedFileHash`.
2. Server validates quota, extension/MIME policy, and returns `session.id` + `missingChunkIndices`.
3. Client uploads chunks in parallel via `PUT /api/uploads/:id/chunks/:idx` with `x-chunk-sha256`.
4. `ChunkEngine.storeChunk` verifies SHA-256, checks `Chunk` table for deduplication:
   - If chunk already exists with `>= RF` healthy replicas, increments `refCount` and skips physical I/O.
   - Otherwise, queries `ConsistentHashRing.getPreferenceList(hash, RF)` and writes chunk bytes to `RF` distinct healthy nodes.
5. Client calls `POST /api/uploads/:id/complete`. Server reads/streams ordered chunks, verifies full-file SHA-256, and commits an immutable `FileVersion`.

### B. Read Failover & Bit-Rot Self-Healing
1. Download requests load `FileVersionChunk` manifest ordered by `chunkIndex`.
2. For each chunk, `ChunkEngine.readChunkWithFallback` queries `ChunkReplica`s ordered by healthy nodes first.
3. Bytes fetched from a node are hashed (`SHA-256`) and compared against `chunkHash`.
4. If the node is offline (`NodeOfflineError`) or the hash mismatches (bit-rot), the replica is marked `MISSING` or `CORRUPT`, an `AuditLog` alert is emitted, a `REPLICATE_CHUNK` repair job is enqueued, and the read fails over to the next healthy replica.

### C. Node Crash & Recovery Workflow
1. `POST /api/cluster/nodes/:id/simulate-failure` marks the node `OFFLINE`, updates the `ConsistentHashRing`, flags affected `ChunkReplica`s `MISSING`, and enqueues `RECOVER_NODE`.
2. `BackgroundWorker` drains `RECOVER_NODE`, reads each affected chunk from remaining healthy replicas, selects replacement healthy nodes on the ring, and writes verified replicas until target `RF` is restored.
