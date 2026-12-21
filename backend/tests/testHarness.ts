import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import request from 'supertest';
import { createApp } from '../src/app';
import { CloudVaultRuntime, createRuntime } from '../src/bootstrap';

export interface TestHarness {
  runtime: CloudVaultRuntime;
  app: ReturnType<typeof createApp>;
  tempDir: string;
  cleanup(): Promise<void>;
}

export async function createTestHarness(): Promise<TestHarness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudvault-test-'));
  const runtime = await createRuntime({
    dbMode: 'sqlite',
    sqlitePath: path.join(tempDir, 'test.db'),
    storageDriver: 'local',
    localDataDir: tempDir,
    queueDriver: 'memory',
    seedDefaults: true,
  });
  const app = createApp(runtime);
  return {
    runtime,
    app,
    tempDir,
    async cleanup() {
      await runtime.shutdown();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export async function loginAs(app: ReturnType<typeof createApp>, email: string, password: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  if (res.status !== 200) throw new Error(`Login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.token as string;
}

export function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
