# CloudVault Performance Report

## Test Environment & Methodology
- **Benchmark Script**: `backend/src/scripts/benchmark.ts` (`npm run benchmark`)
- **Runtime**: Node.js `v24.22.1` on Windows
- **Storage & Metadata Drivers**: `SqliteMetadataStore` (`node:sqlite` WAL mode) + `LocalDiskNodeDriver` (3 independent node directories with atomic temp-write + rename) + `MemoryQueueBackend`
- **Workload**: 10 MB cryptographically random payload (`10,485,760` bytes), `256 KB` chunk size (`40` chunks), Replication Factor `RF = 2`, per-chunk SHA-256 verification + full-file SHA-256 verification.

> [!NOTE]
> These measurements were captured directly on the local standalone drivers (`LocalDiskNodeDriver` + `node:sqlite`). In Docker Compose with networked MinIO + PostgreSQL + Redis, absolute network I/O latencies will reflect container/network round-trips while preserving the same algorithmic scaling characteristics.

## Measured Results

| Benchmark Operation | Measured Time | Throughput / Metric | Notes |
| :--- | :---: | :---: | :--- |
| **Sequential Chunked Upload (10 MB, RF=2)** | `643.55 ms` | **`15.54 MB/s`** | 40 chunks × 2 replicas = 80 atomic disk writes + SHA-256 |
| **Per-Chunk Upload Latency (p50 / p95)** | `12.95 ms` / `16.88 ms` | — | Includes SHA-256 + metadata + 2× node write |
| **Parallel Chunked Upload (Concurrency=4, RF=2)** | `444.85 ms` | **`22.48 MB/s`** | **1.45× speedup** over sequential upload |
| **Deduplicated Re-Upload (10 MB, RF=2)** | `205.39 ms` | **`48.69 MB/s`** | **3.13× speedup**; 0 new physical chunk writes |
| **Verified Download (10 MB)** | `81.08 ms` | **`123.34 MB/s`** | Reads 40 chunks + per-chunk & full-file SHA-256 |
| **Consistent Hash Ring (10,000 lookups)** | `28.36 ms` | **~352k ops/sec** | `RF=2` clockwise preference list across 450 vnodes |
| **3 → 4 Node Ring Rebalance (5,000 keys)** | — | **`27.08%` moved** | Near theoretical optimal `25.0%` |
| **Node Crash + Auto-Recovery (`RF=2`)** | `407.30 ms` | `1` recovery job | Re-replicated all affected chunks onto healthy nodes |

## Key Engineering Observations
1. **Parallel Chunk Pipeline**: Increasing client concurrency to 4 workers improved upload throughput by **44.6%** (`15.54 MB/s` → `22.48 MB/s`), even on single-host disk I/O.
2. **Content-Addressable Deduplication**: Re-uploading identical blocks bypassed all storage node writes, cutting upload time by **68%** (`643.55 ms` → `205.39 ms`) and achieving **50% physical storage savings** across duplicate files.
3. **Zero-Trust Read Path**: Even with full SHA-256 verification on every chunk and on the assembled stream, download throughput reached **`123.34 MB/s`**.
4. **Rapid Failure Recovery**: Simulating a full node crash (`node-alpha` offline) and running the `RECOVER_NODE` background job restored full `RF=2` durability across healthy nodes in **`407.30 ms`**.
