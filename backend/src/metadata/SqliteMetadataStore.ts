import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { MetadataStore } from './MetadataStore';
import {
  AuditLogRecord,
  BackgroundJobRecord,
  ChunkRecord,
  ChunkReplicaRecord,
  FileRecord,
  FileShareRecord,
  FileVersionChunkRecord,
  FileVersionRecord,
  FileWithDetails,
  FolderRecord,
  JobStatus,
  NodeStatus,
  ReplicaStatus,
  SharePermission,
  StorageNodeRecord,
  UploadChunkRecordDTO,
  UploadSessionRecord,
  UploadSessionStatus,
  UserRecord,
  UserRole,
} from '../types/domain';

type SqlRow = Record<string, unknown>;

export class SqliteMetadataStore implements MetadataStore {
  private db: DatabaseSync;
  private dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
  }

  public async init(): Promise<void> {
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'USER',
        storage_quota_bytes INTEGER NOT NULL DEFAULT 1073741824,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
        path TEXT NOT NULL,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_folders_owner_parent ON folders(owner_id, parent_id);

      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mime_type TEXT NOT NULL,
        current_version_id TEXT,
        is_private INTEGER NOT NULL DEFAULT 1,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        replication_factor INTEGER NOT NULL DEFAULT 2,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_files_owner_folder ON files(owner_id, folder_id, is_deleted);

      CREATE TABLE IF NOT EXISTS file_versions (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256_hash TEXT NOT NULL,
        total_chunks INTEGER NOT NULL,
        chunk_size_bytes INTEGER NOT NULL,
        created_by_id TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        UNIQUE(file_id, version_number)
      );
      CREATE INDEX IF NOT EXISTS idx_versions_sha ON file_versions(sha256_hash);

      CREATE TABLE IF NOT EXISTS chunks (
        hash TEXT PRIMARY KEY,
        size_bytes INTEGER NOT NULL,
        ref_count INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS file_version_chunks (
        id TEXT PRIMARY KEY,
        version_id TEXT NOT NULL REFERENCES file_versions(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        chunk_hash TEXT NOT NULL REFERENCES chunks(hash),
        offset_bytes INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        UNIQUE(version_id, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS idx_fvc_hash ON file_version_chunks(chunk_hash);

      CREATE TABLE IF NOT EXISTS storage_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        bucket TEXT NOT NULL,
        region TEXT NOT NULL DEFAULT 'us-east-1',
        status TEXT NOT NULL DEFAULT 'HEALTHY',
        capacity_bytes INTEGER NOT NULL,
        used_bytes INTEGER NOT NULL DEFAULT 0,
        virtual_nodes INTEGER NOT NULL DEFAULT 150,
        last_heartbeat_at TEXT NOT NULL,
        latency_ms INTEGER NOT NULL DEFAULT 5,
        simulated_failure INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chunk_replicas (
        id TEXT PRIMARY KEY,
        chunk_hash TEXT NOT NULL REFERENCES chunks(hash) ON DELETE CASCADE,
        node_id TEXT NOT NULL REFERENCES storage_nodes(id) ON DELETE CASCADE,
        storage_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'HEALTHY',
        checksum_verified_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(chunk_hash, node_id)
      );
      CREATE INDEX IF NOT EXISTS idx_replicas_node ON chunk_replicas(node_id, status);

      CREATE TABLE IF NOT EXISTS upload_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
        file_id TEXT,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        total_size_bytes INTEGER NOT NULL,
        chunk_size_bytes INTEGER NOT NULL,
        total_chunks INTEGER NOT NULL,
        expected_file_hash TEXT,
        replication_factor INTEGER NOT NULL DEFAULT 2,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        bytes_uploaded INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_chunk_records (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        chunk_hash TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'UPLOADED',
        received_at TEXT NOT NULL,
        UNIQUE(session_id, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS file_shares (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        shared_by_id TEXT NOT NULL REFERENCES users(id),
        shared_with_user_id TEXT REFERENCES users(id),
        share_token TEXT UNIQUE,
        permission TEXT NOT NULL DEFAULT 'DOWNLOAD',
        expires_at TEXT,
        max_downloads INTEGER,
        download_count INTEGER NOT NULL DEFAULT 0,
        is_revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}',
        severity TEXT NOT NULL DEFAULT 'INFO',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at TEXT NOT NULL,
        processed_at TEXT
      );
    `);
  }

  public async close(): Promise<void> {
    this.db.close();
  }

  private now(): string {
    return new Date().toISOString();
  }

  private mapUser(r: SqlRow): UserRecord {
    return {
      id: String(r.id),
      email: String(r.email),
      name: String(r.name),
      passwordHash: String(r.password_hash),
      role: String(r.role) as UserRole,
      storageQuotaBytes: Number(r.storage_quota_bytes),
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
    };
  }

  private mapFolder(r: SqlRow): FolderRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      ownerId: String(r.owner_id),
      parentId: r.parent_id ? String(r.parent_id) : null,
      path: String(r.path),
      isDeleted: Boolean(r.is_deleted),
      deletedAt: r.deleted_at ? new Date(String(r.deleted_at)) : null,
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
    };
  }

  private mapFile(r: SqlRow): FileRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      folderId: r.folder_id ? String(r.folder_id) : null,
      ownerId: String(r.owner_id),
      mimeType: String(r.mime_type),
      currentVersionId: r.current_version_id ? String(r.current_version_id) : null,
      isPrivate: Boolean(r.is_private),
      isDeleted: Boolean(r.is_deleted),
      deletedAt: r.deleted_at ? new Date(String(r.deleted_at)) : null,
      tags: JSON.parse(String(r.tags || '[]')),
      replicationFactor: Number(r.replication_factor),
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
    };
  }

  private mapVersion(r: SqlRow): FileVersionRecord {
    return {
      id: String(r.id),
      fileId: String(r.file_id),
      versionNumber: Number(r.version_number),
      sizeBytes: Number(r.size_bytes),
      sha256Hash: String(r.sha256_hash),
      totalChunks: Number(r.total_chunks),
      chunkSizeBytes: Number(r.chunk_size_bytes),
      createdById: String(r.created_by_id),
      createdAt: new Date(String(r.created_at)),
    };
  }

  private mapStorageNode(r: SqlRow): StorageNodeRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      endpoint: String(r.endpoint),
      bucket: String(r.bucket),
      region: String(r.region),
      status: String(r.status) as NodeStatus,
      capacityBytes: Number(r.capacity_bytes),
      usedBytes: Number(r.used_bytes),
      virtualNodes: Number(r.virtual_nodes),
      lastHeartbeatAt: new Date(String(r.last_heartbeat_at)),
      latencyMs: Number(r.latency_ms),
      simulatedFailure: Boolean(r.simulated_failure),
      createdAt: new Date(String(r.created_at)),
    };
  }

  private mapReplica(r: SqlRow): ChunkReplicaRecord {
    return {
      id: String(r.id),
      chunkHash: String(r.chunk_hash),
      nodeId: String(r.node_id),
      storageKey: String(r.storage_key),
      status: String(r.status) as ReplicaStatus,
      checksumVerifiedAt: new Date(String(r.checksum_verified_at)),
      createdAt: new Date(String(r.created_at)),
    };
  }

  private mapUploadSession(r: SqlRow): UploadSessionRecord {
    return {
      id: String(r.id),
      userId: String(r.user_id),
      folderId: r.folder_id ? String(r.folder_id) : null,
      fileId: r.file_id ? String(r.file_id) : null,
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      totalSizeBytes: Number(r.total_size_bytes),
      chunkSizeBytes: Number(r.chunk_size_bytes),
      totalChunks: Number(r.total_chunks),
      expectedFileHash: r.expected_file_hash ? String(r.expected_file_hash) : null,
      replicationFactor: Number(r.replication_factor),
      status: String(r.status) as UploadSessionStatus,
      bytesUploaded: Number(r.bytes_uploaded),
      errorMessage: r.error_message ? String(r.error_message) : null,
      expiresAt: new Date(String(r.expires_at)),
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
    };
  }

  private mapShare(r: SqlRow): FileShareRecord {
    return {
      id: String(r.id),
      fileId: String(r.file_id),
      sharedById: String(r.shared_by_id),
      sharedWithUserId: r.shared_with_user_id ? String(r.shared_with_user_id) : null,
      shareToken: r.share_token ? String(r.share_token) : null,
      permission: String(r.permission) as SharePermission,
      expiresAt: r.expires_at ? new Date(String(r.expires_at)) : null,
      maxDownloads: r.max_downloads !== null && r.max_downloads !== undefined ? Number(r.max_downloads) : null,
      downloadCount: Number(r.download_count),
      isRevoked: Boolean(r.is_revoked),
      createdAt: new Date(String(r.created_at)),
    };
  }

  // ---- Users ----
  public async createUser(input: {
    id: string;
    email: string;
    name: string;
    passwordHash: string;
    role: UserRole;
    storageQuotaBytes: number;
  }): Promise<UserRecord> {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, role, storage_quota_bytes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(input.id, input.email.toLowerCase(), input.name, input.passwordHash, input.role, input.storageQuotaBytes, ts, ts);
    return (await this.findUserById(input.id))!;
  }

  public async findUserByEmail(email: string): Promise<UserRecord | null> {
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase()) as SqlRow | undefined;
    return row ? this.mapUser(row) : null;
  }

  public async findUserById(id: string): Promise<UserRecord | null> {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapUser(row) : null;
  }

  public async listUsers(): Promise<UserRecord[]> {
    const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at DESC').all() as SqlRow[];
    return rows.map((r) => this.mapUser(r));
  }

  public async getUserLogicalUsageBytes(userId: string): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(fv.size_bytes), 0) AS total
         FROM files f
         JOIN file_versions fv ON f.current_version_id = fv.id
         WHERE f.owner_id = ? AND f.is_deleted = 0`
      )
      .get(userId) as SqlRow;
    return Number(row?.total || 0);
  }

  // ---- Folders ----
  public async createFolder(input: {
    id: string;
    name: string;
    ownerId: string;
    parentId: string | null;
    path: string;
  }): Promise<FolderRecord> {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO folders (id, name, owner_id, parent_id, path, is_deleted, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(input.id, input.name, input.ownerId, input.parentId, input.path, ts, ts);
    return (await this.findFolderById(input.id))!;
  }

  public async findFolderById(id: string): Promise<FolderRecord | null> {
    const row = this.db.prepare('SELECT * FROM folders WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapFolder(row) : null;
  }

  public async listFolders(ownerId: string, parentId: string | null, includeDeleted = false): Promise<FolderRecord[]> {
    const deletedClause = includeDeleted ? '' : 'AND is_deleted = 0';
    const rows =
      parentId === null
        ? (this.db
            .prepare(`SELECT * FROM folders WHERE owner_id = ? AND parent_id IS NULL ${deletedClause} ORDER BY name ASC`)
            .all(ownerId) as SqlRow[])
        : (this.db
            .prepare(`SELECT * FROM folders WHERE owner_id = ? AND parent_id = ? ${deletedClause} ORDER BY name ASC`)
            .all(ownerId, parentId) as SqlRow[]);
    return rows.map((r) => this.mapFolder(r));
  }

  public async softDeleteFolder(id: string): Promise<void> {
    const ts = this.now();
    this.db.prepare('UPDATE folders SET is_deleted = 1, deleted_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, id);
  }

  public async restoreFolder(id: string): Promise<void> {
    const ts = this.now();
    this.db.prepare('UPDATE folders SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE id = ?').run(ts, id);
  }

  public async renameFolder(id: string, name: string, folderPath: string): Promise<FolderRecord> {
    const ts = this.now();
    this.db.prepare('UPDATE folders SET name = ?, path = ?, updated_at = ? WHERE id = ?').run(name, folderPath, ts, id);
    return (await this.findFolderById(id))!;
  }

  // ---- Files & Versions ----
  public async createFile(input: {
    id: string;
    name: string;
    folderId: string | null;
    ownerId: string;
    mimeType: string;
    isPrivate: boolean;
    tags: string[];
    replicationFactor: number;
  }): Promise<FileRecord> {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO files (id, name, folder_id, owner_id, mime_type, is_private, is_deleted, tags, replication_factor, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.name,
        input.folderId,
        input.ownerId,
        input.mimeType,
        input.isPrivate ? 1 : 0,
        JSON.stringify(input.tags),
        input.replicationFactor,
        ts,
        ts
      );
    return (await this.findFileById(input.id))!;
  }

  public async findFileById(id: string): Promise<FileRecord | null> {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapFile(row) : null;
  }

  private async hydrateFileDetails(rows: SqlRow[]): Promise<FileWithDetails[]> {
    const results: FileWithDetails[] = [];
    for (const r of rows) {
      const file = this.mapFile(r);
      const currentVersion = file.currentVersionId ? await this.findFileVersionById(file.currentVersionId) : null;
      const vCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM file_versions WHERE file_id = ?').get(file.id) as SqlRow;
      const sCountRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM file_shares WHERE file_id = ? AND is_revoked = 0')
        .get(file.id) as SqlRow;
      results.push({
        ...file,
        currentVersion,
        versionCount: Number(vCountRow?.cnt || 0),
        shareCount: Number(sCountRow?.cnt || 0),
      });
    }
    return results;
  }

  public async listFiles(
    ownerId: string,
    options: { folderId?: string | null; includeDeleted?: boolean; search?: string } = {}
  ): Promise<FileWithDetails[]> {
    const clauses: string[] = ['owner_id = ?'];
    const params: Array<string | number> = [ownerId];

    if (!options.includeDeleted) {
      clauses.push('is_deleted = 0');
    } else if (options.includeDeleted === true) {
      // keep all
    }

    if (options.folderId !== undefined) {
      if (options.folderId === null) {
        clauses.push('folder_id IS NULL');
      } else {
        clauses.push('folder_id = ?');
        params.push(options.folderId);
      }
    }

    if (options.search) {
      clauses.push('LOWER(name) LIKE ?');
      params.push(`%${options.search.toLowerCase()}%`);
    }

    const sql = `SELECT * FROM files WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`;
    const rows = this.db.prepare(sql).all(...params) as SqlRow[];
    return this.hydrateFileDetails(rows);
  }

  public async listSharedWithUserFiles(userId: string): Promise<FileWithDetails[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT f.* FROM files f
         JOIN file_shares fs ON fs.file_id = f.id
         WHERE fs.shared_with_user_id = ? AND fs.is_revoked = 0 AND f.is_deleted = 0
         ORDER BY f.updated_at DESC`
      )
      .all(userId) as SqlRow[];
    return this.hydrateFileDetails(rows);
  }

  public async updateFile(
    id: string,
    patch: Partial<Pick<FileRecord, 'name' | 'folderId' | 'currentVersionId' | 'isPrivate' | 'isDeleted' | 'deletedAt' | 'tags' | 'replicationFactor'>>
  ): Promise<FileRecord> {
    const existing = await this.findFileById(id);
    if (!existing) throw new Error(`File not found: ${id}`);

    const updated = {
      name: patch.name ?? existing.name,
      folderId: patch.folderId !== undefined ? patch.folderId : existing.folderId,
      currentVersionId: patch.currentVersionId !== undefined ? patch.currentVersionId : existing.currentVersionId,
      isPrivate: patch.isPrivate !== undefined ? patch.isPrivate : existing.isPrivate,
      isDeleted: patch.isDeleted !== undefined ? patch.isDeleted : existing.isDeleted,
      deletedAt: patch.deletedAt !== undefined ? patch.deletedAt : existing.deletedAt,
      tags: patch.tags ?? existing.tags,
      replicationFactor: patch.replicationFactor ?? existing.replicationFactor,
    };

    this.db
      .prepare(
        `UPDATE files
         SET name = ?, folder_id = ?, current_version_id = ?, is_private = ?, is_deleted = ?, deleted_at = ?, tags = ?, replication_factor = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        updated.name,
        updated.folderId,
        updated.currentVersionId,
        updated.isPrivate ? 1 : 0,
        updated.isDeleted ? 1 : 0,
        updated.deletedAt ? updated.deletedAt.toISOString() : null,
        JSON.stringify(updated.tags),
        updated.replicationFactor,
        this.now(),
        id
      );
    return (await this.findFileById(id))!;
  }

  public async permanentlyDeleteFile(id: string): Promise<{ dereferencedChunkHashes: string[] }> {
    const versions = await this.listFileVersions(id);
    const dereferenced: string[] = [];

    this.db.exec('BEGIN');
    try {
      for (const v of versions) {
        const chunks = await this.getVersionChunks(v.id);
        for (const vc of chunks) {
          this.db.prepare('UPDATE chunks SET ref_count = ref_count - 1 WHERE hash = ?').run(vc.chunkHash);
          dereferenced.push(vc.chunkHash);
        }
      }
      this.db.prepare('DELETE FROM files WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { dereferencedChunkHashes: Array.from(new Set(dereferenced)) };
  }

  public async createFileVersion(input: {
    id: string;
    fileId: string;
    versionNumber: number;
    sizeBytes: number;
    sha256Hash: string;
    totalChunks: number;
    chunkSizeBytes: number;
    createdById: string;
    chunks: Array<{ chunkIndex: number; chunkHash: string; offsetBytes: number; sizeBytes: number }>;
  }): Promise<FileVersionRecord> {
    const ts = this.now();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO file_versions (id, file_id, version_number, size_bytes, sha256_hash, total_chunks, chunk_size_bytes, created_by_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.id,
          input.fileId,
          input.versionNumber,
          input.sizeBytes,
          input.sha256Hash,
          input.totalChunks,
          input.chunkSizeBytes,
          input.createdById,
          ts
        );

      const stmt = this.db.prepare(
        `INSERT INTO file_version_chunks (id, version_id, chunk_index, chunk_hash, offset_bytes, size_bytes)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const c of input.chunks) {
        stmt.run(`${input.id}:${c.chunkIndex}`, input.id, c.chunkIndex, c.chunkHash, c.offsetBytes, c.sizeBytes);
      }

      this.db
        .prepare('UPDATE files SET current_version_id = ?, updated_at = ? WHERE id = ?')
        .run(input.id, ts, input.fileId);

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return (await this.findFileVersionById(input.id))!;
  }

  public async findFileVersionById(versionId: string): Promise<FileVersionRecord | null> {
    const row = this.db.prepare('SELECT * FROM file_versions WHERE id = ?').get(versionId) as SqlRow | undefined;
    return row ? this.mapVersion(row) : null;
  }

  public async listFileVersions(fileId: string): Promise<FileVersionRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM file_versions WHERE file_id = ? ORDER BY version_number DESC')
      .all(fileId) as SqlRow[];
    return rows.map((r) => this.mapVersion(r));
  }

  public async getNextVersionNumber(fileId: string): Promise<number> {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(version_number), 0) AS max_v FROM file_versions WHERE file_id = ?')
      .get(fileId) as SqlRow;
    return Number(row?.max_v || 0) + 1;
  }

  public async getVersionChunks(versionId: string): Promise<FileVersionChunkRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM file_version_chunks WHERE version_id = ? ORDER BY chunk_index ASC')
      .all(versionId) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      versionId: String(r.version_id),
      chunkIndex: Number(r.chunk_index),
      chunkHash: String(r.chunk_hash),
      offsetBytes: Number(r.offset_bytes),
      sizeBytes: Number(r.size_bytes),
    }));
  }

  // ---- Chunks & Replicas ----
  public async upsertChunkIncrementRef(hash: string, sizeBytes: number): Promise<{ chunk: ChunkRecord; isNew: boolean }> {
    const existing = await this.findChunkByHash(hash);
    if (existing) {
      this.db.prepare('UPDATE chunks SET ref_count = ref_count + 1 WHERE hash = ?').run(hash);
      return { chunk: (await this.findChunkByHash(hash))!, isNew: false };
    }

    const ts = this.now();
    this.db.prepare('INSERT INTO chunks (hash, size_bytes, ref_count, created_at) VALUES (?, ?, 1, ?)').run(hash, sizeBytes, ts);
    return { chunk: (await this.findChunkByHash(hash))!, isNew: true };
  }

  public async findChunkByHash(hash: string): Promise<ChunkRecord | null> {
    const row = this.db.prepare('SELECT * FROM chunks WHERE hash = ?').get(hash) as SqlRow | undefined;
    if (!row) return null;
    return {
      hash: String(row.hash),
      sizeBytes: Number(row.size_bytes),
      refCount: Number(row.ref_count),
      createdAt: new Date(String(row.created_at)),
    };
  }

  public async listAllChunks(): Promise<ChunkRecord[]> {
    const rows = this.db.prepare('SELECT * FROM chunks').all() as SqlRow[];
    return rows.map((row) => ({
      hash: String(row.hash),
      sizeBytes: Number(row.size_bytes),
      refCount: Number(row.ref_count),
      createdAt: new Date(String(row.created_at)),
    }));
  }

  public async decrementChunkRef(hash: string): Promise<ChunkRecord | null> {
    this.db.prepare('UPDATE chunks SET ref_count = MAX(0, ref_count - 1) WHERE hash = ?').run(hash);
    return this.findChunkByHash(hash);
  }

  public async deleteChunkIfUnreferenced(hash: string): Promise<boolean> {
    const chunk = await this.findChunkByHash(hash);
    if (!chunk || chunk.refCount > 0) return false;
    this.db.prepare('DELETE FROM chunks WHERE hash = ? AND ref_count <= 0').run(hash);
    return true;
  }

  public async upsertChunkReplica(input: {
    id: string;
    chunkHash: string;
    nodeId: string;
    storageKey: string;
    status: ReplicaStatus;
  }): Promise<ChunkReplicaRecord> {
    const ts = this.now();
    const existing = this.db
      .prepare('SELECT * FROM chunk_replicas WHERE chunk_hash = ? AND node_id = ?')
      .get(input.chunkHash, input.nodeId) as SqlRow | undefined;

    if (existing) {
      this.db
        .prepare('UPDATE chunk_replicas SET storage_key = ?, status = ?, checksum_verified_at = ? WHERE chunk_hash = ? AND node_id = ?')
        .run(input.storageKey, input.status, ts, input.chunkHash, input.nodeId);
    } else {
      this.db
        .prepare(
          `INSERT INTO chunk_replicas (id, chunk_hash, node_id, storage_key, status, checksum_verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(input.id, input.chunkHash, input.nodeId, input.storageKey, input.status, ts, ts);
    }

    const row = this.db
      .prepare('SELECT * FROM chunk_replicas WHERE chunk_hash = ? AND node_id = ?')
      .get(input.chunkHash, input.nodeId) as SqlRow;
    return this.mapReplica(row);
  }

  public async listReplicasForChunk(chunkHash: string): Promise<ChunkReplicaRecord[]> {
    const rows = this.db.prepare('SELECT * FROM chunk_replicas WHERE chunk_hash = ?').all(chunkHash) as SqlRow[];
    return rows.map((r) => this.mapReplica(r));
  }

  public async listReplicasForNode(nodeId: string): Promise<ChunkReplicaRecord[]> {
    const rows = this.db.prepare('SELECT * FROM chunk_replicas WHERE node_id = ?').all(nodeId) as SqlRow[];
    return rows.map((r) => this.mapReplica(r));
  }

  public async listAllReplicas(): Promise<ChunkReplicaRecord[]> {
    const rows = this.db.prepare('SELECT * FROM chunk_replicas').all() as SqlRow[];
    return rows.map((r) => this.mapReplica(r));
  }

  public async updateReplicaStatus(chunkHash: string, nodeId: string, status: ReplicaStatus, verifiedAt?: Date): Promise<void> {
    const ts = (verifiedAt || new Date()).toISOString();
    this.db
      .prepare('UPDATE chunk_replicas SET status = ?, checksum_verified_at = ? WHERE chunk_hash = ? AND node_id = ?')
      .run(status, ts, chunkHash, nodeId);
  }

  public async deleteReplica(chunkHash: string, nodeId: string): Promise<void> {
    this.db.prepare('DELETE FROM chunk_replicas WHERE chunk_hash = ? AND node_id = ?').run(chunkHash, nodeId);
  }

  // ---- Storage Nodes ----
  public async upsertStorageNode(input: {
    id: string;
    name: string;
    endpoint: string;
    bucket: string;
    region: string;
    status: NodeStatus;
    capacityBytes: number;
    usedBytes: number;
    virtualNodes: number;
    latencyMs: number;
    simulatedFailure: boolean;
  }): Promise<StorageNodeRecord> {
    const existing = await this.findStorageNodeById(input.id);
    const ts = this.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE storage_nodes
           SET name = ?, endpoint = ?, bucket = ?, region = ?, status = ?, capacity_bytes = ?, used_bytes = ?, virtual_nodes = ?, last_heartbeat_at = ?, latency_ms = ?, simulated_failure = ?
           WHERE id = ?`
        )
        .run(
          input.name,
          input.endpoint,
          input.bucket,
          input.region,
          input.status,
          input.capacityBytes,
          input.usedBytes,
          input.virtualNodes,
          ts,
          input.latencyMs,
          input.simulatedFailure ? 1 : 0,
          input.id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO storage_nodes (id, name, endpoint, bucket, region, status, capacity_bytes, used_bytes, virtual_nodes, last_heartbeat_at, latency_ms, simulated_failure, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.id,
          input.name,
          input.endpoint,
          input.bucket,
          input.region,
          input.status,
          input.capacityBytes,
          input.usedBytes,
          input.virtualNodes,
          ts,
          input.latencyMs,
          input.simulatedFailure ? 1 : 0,
          ts
        );
    }
    return (await this.findStorageNodeById(input.id))!;
  }

  public async findStorageNodeById(id: string): Promise<StorageNodeRecord | null> {
    const row = this.db.prepare('SELECT * FROM storage_nodes WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapStorageNode(row) : null;
  }

  public async listStorageNodes(): Promise<StorageNodeRecord[]> {
    const rows = this.db.prepare('SELECT * FROM storage_nodes ORDER BY id ASC').all() as SqlRow[];
    return rows.map((r) => this.mapStorageNode(r));
  }

  public async updateStorageNode(
    id: string,
    patch: Partial<Pick<StorageNodeRecord, 'status' | 'usedBytes' | 'lastHeartbeatAt' | 'latencyMs' | 'simulatedFailure' | 'virtualNodes'>>
  ): Promise<StorageNodeRecord> {
    const existing = await this.findStorageNodeById(id);
    if (!existing) throw new Error(`Storage node not found: ${id}`);

    this.db
      .prepare(
        `UPDATE storage_nodes
         SET status = ?, used_bytes = ?, last_heartbeat_at = ?, latency_ms = ?, simulated_failure = ?, virtual_nodes = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.usedBytes ?? existing.usedBytes,
        (patch.lastHeartbeatAt ?? existing.lastHeartbeatAt).toISOString(),
        patch.latencyMs ?? existing.latencyMs,
        (patch.simulatedFailure ?? existing.simulatedFailure) ? 1 : 0,
        patch.virtualNodes ?? existing.virtualNodes,
        id
      );
    return (await this.findStorageNodeById(id))!;
  }

  public async deleteStorageNode(id: string): Promise<void> {
    this.db.prepare('DELETE FROM storage_nodes WHERE id = ?').run(id);
  }

  // ---- Upload Sessions ----
  public async createUploadSession(input: {
    id: string;
    userId: string;
    folderId: string | null;
    fileId: string | null;
    filename: string;
    mimeType: string;
    totalSizeBytes: number;
    chunkSizeBytes: number;
    totalChunks: number;
    expectedFileHash: string | null;
    replicationFactor: number;
    expiresAt: Date;
  }): Promise<UploadSessionRecord> {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO upload_sessions (id, user_id, folder_id, file_id, filename, mime_type, total_size_bytes, chunk_size_bytes, total_chunks, expected_file_hash, replication_factor, status, bytes_uploaded, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, ?, ?, ?)`
      )
      .run(
        input.id,
        input.userId,
        input.folderId,
        input.fileId,
        input.filename,
        input.mimeType,
        input.totalSizeBytes,
        input.chunkSizeBytes,
        input.totalChunks,
        input.expectedFileHash,
        input.replicationFactor,
        input.expiresAt.toISOString(),
        ts,
        ts
      );
    return (await this.findUploadSessionById(input.id))!;
  }

  public async findUploadSessionById(id: string): Promise<UploadSessionRecord | null> {
    const row = this.db.prepare('SELECT * FROM upload_sessions WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapUploadSession(row) : null;
  }

  public async listUploadSessions(options: { userId?: string; status?: UploadSessionStatus; limit?: number } = {}): Promise<UploadSessionRecord[]> {
    const clauses: string[] = ['1=1'];
    const params: Array<string | number> = [];
    if (options.userId) {
      clauses.push('user_id = ?');
      params.push(options.userId);
    }
    if (options.status) {
      clauses.push('status = ?');
      params.push(options.status);
    }
    const limit = options.limit || 50;
    const rows = this.db
      .prepare(`SELECT * FROM upload_sessions WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as SqlRow[];
    return rows.map((r) => this.mapUploadSession(r));
  }

  public async updateUploadSession(
    id: string,
    patch: Partial<Pick<UploadSessionRecord, 'status' | 'bytesUploaded' | 'errorMessage' | 'fileId' | 'expiresAt'>>
  ): Promise<UploadSessionRecord> {
    const existing = await this.findUploadSessionById(id);
    if (!existing) throw new Error(`UploadSession not found: ${id}`);

    this.db
      .prepare(
        `UPDATE upload_sessions
         SET status = ?, bytes_uploaded = ?, error_message = ?, file_id = ?, expires_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.bytesUploaded ?? existing.bytesUploaded,
        patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage,
        patch.fileId !== undefined ? patch.fileId : existing.fileId,
        (patch.expiresAt ?? existing.expiresAt).toISOString(),
        this.now(),
        id
      );
    return (await this.findUploadSessionById(id))!;
  }

  public async recordUploadedChunk(input: {
    id: string;
    sessionId: string;
    chunkIndex: number;
    chunkHash: string;
    sizeBytes: number;
    status: 'UPLOADED' | 'FAILED';
  }): Promise<UploadChunkRecordDTO> {
    const ts = this.now();
    const existing = this.db
      .prepare('SELECT * FROM upload_chunk_records WHERE session_id = ? AND chunk_index = ?')
      .get(input.sessionId, input.chunkIndex) as SqlRow | undefined;

    if (existing) {
      this.db
        .prepare('UPDATE upload_chunk_records SET chunk_hash = ?, size_bytes = ?, status = ?, received_at = ? WHERE session_id = ? AND chunk_index = ?')
        .run(input.chunkHash, input.sizeBytes, input.status, ts, input.sessionId, input.chunkIndex);
    } else {
      this.db
        .prepare(
          `INSERT INTO upload_chunk_records (id, session_id, chunk_index, chunk_hash, size_bytes, status, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(input.id, input.sessionId, input.chunkIndex, input.chunkHash, input.sizeBytes, input.status, ts);
    }

    const sumRow = this.db
      .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM upload_chunk_records WHERE session_id = ? AND status = 'UPLOADED'")
      .get(input.sessionId) as SqlRow;
    this.db
      .prepare('UPDATE upload_sessions SET bytes_uploaded = ?, updated_at = ? WHERE id = ?')
      .run(Number(sumRow?.total || 0), ts, input.sessionId);

    const row = this.db
      .prepare('SELECT * FROM upload_chunk_records WHERE session_id = ? AND chunk_index = ?')
      .get(input.sessionId, input.chunkIndex) as SqlRow;

    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      chunkIndex: Number(row.chunk_index),
      chunkHash: String(row.chunk_hash),
      sizeBytes: Number(row.size_bytes),
      status: String(row.status) as 'UPLOADED' | 'FAILED',
      receivedAt: new Date(String(row.received_at)),
    };
  }

  public async listUploadedChunks(sessionId: string): Promise<UploadChunkRecordDTO[]> {
    const rows = this.db
      .prepare('SELECT * FROM upload_chunk_records WHERE session_id = ? ORDER BY chunk_index ASC')
      .all(sessionId) as SqlRow[];
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      chunkIndex: Number(row.chunk_index),
      chunkHash: String(row.chunk_hash),
      sizeBytes: Number(row.size_bytes),
      status: String(row.status) as 'UPLOADED' | 'FAILED',
      receivedAt: new Date(String(row.received_at)),
    }));
  }

  public async expireStaleUploadSessions(now = new Date()): Promise<UploadSessionRecord[]> {
    const iso = now.toISOString();
    const staleRows = this.db
      .prepare("SELECT * FROM upload_sessions WHERE status = 'ACTIVE' AND expires_at <= ?")
      .all(iso) as SqlRow[];
    if (staleRows.length > 0) {
      this.db
        .prepare("UPDATE upload_sessions SET status = 'EXPIRED', error_message = 'Upload session expired due to TTL', updated_at = ? WHERE status = 'ACTIVE' AND expires_at <= ?")
        .run(iso, iso);
    }
    return staleRows.map((r) => ({ ...this.mapUploadSession(r), status: 'EXPIRED' as UploadSessionStatus }));
  }

  // ---- File Shares ----
  public async createFileShare(input: {
    id: string;
    fileId: string;
    sharedById: string;
    sharedWithUserId: string | null;
    shareToken: string | null;
    permission: SharePermission;
    expiresAt: Date | null;
    maxDownloads: number | null;
  }): Promise<FileShareRecord> {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO file_shares (id, file_id, shared_by_id, shared_with_user_id, share_token, permission, expires_at, max_downloads, download_count, is_revoked, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`
      )
      .run(
        input.id,
        input.fileId,
        input.sharedById,
        input.sharedWithUserId,
        input.shareToken,
        input.permission,
        input.expiresAt ? input.expiresAt.toISOString() : null,
        input.maxDownloads,
        ts
      );
    const row = this.db.prepare('SELECT * FROM file_shares WHERE id = ?').get(input.id) as SqlRow;
    return this.mapShare(row);
  }

  public async listFileShares(fileId: string): Promise<FileShareRecord[]> {
    const rows = this.db.prepare('SELECT * FROM file_shares WHERE file_id = ? ORDER BY created_at DESC').all(fileId) as SqlRow[];
    return rows.map((r) => this.mapShare(r));
  }

  public async findShareByToken(token: string): Promise<FileShareRecord | null> {
    const row = this.db.prepare('SELECT * FROM file_shares WHERE share_token = ?').get(token) as SqlRow | undefined;
    return row ? this.mapShare(row) : null;
  }

  public async findUserShareForFile(fileId: string, userId: string): Promise<FileShareRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM file_shares WHERE file_id = ? AND shared_with_user_id = ? AND is_revoked = 0')
      .get(fileId, userId) as SqlRow | undefined;
    return row ? this.mapShare(row) : null;
  }

  public async incrementShareDownloadCount(shareId: string): Promise<void> {
    this.db.prepare('UPDATE file_shares SET download_count = download_count + 1 WHERE id = ?').run(shareId);
  }

  public async revokeFileShare(shareId: string): Promise<void> {
    this.db.prepare('UPDATE file_shares SET is_revoked = 1 WHERE id = ?').run(shareId);
  }

  // ---- Audit Logs & Jobs ----
  public async createAuditLog(input: {
    id: string;
    userId: string | null;
    action: string;
    resourceType: string;
    resourceId: string;
    details: Record<string, unknown>;
    severity: 'INFO' | 'WARN' | 'ERROR';
  }): Promise<AuditLogRecord> {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, severity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(input.id, input.userId, input.action, input.resourceType, input.resourceId, JSON.stringify(input.details), input.severity, ts);
    return {
      ...input,
      createdAt: new Date(ts),
    };
  }

  public async listAuditLogs(options: { limit?: number; action?: string; userId?: string } = {}): Promise<AuditLogRecord[]> {
    const clauses: string[] = ['1=1'];
    const params: Array<string | number> = [];
    if (options.action) {
      clauses.push('action = ?');
      params.push(options.action);
    }
    if (options.userId) {
      clauses.push('user_id = ?');
      params.push(options.userId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM audit_logs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, options.limit || 100) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      userId: r.user_id ? String(r.user_id) : null,
      action: String(r.action),
      resourceType: String(r.resource_type),
      resourceId: String(r.resource_id),
      details: JSON.parse(String(r.details || '{}')),
      severity: String(r.severity) as 'INFO' | 'WARN' | 'ERROR',
      createdAt: new Date(String(r.created_at)),
    }));
  }

  public async enqueueJob(input: {
    id: string;
    type: BackgroundJobRecord['type'];
    payload: Record<string, unknown>;
  }): Promise<BackgroundJobRecord> {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO background_jobs (id, type, payload, status, attempts, created_at)
         VALUES (?, ?, ?, 'PENDING', 0, ?)`
      )
      .run(input.id, input.type, JSON.stringify(input.payload), ts);
    return {
      id: input.id,
      type: input.type,
      payload: input.payload,
      status: 'PENDING',
      attempts: 0,
      error: null,
      createdAt: new Date(ts),
      processedAt: null,
    };
  }

  public async claimNextPendingJob(): Promise<BackgroundJobRecord | null> {
    const row = this.db
      .prepare("SELECT * FROM background_jobs WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT 1")
      .get() as SqlRow | undefined;
    if (!row) return null;

    this.db
      .prepare("UPDATE background_jobs SET status = 'PROCESSING', attempts = attempts + 1 WHERE id = ?")
      .run(String(row.id));

    return {
      id: String(row.id),
      type: String(row.type) as BackgroundJobRecord['type'],
      payload: JSON.parse(String(row.payload)),
      status: 'PROCESSING',
      attempts: Number(row.attempts) + 1,
      error: row.error ? String(row.error) : null,
      createdAt: new Date(String(row.created_at)),
      processedAt: null,
    };
  }

  public async completeJob(id: string): Promise<void> {
    this.db.prepare("UPDATE background_jobs SET status = 'COMPLETED', processed_at = ? WHERE id = ?").run(this.now(), id);
  }

  public async failJob(id: string, error: string): Promise<void> {
    this.db
      .prepare("UPDATE background_jobs SET status = 'FAILED', error = ?, processed_at = ? WHERE id = ?")
      .run(error, this.now(), id);
  }

  public async listJobs(options: { status?: JobStatus; limit?: number } = {}): Promise<BackgroundJobRecord[]> {
    const clauses: string[] = ['1=1'];
    const params: Array<string | number> = [];
    if (options.status) {
      clauses.push('status = ?');
      params.push(options.status);
    }
    const rows = this.db
      .prepare(`SELECT * FROM background_jobs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, options.limit || 50) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      type: String(r.type) as BackgroundJobRecord['type'],
      payload: JSON.parse(String(r.payload)),
      status: String(r.status) as JobStatus,
      attempts: Number(r.attempts),
      error: r.error ? String(r.error) : null,
      createdAt: new Date(String(r.created_at)),
      processedAt: r.processed_at ? new Date(String(r.processed_at)) : null,
    }));
  }

  public async getStorageMetrics() {
    const users = this.db.prepare('SELECT COUNT(*) AS c FROM users').get() as SqlRow;
    const activeFiles = this.db.prepare('SELECT COUNT(*) AS c FROM files WHERE is_deleted = 0').get() as SqlRow;
    const trashedFiles = this.db.prepare('SELECT COUNT(*) AS c FROM files WHERE is_deleted = 1').get() as SqlRow;
    const versions = this.db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size_bytes), 0) AS logical FROM file_versions').get() as SqlRow;
    const chunks = this.db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size_bytes), 0) AS physical FROM chunks').get() as SqlRow;
    const healthyRep = this.db
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(ch.size_bytes), 0) AS bytes
         FROM chunk_replicas cr
         JOIN chunks ch ON ch.hash = cr.chunk_hash
         WHERE cr.status = 'HEALTHY'`
      )
      .get() as SqlRow;
    const badRep = this.db
      .prepare("SELECT COUNT(*) AS c FROM chunk_replicas WHERE status != 'HEALTHY'")
      .get() as SqlRow;

    return {
      totalUsers: Number(users?.c || 0),
      totalFiles: Number(activeFiles?.c || 0),
      trashedFiles: Number(trashedFiles?.c || 0),
      totalVersions: Number(versions?.c || 0),
      uniqueChunks: Number(chunks?.c || 0),
      totalLogicalBytes: Number(versions?.logical || 0),
      totalPhysicalBytes: Number(chunks?.physical || 0),
      totalReplicatedBytes: Number(healthyRep?.bytes || 0),
      healthyReplicas: Number(healthyRep?.c || 0),
      degradedOrCorruptReplicas: Number(badRep?.c || 0),
    };
  }
}
