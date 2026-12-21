import Redis from 'ioredis';

export interface QueueBackend {
  readonly driverName: 'redis' | 'memory';
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  publishSignal(channel: string, message: string): Promise<void>;
  setCache(key: string, value: string, ttlSeconds: number): Promise<void>;
  getCache(key: string): Promise<string | null>;
}

export class RedisQueueBackend implements QueueBackend {
  public readonly driverName = 'redis' as const;
  private client: Redis;

  constructor(redisUrl: string) {
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });
  }

  public async connect(): Promise<void> {
    await this.client.connect();
  }

  public async disconnect(): Promise<void> {
    await this.client.quit();
  }

  public async publishSignal(channel: string, message: string): Promise<void> {
    await this.client.publish(channel, message);
  }

  public async setCache(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.client.set(key, value, 'EX', ttlSeconds);
  }

  public async getCache(key: string): Promise<string | null> {
    return this.client.get(key);
  }
}

export class MemoryQueueBackend implements QueueBackend {
  public readonly driverName = 'memory' as const;
  private cache = new Map<string, { value: string; expiresAt: number }>();

  public async connect(): Promise<void> {}

  public async disconnect(): Promise<void> {
    this.cache.clear();
  }

  public async publishSignal(_channel: string, _message: string): Promise<void> {}

  public async setCache(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.cache.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  public async getCache(key: string): Promise<string | null> {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }
}
