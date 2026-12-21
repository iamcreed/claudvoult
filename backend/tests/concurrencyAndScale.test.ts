import crypto from 'crypto';
import request from 'supertest';
import { createTestHarness, loginAs, sha256, TestHarness } from './testHarness';

describe('Concurrent Uploads & Parallel Chunk Processing', () => {
  let harness: TestHarness;
  let token: string;

  beforeEach(async () => {
    harness = await createTestHarness();
    token = await loginAs(harness.app, 'engineer@cloudvault.io', 'Engineer@123456');
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  test('handles parallel out-of-order chunks and multiple concurrent file uploads cleanly', async () => {
    const filesToUpload = [0, 1, 2].map((idx) => ({
      name: `concurrent-${idx}.bin`,
      buf: crypto.randomBytes(300 * 1024),
    }));

    const chunkSize = 64 * 1024; // 5 chunks per file

    const results = await Promise.all(
      filesToUpload.map(async ({ name, buf }) => {
        const fileHash = sha256(buf);
        const init = await request(harness.app)
          .post('/api/uploads/initiate')
          .set('Authorization', `Bearer ${token}`)
          .send({
            filename: name,
            mimeType: 'application/octet-stream',
            totalSizeBytes: buf.length,
            chunkSizeBytes: chunkSize,
            expectedFileHash: fileHash,
          });
        expect(init.status).toBe(201);
        const sessionId = init.body.session.id as string;
        const totalChunks = init.body.session.totalChunks as number;

        // Upload chunks in reverse / parallel order
        const indices = Array.from({ length: totalChunks }, (_, i) => i).reverse();
        await Promise.all(
          indices.map(async (i) => {
            const slice = buf.subarray(i * chunkSize, Math.min(buf.length, (i + 1) * chunkSize));
            const put = await request(harness.app)
              .put(`/api/uploads/${sessionId}/chunks/${i}`)
              .set('Authorization', `Bearer ${token}`)
              .set('Content-Type', 'application/octet-stream')
              .set('x-chunk-sha256', sha256(slice))
              .send(slice);
            expect(put.status).toBe(200);
          })
        );

        const done = await request(harness.app)
          .post(`/api/uploads/${sessionId}/complete`)
          .set('Authorization', `Bearer ${token}`)
          .send({});
        expect(done.status).toBe(201);
        return { fileId: done.body.file.id as string, expectedHash: fileHash };
      })
    );

    // Verify all 3 concurrently uploaded files download with exact SHA-256
    for (const r of results) {
      const dl = await request(harness.app)
        .get(`/api/files/${r.fileId}/download`)
        .set('Authorization', `Bearer ${token}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(dl.status).toBe(200);
      expect(sha256(dl.body as Buffer)).toBe(r.expectedHash);
    }
  });
});
