import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRuntime } from '../bootstrap';
import { ConsistentHashRing } from '../storage/ConsistentHashRing';

async function runBenchmark() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudvault-bench-'));
  const runtime = await createRuntime({
    dbMode: 'sqlite',
    sqlitePath: path.join(tempDir, 'bench.db'),
    storageDriver: 'local',
    localDataDir: tempDir,
    queueDriver: 'memory',
    seedDefaults: true,
  });

  try {
    const admin = (await runtime.metadata.findUserByEmail('admin@cloudvault.io'))!;
    const chunkSize = 256 * 1024; // 256 KB
    const fileSize = 10 * 1024 * 1024; // 10 MB (40 chunks)
    const payload = crypto.randomBytes(fileSize);
    const fullHash = crypto.createHash('sha256').update(payload).digest('hex');

    // 1. Sequential vs Parallel Chunked Upload (10 MB, RF=2)
    const { session: seqSession } = await runtime.uploadService.initiateSession(admin, {
      filename: 'bench-seq-10mb.bin',
      mimeType: 'application/octet-stream',
      totalSizeBytes: fileSize,
      chunkSizeBytes: chunkSize,
      expectedFileHash: fullHash,
      replicationFactor: 2,
    });

    const seqLatencies: number[] = [];
    const seqStart = performance.now();
    for (let i = 0; i < seqSession.totalChunks; i++) {
      const slice = payload.subarray(i * chunkSize, Math.min(fileSize, (i + 1) * chunkSize));
      const cHash = crypto.createHash('sha256').update(slice).digest('hex');
      const t0 = performance.now();
      await runtime.uploadService.uploadChunk(admin, seqSession.id, i, slice, cHash);
      seqLatencies.push(performance.now() - t0);
    }
    const seqDone = await runtime.uploadService.completeSession(admin, seqSession.id, fullHash);
    const seqMs = performance.now() - seqStart;

    // 2. Parallel Chunked Upload (fresh 10 MB random payload, concurrency=4, RF=2)
    const payload2 = crypto.randomBytes(fileSize);
    const fullHash2 = crypto.createHash('sha256').update(payload2).digest('hex');
    const { session: parSession } = await runtime.uploadService.initiateSession(admin, {
      filename: 'bench-par-10mb.bin',
      mimeType: 'application/octet-stream',
      totalSizeBytes: fileSize,
      chunkSizeBytes: chunkSize,
      expectedFileHash: fullHash2,
      replicationFactor: 2,
    });

    const parStart = performance.now();
    const queue = Array.from({ length: parSession.totalChunks }, (_, i) => i);
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (queue.length > 0) {
          const i = queue.shift()!;
          const slice = payload2.subarray(i * chunkSize, Math.min(fileSize, (i + 1) * chunkSize));
          const cHash = crypto.createHash('sha256').update(slice).digest('hex');
          await runtime.uploadService.uploadChunk(admin, parSession.id, i, slice, cHash);
        }
      })
    );
    await runtime.uploadService.completeSession(admin, parSession.id, fullHash2);
    const parMs = performance.now() - parStart;

    // 3. Deduplicated Re-Upload of identical 10 MB payload
    const { session: dedupSession } = await runtime.uploadService.initiateSession(admin, {
      filename: 'bench-dedup-10mb.bin',
      mimeType: 'application/octet-stream',
      totalSizeBytes: fileSize,
      chunkSizeBytes: chunkSize,
      expectedFileHash: fullHash,
      replicationFactor: 2,
    });
    const dedupStart = performance.now();
    for (let i = 0; i < dedupSession.totalChunks; i++) {
      const slice = payload.subarray(i * chunkSize, Math.min(fileSize, (i + 1) * chunkSize));
      const cHash = crypto.createHash('sha256').update(slice).digest('hex');
      await runtime.uploadService.uploadChunk(admin, dedupSession.id, i, slice, cHash);
    }
    await runtime.uploadService.completeSession(admin, dedupSession.id, fullHash);
    const dedupMs = performance.now() - dedupStart;

    // 4. Verified Download (10 MB)
    const dlStart = performance.now();
    const dl = await runtime.fileService.downloadVersion(seqDone.file.id, null, admin.id);
    const dlMs = performance.now() - dlStart;

    // 5. Consistent Hash Ring Benchmark (10,000 lookups + rebalance measurement)
    const ring = new ConsistentHashRing([
      { id: 'node-alpha', virtualNodes: 150, healthy: true },
      { id: 'node-beta', virtualNodes: 150, healthy: true },
      { id: 'node-gamma', virtualNodes: 150, healthy: true },
    ]);
    const ringStart = performance.now();
    for (let i = 0; i < 10000; i++) {
      ring.getPreferenceList(`chunk-key-${i}`, 2, { healthyOnly: true });
    }
    const ringMs = performance.now() - ringStart;
    const movement = ConsistentHashRing.measureRebalanceMovement(
      [
        { id: 'node-alpha', virtualNodes: 150 },
        { id: 'node-beta', virtualNodes: 150 },
        { id: 'node-gamma', virtualNodes: 150 },
      ],
      [
        { id: 'node-alpha', virtualNodes: 150 },
        { id: 'node-beta', virtualNodes: 150 },
        { id: 'node-gamma', virtualNodes: 150 },
        { id: 'node-delta', virtualNodes: 150 },
      ],
      5000
    );

    // 6. Node Failure & Auto-Recovery Benchmark
    const failStart = performance.now();
    await runtime.cluster.simulateNodeFailure('node-alpha', admin.id);
    const jobsDone = await runtime.worker.drainPendingJobs(50);
    const failMs = performance.now() - failStart;

    seqLatencies.sort((a, b) => a - b);
    const p50 = seqLatencies[Math.floor(seqLatencies.length * 0.5)];
    const p95 = seqLatencies[Math.floor(seqLatencies.length * 0.95)];

    const mb = fileSize / (1024 * 1024);
    const summary = {
      datasetSizeMB: mb,
      chunkSizeKB: chunkSize / 1024,
      totalChunks: seqSession.totalChunks,
      sequentialUploadMs: Number(seqMs.toFixed(2)),
      sequentialThroughputMBps: Number((mb / (seqMs / 1000)).toFixed(2)),
      chunkLatencyP50Ms: Number(p50.toFixed(2)),
      chunkLatencyP95Ms: Number(p95.toFixed(2)),
      parallelUploadConcurrency4Ms: Number(parMs.toFixed(2)),
      parallelThroughputMBps: Number((mb / (parMs / 1000)).toFixed(2)),
      dedupUploadMs: Number(dedupMs.toFixed(2)),
      dedupThroughputMBps: Number((mb / (dedupMs / 1000)).toFixed(2)),
      verifiedDownloadMs: Number(dlMs.toFixed(2)),
      verifiedDownloadThroughputMBps: Number((mb / (dlMs / 1000)).toFixed(2)),
      downloadedBytes: dl.buffer.length,
      consistentHash10kLookupsMs: Number(ringMs.toFixed(2)),
      rebalance3To4MovedPercent: movement.movedPercent,
      nodeCrashAndAutoRecoveryMs: Number(failMs.toFixed(2)),
      recoveryJobsProcessed: jobsDone,
    };

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await runtime.shutdown();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
