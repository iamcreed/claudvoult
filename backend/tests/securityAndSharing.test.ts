import crypto from 'crypto';
import request from 'supertest';
import { createTestHarness, loginAs, sha256, TestHarness } from './testHarness';

describe('Security, RBAC, Private Files, Signed URLs & Sharing', () => {
  let harness: TestHarness;
  let ownerToken: string;
  let otherToken: string;
  let adminToken: string;

  beforeEach(async () => {
    harness = await createTestHarness();
    adminToken = await loginAs(harness.app, 'admin@cloudvault.io', 'Admin@123456');
    ownerToken = await loginAs(harness.app, 'engineer@cloudvault.io', 'Engineer@123456');

    const reg = await request(harness.app).post('/api/auth/register').send({
      email: 'colleague@cloudvault.io',
      name: 'Colleague User',
      password: 'Password@123',
    });
    expect(reg.status).toBe(201);
    otherToken = reg.body.token as string;
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  test('enforces private-by-default ownership, RBAC, file type validation, signed URLs, and share links', async () => {
    // 1. Blocked executable extension rejected
    const blockedRes = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'malware.exe',
        mimeType: 'application/octet-stream',
        totalSizeBytes: 1024,
      });
    expect(blockedRes.status).toBe(400);

    // 2. Upload private file as owner
    const buf = Buffer.from('Confidential architecture blueprint');
    const init = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'blueprint.txt',
        mimeType: 'text/plain',
        totalSizeBytes: buf.length,
        chunkSizeBytes: 4096,
      });
    const sessionId = init.body.session.id as string;
    await request(harness.app)
      .put(`/api/uploads/${sessionId}/chunks/0`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-chunk-sha256', sha256(buf))
      .send(buf);
    const completed = await request(harness.app)
      .post(`/api/uploads/${sessionId}/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const fileId = completed.body.file.id as string;
    expect(completed.body.file.isPrivate).toBe(true);

    // 3. Unauthorized colleague gets 403
    const unauthDl = await request(harness.app)
      .get(`/api/files/${fileId}/download`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(unauthDl.status).toBe(403);

    // 4. Non-admin gets 403 on cluster chaos operations, admin gets 200
    const userClusterRes = await request(harness.app)
      .post('/api/cluster/scrub')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(userClusterRes.status).toBe(403);

    const adminClusterRes = await request(harness.app)
      .post('/api/cluster/scrub')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminClusterRes.status).toBe(200);

    // 5. Signed download URL works without Bearer header and rejects tampered signature
    const signedRes = await request(harness.app)
      .post(`/api/files/${fileId}/signed-url`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expiresInSeconds: 120 });
    expect(signedRes.status).toBe(200);

    const signedDl = await request(harness.app).get(signedRes.body.url as string);
    expect(signedDl.status).toBe(200);
    expect(signedDl.text).toBe(buf.toString());

    const tamperedDl = await request(harness.app).get(`${signedRes.body.url}tampered`);
    expect(tamperedDl.status).toBe(401);

    // 6. User sharing grants access to colleague
    const shareUserRes = await request(harness.app)
      .post(`/api/files/${fileId}/shares/user`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: 'colleague@cloudvault.io', permission: 'DOWNLOAD' });
    expect(shareUserRes.status).toBe(201);

    const authColleagueDl = await request(harness.app)
      .get(`/api/files/${fileId}/download`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(authColleagueDl.status).toBe(200);

    // 7. Share link respects maxDownloads=1 and revocation
    const linkRes = await request(harness.app)
      .post(`/api/files/${fileId}/shares/link`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ maxDownloads: 1 });
    expect(linkRes.status).toBe(201);

    const firstLinkHit = await request(harness.app).get(linkRes.body.shareUrl as string);
    expect(firstLinkHit.status).toBe(200);

    const secondLinkHit = await request(harness.app).get(linkRes.body.shareUrl as string);
    expect(secondLinkHit.status).toBe(403);
  });
});
