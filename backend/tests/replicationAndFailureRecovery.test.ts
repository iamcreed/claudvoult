import crypto from 'crypto';
import request from 'supertest';
import { createTestHarness, loginAs, sha256, TestHarness } from './testHarness';

describe('Storage Node Failure Simulation & Replica Recovery Workflows', () => {
  let harness: TestHarness;
  let adminToken: string;

  beforeEach(async () => {
    harness = await createTestHarness();
    adminToken = await loginAs(harness.app, 'admin@cloudvault.io', 'Admin@123456');
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  test('survives primary node crash via replica failover and restores RF=2 on healthy nodes', async () => {
    const payload = crypto.randomBytes(200 * 1024);
    const fileHash = sha256(payload);

    // Upload with RF=2 across 3 nodes (node-alpha, node-beta, node-gamma)
    const init = await request(harness.app)
      .post('/api/uploads/initiate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        filename: 'ha-critical.bin',
        mimeType: 'application/octet-stream',
        totalSizeBytes: payload.length,
        chunkSizeBytes: 128 * 1024,
        expectedFileHash: fileHash,
        replicationFactor: 2,
      });
    const sessionId = init.body.session.id as string;

    const replicaNodes = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const slice = payload.subarray(i * 128 * 1024, Math.min(payload.length, (i + 1) * 128 * 1024));
      const put = await request(harness.app)
        .put(`/api/uploads/${sessionId}/chunks/${i}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-chunk-sha256', sha256(slice))
        .send(slice);
      expect(put.status).toBe(200);
      for (const n of put.body.replicatedToNodes as string[]) replicaNodes.add(n);
    }

    const complete = await request(harness.app)
      .post(`/api/uploads/${sessionId}/complete`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(complete.status).toBe(201);
    const fileId = complete.body.file.id as string;

    // Pick a node that actually holds chunks and crash it!
    const victimNode = Array.from(replicaNodes)[0];
    const crashRes = await request(harness.app)
      .post(`/api/cluster/nodes/${victimNode}/simulate-failure`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crashRes.status).toBe(200);
    expect(crashRes.body.node.status).toBe('OFFLINE');
    expect(crashRes.body.recoveryJobsProcessed).toBeGreaterThanOrEqual(1);

    // Verify download still succeeds intact!
    const dlRes = await request(harness.app)
      .get(`/api/files/${fileId}/download`)
      .set('Authorization', `Bearer ${adminToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dlRes.status).toBe(200);
    expect(sha256(dlRes.body as Buffer)).toBe(fileHash);

    // Verify recovery worker restored RF=2 healthy replicas onto the remaining 2 online nodes!
    const details = await request(harness.app)
      .get(`/api/files/${fileId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    for (const placement of details.body.chunkPlacements as Array<{
      replicas: Array<{ nodeId: string; status: string }>;
    }>) {
      const healthy = placement.replicas.filter((r) => r.status === 'HEALTHY');
      expect(healthy.length).toBeGreaterThanOrEqual(2);
      expect(healthy.map((r) => r.nodeId)).not.toContain(victimNode);
    }

    // Recover crashed node back into the ring
    const recoverRes = await request(harness.app)
      .post(`/api/cluster/nodes/${victimNode}/recover`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recoverRes.status).toBe(200);
    expect(recoverRes.body.node.status).toBe('HEALTHY');
  });
});
