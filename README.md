# CloudVault — Distributed File Storage System

CloudVault is a distributed cloud file storage platform built with **Node.js + TypeScript**, **React + TypeScript**, **PostgreSQL + Prisma**, **Redis**, **MinIO (S3)**, **Docker Compose**, **OpenAPI**, and **Jest**.

It focuses on core storage engineering and data integrity: chunked resumable uploads, SHA-256 content-addressable deduplication, consistent-hash replica placement, automated node failure recovery, bit-rot integrity scrubbing, immutable file versioning, RBAC, and HMAC-signed download URLs.

---

## Key Capabilities

- **Advanced Chunked Upload Engine**:
  - Client-side WebCrypto SHA-256 hashing per chunk and full file.
  - Parallel chunk upload worker pool (`concurrency = 3`) with exponential-backoff retries.
  - Pause & Resume (`GET /api/uploads/:sessionId` returns `missingChunkIndices`).
  - Upload session TTL expiration & background cleanup.
- **Storage Engine & Data Integrity**:
  - Object storage abstraction (`MinioNodeDriver` using `@aws-sdk/client-s3` + `LocalDiskNodeDriver`).
  - Block-level content-addressable deduplication (`Chunk.refCount` + GC on permanent deletion).
  - Configurable Replication Factor (`RF = 1..5`) across distinct storage nodes.
  - Read-time SHA-256 verification with transparent failover and background bit-rot scrubbing.
- **Distributed Storage Concepts**:
  - Deterministic `ConsistentHashRing` (SHA-256 uint32 ring, 150 vnodes/node, clockwise preference list).
  - Dynamic node registration, heartbeat monitoring, crash simulation, and automatic replica healing.
- **Security & Access Control**:
  - `scrypt` password hashing, JWT auth, RBAC (`ADMIN`, `USER`, `VIEWER`).
  - Private files by default, user-to-user ACL shares (`VIEW`, `DOWNLOAD`, `EDIT`), expiring/download-capped share links, HMAC-SHA256 signed download URLs, extension blocklist, MIME allowlist, and storage quotas.

---

## Quick Start

### Option 1: Full Distributed Stack with Docker Compose (PostgreSQL + Redis + MinIO)
```bash
cp .env.example .env
docker compose up --build
```
- **Web Console**: `http://localhost:8080`
- **API Server**: `http://localhost:4000/api`
- **Swagger / OpenAPI Docs**: `http://localhost:4000/api/docs`
- **MinIO Console**: `http://localhost:9001` (`minioadmin` / `minioadmin`)

### Option 2: Local Standalone Mode (Zero External Daemons Required)
CloudVault automatically runs with `node:sqlite` + local per-node disk storage + in-memory queue when PostgreSQL/Redis/MinIO env vars are not set.

```bash
# Terminal 1 — API Server + Inline Background Worker
cd backend
npm install
npm run dev

# Terminal 2 — React Frontend
cd frontend
npm install
npm run dev
```
Open `http://localhost:5173`.

### Demo Accounts (Seeded Automatically)
| Role | Email | Password |
| :--- | :--- | :--- |
| **Cluster Admin** | `admin@cloudvault.io` | `Admin@123456` |
| **Storage Engineer** | `engineer@cloudvault.io` | `Engineer@123456` |

---

## Automated Tests & Benchmarks

```bash
cd backend
npm test          # Runs all 6 Jest suites (11 tests)
npm run benchmark # Runs 10 MB upload/dedup/download/ring/recovery benchmark
```

### Verified Test Coverage
- `consistentHashing.test.ts`: Virtual node distribution, preference list skipping offline nodes, 3→4 node minimal key movement.
- `uploadAndIntegrity.test.ts`: 4 MB multi-chunk upload/download, interrupted upload resume, session TTL expiry, bad chunk checksum rejection, bit-rot simulation & scrubber repair.
- `deduplicationAndVersioning.test.ts`: Cross-file chunk deduplication, reference-counted GC, immutable version restoration, soft-delete trash & restore.
- `replicationAndFailureRecovery.test.ts`: Node crash simulation, transparent download failover, automatic `RF=2` recovery onto healthy nodes, node rejoin.
- `securityAndSharing.test.ts`: Extension blocklist, private-by-default 403 enforcement, RBAC (`USER` blocked from admin cluster ops), HMAC signed URLs & tamper rejection, user shares, download-capped share links.
- `concurrencyAndScale.test.ts`: Out-of-order parallel chunks and concurrent multi-file uploads.

---

## Documentation Deliverables
- [Storage Architecture](docs/ARCHITECTURE.md)
- [High-Level Design (HLD)](docs/HLD.md)
- [Low-Level Design (LLD)](docs/LLD.md)
- [ER Diagram](docs/ER_DIAGRAM.md)
- [Consistent Hashing Guide](docs/CONSISTENT_HASHING.md)
- [Performance Report](docs/PERFORMANCE_REPORT.md)
- [OpenAPI 3.0 Spec](docs/openapi.yaml)
