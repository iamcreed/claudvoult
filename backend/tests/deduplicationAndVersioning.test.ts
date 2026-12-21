import crypto from 'crypto';
import request from 'supertest';
import { createTestHarness, loginAs, sha256, TestHarness } from './testHarness';

describe('Deduplication, Trash Recovery & Version Restoration', () => {
  let harness: TestHarness;
  let token: string;

  beforeEach(async () => {
    harness = await createTestHarness();
    token = await loginAs(harness.app, 'engineer@cloudvault.io', 'Engineer@123456');
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  async function uploadWholeFile(filename: string, buf: Buffer, fileId?: string) {
    const chunkSize = 64 * 1024;
    const fileHash = sha256(buf);
    const init = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename,
        mimeType: 'application/octet-stream',
        totalSizeBytes: buf.length,
        chunkSizeBytes: chunkSize,
        fileId: fileId || null,
        expectedFileHash: fileHash,
        replicationFactor: 2,
      });
    expect(init.status).toBe(201);
    const sessionId = init.body.session.id as string;
    const totalChunks = init.body.session.totalChunks as number;

    for (let i = 0; i < totalChunks; i++) {
      const slice = buf.subarray(i * chunkSize, Math.min(buf.length, (i + 1) * chunkSize));
      const put = await request(harness.app)
        .put(`/api/uploads/${sessionId}/chunks/${i}`)
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-chunk-sha256', sha256(slice))
        .send(slice);
      expect(put.status).toBe(200);
    }

    const done = await request(harness.app)
      .post(`/api/uploads/${sessionId}/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(done.status).toBe(201);
    return done.body as { file: { id: string }; version: { id: string; versionNumber: number; sha256Hash: string }; deduplicatedChunks: number };
  }

  test('deduplicates identical chunks across files and garbage collects only when last reference is purged', async () => {
    const sharedContent = crypto.randomBytes(160 * 1024); // 3 chunks

    const first = await uploadWholeFile('copy-1.bin', sharedContent);
    expect(first.deduplicatedChunks).toBe(0);

    const dash1 = await request(harness.app).get('/api/dashboard').set('Authorization', `Bearer ${token}`);
    const physicalAfterOne = dash1.body.storage.totalPhysicalBytes as number;
    expect(physicalAfterOne).toBe(sharedContent.length);

    // Upload identical content as a second file
    const second = await uploadWholeFile('copy-2.bin', sharedContent);
    expect(second.deduplicatedChunks).toBe(3);

    const dash2 = await request(harness.app).get('/api/dashboard').set('Authorization', `Bearer ${token}`);
    expect(dash2.body.storage.totalLogicalBytes).toBe(sharedContent.length * 2);
    expect(dash2.body.storage.totalPhysicalBytes).toBe(physicalAfterOne); // zero extra physical storage!
    expect(dash2.body.storage.dedupRatioPercent).toBe(50);

    // Permanently delete copy-1 -> chunks remain alive for copy-2!
    const del1 = await request(harness.app)
      .delete(`/api/files/${first.file.id}?permanent=true`)
      .set('Authorization', `Bearer ${token}`);
    expect(del1.status).toBe(200);
    expect(del1.body.garbageCollectedChunks).toBe(0);

    // Download copy-2 still succeeds
    const dl2 = await request(harness.app)
      .get(`/api/files/${second.file.id}/download`)
      .set('Authorization', `Bearer ${token}`);
    expect(dl2.status).toBe(200);

    // Permanently delete copy-2 -> now chunks have refCount 0 and are garbage collected!
    const del2 = await request(harness.app)
      .delete(`/api/files/${second.file.id}?permanent=true`)
      .set('Authorization', `Bearer ${token}`);
    expect(del2.status).toBe(200);
    expect(del2.body.garbageCollectedChunks).toBe(3);
  });

  test('supports version history, restoring earlier version as latest, and soft-delete trash recovery', async () => {
    const v1Buf = Buffer.from('CloudVault Configuration v1 - stable baseline');
    const v2Buf = Buffer.from('CloudVault Configuration v2 - experimental update with extra bytes');

    const v1 = await uploadWholeFile('config.json', v1Buf);
    expect(v1.version.versionNumber).toBe(1);

    const v2 = await uploadWholeFile('config.json', v2Buf, v1.file.id);
    expect(v2.version.versionNumber).toBe(2);

    // Restore v1 -> creates v3 pointing to v1 content
    const restoreRes = await request(harness.app)
      .post(`/api/files/${v1.file.id}/versions/${v1.version.id}/restore`)
      .set('Authorization', `Bearer ${token}`);
    expect(restoreRes.status).toBe(201);
    expect(restoreRes.body.version.versionNumber).toBe(3);
    expect(restoreRes.body.version.sha256Hash).toBe(sha256(v1Buf));

    // Downloading latest now returns v1 bytes
    const dlLatest = await request(harness.app)
      .get(`/api/files/${v1.file.id}/download`)
      .set('Authorization', `Bearer ${token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dlLatest.status).toBe(200);
    expect((dlLatest.body as Buffer).toString()).toBe(v1Buf.toString());

    // Soft-delete -> hidden from active list, visible in trash -> restore back
    await request(harness.app).delete(`/api/files/${v1.file.id}`).set('Authorization', `Bearer ${token}`);
    const listActive = await request(harness.app).get('/api/files').set('Authorization', `Bearer ${token}`);
    expect(listActive.body.files.find((f: { id: string }) => f.id === v1.file.id)).toBeUndefined();

    const listTrash = await request(harness.app).get('/api/files?trash=true').set('Authorization', `Bearer ${token}`);
    expect(listTrash.body.files.find((f: { id: string }) => f.id === v1.file.id)).toBeDefined();

    await request(harness.app).post(`/api/files/${v1.file.id}/restore`).set('Authorization', `Bearer ${token}`);
    const listRestored = await request(harness.app).get('/api/files').set('Authorization', `Bearer ${token}`);
    expect(listRestored.body.files.find((f: { id: string }) => f.id === v1.file.id)).toBeDefined();
  });
});
