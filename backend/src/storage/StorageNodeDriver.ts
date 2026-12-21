import fs from 'fs';
import path from 'path';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StorageNodeRecord } from '../types/domain';

export class NodeOfflineError extends Error {
  constructor(public readonly nodeId: string, message?: string) {
    super(message || `Storage node ${nodeId} is offline or unreachable`);
    this.name = 'NodeOfflineError';
  }
}

export interface StorageNodeDriver {
  readonly driverName: 'minio' | 'local';
  ensureNodeReady(node: StorageNodeRecord): Promise<void>;
  putObject(node: StorageNodeRecord, key: string, data: Buffer): Promise<void>;
  getObject(node: StorageNodeRecord, key: string): Promise<Buffer>;
  headObject(node: StorageNodeRecord, key: string): Promise<{ exists: boolean; sizeBytes?: number }>;
  deleteObject(node: StorageNodeRecord, key: string): Promise<void>;
  ping(node: StorageNodeRecord): Promise<{ ok: boolean; latencyMs: number }>;
  corruptObjectForSimulation(node: StorageNodeRecord, key: string): Promise<void>;
  getPresignedDownloadUrl?(node: StorageNodeRecord, key: string, expiresSeconds: number): Promise<string | null>;
}

function assertNodeAvailable(node: StorageNodeRecord): void {
  if (node.simulatedFailure || node.status === 'OFFLINE') {
    throw new NodeOfflineError(node.id, `Storage node ${node.id} (${node.name}) is OFFLINE`);
  }
}

export class LocalDiskNodeDriver implements StorageNodeDriver {
  public readonly driverName = 'local' as const;
  private baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.join(baseDir, 'nodes');
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  private resolveObjectPath(node: StorageNodeRecord, key: string): string {
    const safeKey = key.replace(/^\/+/, '').replace(/\.\./g, '_');
    return path.join(this.baseDir, node.id, node.bucket, safeKey);
  }

  public async ensureNodeReady(node: StorageNodeRecord): Promise<void> {
    const dir = path.join(this.baseDir, node.id, node.bucket);
    await fs.promises.mkdir(dir, { recursive: true });
  }

  public async putObject(node: StorageNodeRecord, key: string, data: Buffer): Promise<void> {
    assertNodeAvailable(node);
    const fullPath = this.resolveObjectPath(node, key);
    await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
    // Atomic write via temp file + rename to prevent partial chunk writes
    const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}`;
    await fs.promises.writeFile(tmpPath, data);
    await fs.promises.rename(tmpPath, fullPath);
  }

  public async getObject(node: StorageNodeRecord, key: string): Promise<Buffer> {
    assertNodeAvailable(node);
    const fullPath = this.resolveObjectPath(node, key);
    return fs.promises.readFile(fullPath);
  }

  public async headObject(node: StorageNodeRecord, key: string): Promise<{ exists: boolean; sizeBytes?: number }> {
    assertNodeAvailable(node);
    const fullPath = this.resolveObjectPath(node, key);
    try {
      const st = await fs.promises.stat(fullPath);
      return { exists: true, sizeBytes: st.size };
    } catch {
      return { exists: false };
    }
  }

  public async deleteObject(node: StorageNodeRecord, key: string): Promise<void> {
    const fullPath = this.resolveObjectPath(node, key);
    try {
      await fs.promises.unlink(fullPath);
    } catch {
      // ignore missing
    }
  }

  public async ping(node: StorageNodeRecord): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    if (node.simulatedFailure) {
      return { ok: false, latencyMs: -1 };
    }
    try {
      await this.ensureNodeReady(node);
      return { ok: true, latencyMs: Math.max(1, Date.now() - start) };
    } catch {
      return { ok: false, latencyMs: -1 };
    }
  }

  /**
   * Simulates silent disk bit-rot by flipping bits in the stored chunk file
   * without updating metadata checksums.
   */
  public async corruptObjectForSimulation(node: StorageNodeRecord, key: string): Promise<void> {
    const fullPath = this.resolveObjectPath(node, key);
    const buf = await fs.promises.readFile(fullPath);
    if (buf.length === 0) {
      await fs.promises.writeFile(fullPath, Buffer.from('CORRUPTED'));
      return;
    }
    const mutated = Buffer.from(buf);
    mutated[0] = mutated[0] ^ 0xff;
    if (mutated.length > 1) {
      mutated[mutated.length - 1] = mutated[mutated.length - 1] ^ 0xaa;
    }
    await fs.promises.writeFile(fullPath, mutated);
  }
}

export class MinioNodeDriver implements StorageNodeDriver {
  public readonly driverName = 'minio' as const;
  private clients = new Map<string, S3Client>();

  constructor(
    private readonly creds: {
      accessKey: string;
      secretKey: string;
      region: string;
      forcePathStyle: boolean;
    }
  ) {}

  private getClient(node: StorageNodeRecord): S3Client {
    const cacheKey = `${node.endpoint}|${node.region}`;
    let client = this.clients.get(cacheKey);
    if (!client) {
      client = new S3Client({
        endpoint: node.endpoint,
        region: node.region || this.creds.region,
        forcePathStyle: this.creds.forcePathStyle,
        credentials: {
          accessKeyId: this.creds.accessKey,
          secretAccessKey: this.creds.secretKey,
        },
      });
      this.clients.set(cacheKey, client);
    }
    return client;
  }

  public async ensureNodeReady(node: StorageNodeRecord): Promise<void> {
    if (node.simulatedFailure) return;
    const client = this.getClient(node);
    try {
      await client.send(new HeadBucketCommand({ Bucket: node.bucket }));
    } catch {
      await client.send(new CreateBucketCommand({ Bucket: node.bucket }));
    }
  }

  public async putObject(node: StorageNodeRecord, key: string, data: Buffer): Promise<void> {
    assertNodeAvailable(node);
    const client = this.getClient(node);
    await this.ensureNodeReady(node);
    await client.send(
      new PutObjectCommand({
        Bucket: node.bucket,
        Key: key,
        Body: data,
        ContentLength: data.length,
      })
    );
  }

  public async getObject(node: StorageNodeRecord, key: string): Promise<Buffer> {
    assertNodeAvailable(node);
    const client = this.getClient(node);
    const res = await client.send(new GetObjectCommand({ Bucket: node.bucket, Key: key }));
    if (!res.Body) throw new Error(`Empty S3 body for ${node.bucket}/${key}`);
    const byteArray = await res.Body.transformToByteArray();
    return Buffer.from(byteArray);
  }

  public async headObject(node: StorageNodeRecord, key: string): Promise<{ exists: boolean; sizeBytes?: number }> {
    assertNodeAvailable(node);
    const client = this.getClient(node);
    try {
      const res = await client.send(new HeadObjectCommand({ Bucket: node.bucket, Key: key }));
      return { exists: true, sizeBytes: res.ContentLength };
    } catch {
      return { exists: false };
    }
  }

  public async deleteObject(node: StorageNodeRecord, key: string): Promise<void> {
    const client = this.getClient(node);
    await client.send(new DeleteObjectCommand({ Bucket: node.bucket, Key: key }));
  }

  public async ping(node: StorageNodeRecord): Promise<{ ok: boolean; latencyMs: number }> {
    if (node.simulatedFailure) return { ok: false, latencyMs: -1 };
    const start = Date.now();
    try {
      await this.ensureNodeReady(node);
      return { ok: true, latencyMs: Math.max(1, Date.now() - start) };
    } catch {
      return { ok: false, latencyMs: -1 };
    }
  }

  public async corruptObjectForSimulation(node: StorageNodeRecord, key: string): Promise<void> {
    const data = await this.getObject(node, key);
    const mutated = Buffer.from(data);
    mutated[0] = (mutated[0] || 0) ^ 0xff;
    await this.putObject(node, key, mutated);
  }

  public async getPresignedDownloadUrl(node: StorageNodeRecord, key: string, expiresSeconds: number): Promise<string | null> {
    const client = this.getClient(node);
    return getSignedUrl(client, new GetObjectCommand({ Bucket: node.bucket, Key: key }), {
      expiresIn: expiresSeconds,
    });
  }
}
