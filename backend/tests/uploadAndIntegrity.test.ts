import crypto from 'crypto';
import request from 'supertest';
import { createTestHarness, loginAs, sha256, TestHarness } from './testHarness';

describe('Large File Uploads, Resumable Recovery & Chunk Integrity', () => {
  let harness: TestHarness;
  let token: string;

  beforeEach(async () => {
    harness = await createTestHarness();
    token = await loginAs(harness.app, 'engineer@cloudvault.io', 'Engineer@123456');
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  test('uploads and downloads a 4 MB multi-chunk file with end-to-end SHA-256 verification', async () => {
    const payload = crypto.randomBytes(4 * 1024 * 1024 + 137); // ~4 MB + uneven tail
    const chunkSize = 512 * 1024; // 512 KB -> 9 chunks
    const fileHash = sha256(payload);

    const initRes = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'large-dataset.bin',
        mimeType: 'application/octet-stream',
        totalSizeBytes: payload.length,
        chunkSizeBytes: chunkSize,
        expectedFileHash: fileHash,
        replicationFactor: 2,
      });

    expect(initRes.status).toBe(201);
    const sessionId = initRes.body.session.id as string;
    expect(initRes.body.missingChunkIndices).toHaveLength(9);

    for (let i = 0; i < 9; i++) {
      const slice = payload.subarray(i * chunkSize, Math.min(payload.length, (i + 1) * chunkSize));
      const putRes = await request(harness.app)
        .put(`/api/uploads/${sessionId}/chunks/${i}`)
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-chunk-sha256', sha256(slice))
        .send(slice);
      expect(putRes.status).toBe(200);
    }

    const completeRes = await request(harness.app)
      .post(`/api/uploads/${sessionId}/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ expectedFileHash: fileHash });

    expect(completeRes.status).toBe(201);
    const fileId = completeRes.body.file.id as string;
    expect(completeRes.body.version.sha256Hash).toBe(fileHash);
    expect(completeRes.body.version.sizeBytes).toBe(payload.length);

    const dlRes = await request(harness.app)
      .get(`/api/files/${fileId}/download`)
      .set('Authorization', `Bearer ${token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(dlRes.status).toBe(200);
    expect(sha256(dlRes.body as Buffer)).toBe(fileHash);
  });

  test('recovers interrupted upload by resuming only missing chunks and handles TTL expiration', async () => {
    const payload = crypto.randomBytes(600 * 1024);
    const chunkSize = 128 * 1024; // 5 chunks
    const fileHash = sha256(payload);

    const initRes = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'resumable.dat',
        mimeType: 'application/octet-stream',
        totalSizeBytes: payload.length,
        chunkSizeBytes: chunkSize,
        expectedFileHash: fileHash,
      });

    const sessionId = initRes.body.session.id as string;

    // Upload chunks 0, 2, 4 (simulate network drop on 1 and 3)
    for (const idx of [0, 2, 4]) {
      const slice = payload.subarray(idx * chunkSize, Math.min(payload.length, (idx + 1) * chunkSize));
      const res = await request(harness.app)
        .put(`/api/uploads/${sessionId}/chunks/${idx}`)
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-chunk-sha256', sha256(slice))
        .send(slice);
      expect(res.status).toBe(200);
    }

    // Query session status for resume
    const statusRes = await request(harness.app)
      .get(`/api/uploads/${sessionId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.uploadedChunkIndices).toEqual([0, 2, 4]);
    expect(statusRes.body.missingChunkIndices).toEqual([1, 3]);

    // Resume only missing chunks
    for (const idx of statusRes.body.missingChunkIndices as number[]) {
      const slice = payload.subarray(idx * chunkSize, Math.min(payload.length, (idx + 1) * chunkSize));
      const res = await request(harness.app)
        .put(`/api/uploads/${sessionId}/chunks/${idx}`)
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-chunk-sha256', sha256(slice))
        .send(slice);
      expect(res.status).toBe(200);
    }

    const completeRes = await request(harness.app)
      .post(`/api/uploads/${sessionId}/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(completeRes.status).toBe(201);
    expect(completeRes.body.version.sha256Hash).toBe(fileHash);

    // Verify expired upload session is rejected
    const expiredInit = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'expired.bin',
        mimeType: 'application/octet-stream',
        totalSizeBytes: 2048,
        chunkSizeBytes: 1024,
        ttlMs: 1, // 1ms TTL
      });
    await new Promise((r) => setTimeout(r, 25));
    const expiredChunkRes = await request(harness.app)
      .put(`/api/uploads/${expiredInit.body.session.id}/chunks/0`)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(1024, 1));
    expect(expiredChunkRes.status).toBe(400);
    expect(expiredChunkRes.body.error).toMatch(/expired/i);
  });

  test('rejects corrupted chunk checksum on upload and heals bit-rot via scrubber', async () => {
    const adminToken = await loginAs(harness.app, 'admin@cloudvault.io', 'Admin@123456');
    const chunkBuf = Buffer.from('Critical distributed storage payload block 12345');

    const initRes = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        filename: 'integrity.txt',
        mimeType: 'text/plain',
        totalSizeBytes: chunkBuf.length,
        chunkSizeBytes: 4096,
        replicationFactor: 2,
      });
    const sessionId = initRes.body.session.id as string;

    // Wrong checksum must be rejected
    const badChunkRes = await request(harness.app)
      .put(`/api/uploads/${sessionId}/chunks/0`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-chunk-sha256', '0'.repeat(64))
      .send(chunkBuf);
    expect(badChunkRes.status).toBe(400);
    expect(badChunkRes.body.code).toBe('CHECKSUM_MISMATCH');

    // Valid upload succeeds
    const goodChunkRes = await request(harness.app)
      .put(`/api/uploads/${sessionId}/chunks/0`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-chunk-sha256', sha256(chunkBuf))
      .send(chunkBuf);
    expect(goodChunkRes.status).toBe(200);
    const chunkHash = goodChunkRes.body.chunkHash as string;
    const nodes = goodChunkRes.body.replicatedToNodes as string[];
    expect(nodes.length).toBe(2);

    const completeRes = await request(harness.app)
      .post(`/api/uploads/${sessionId}/complete`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(completeRes.status).toBe(201);

    // Simulate silent disk bit-rot on first replica node
    const rotRes = await request(harness.app)
      .post('/api/cluster/simulate-bit-rot')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ chunkHash, nodeId: nodes[0] });
    expect(rotRes.status).toBe(200);

    // Run integrity scrubber -> detects 1 corrupt replica and repairs onto healthy node
    const scrubRes = await request(harness.app)
      .post('/api/cluster/scrub')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(scrubRes.status).toBe(200);
    expect(scrubRes.body.report.corruptDetected).toBe(1);
    expect(scrubRes.body.report.repairedReplicas).toBeGreaterThanOrEqual(1);

    // Download still returns exact uncorrupted payload
    const dlRes = await request(harness.app)
      .get(`/api/files/${completeRes.body.file.id}/download`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.text).toBe(chunkBuf.toString());
  });
});
