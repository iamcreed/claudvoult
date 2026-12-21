import express, { Router } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest, requireRole } from '../middleware/auth';
import { AuthService } from '../services/AuthService';
import { DashboardService } from '../services/DashboardService';
import { FileService } from '../services/FileService';
import { ShareService } from '../services/ShareService';
import { UploadService } from '../services/UploadService';
import { ChunkEngine } from '../storage/ChunkEngine';
import { StorageClusterManager } from '../storage/StorageClusterManager';
import { MetadataStore } from '../metadata/MetadataStore';
import { BackgroundWorker } from '../queue/BackgroundWorker';

export interface AppContext {
  metadata: MetadataStore;
  cluster: StorageClusterManager;
  chunkEngine: ChunkEngine;
  authService: AuthService;
  uploadService: UploadService;
  fileService: FileService;
  shareService: ShareService;
  dashboardService: DashboardService;
  worker: BackgroundWorker;
}

export function createApiRouter(
  ctx: AppContext,
  authenticate: express.RequestHandler
): Router {
  const router = Router();
  const param = (v: string | string[]): string => (Array.isArray(v) ? v[0] : v);

  // ---- Health ----
  router.get('/health', async (_req, res, next) => {
    try {
      const nodes = await ctx.metadata.listStorageNodes();
      res.json({
        status: 'ok',
        service: 'cloudvault-api',
        healthyNodes: nodes.filter((n) => n.status === 'HEALTHY' && !n.simulatedFailure).length,
        totalNodes: nodes.length,
        timestamp: new Date().toISOString(),
      });
    } catch (e) {
      next(e);
    }
  });

  // ---- Auth ----
  const registerSchema = z.object({
    email: z.string().email(),
    name: z.string().min(2).max(80),
    password: z.string().min(6).max(128),
  });

  router.post('/auth/register', async (req, res, next) => {
    try {
      const body = registerSchema.parse(req.body);
      const result = await ctx.authService.register(body);
      res.status(201).json(result);
    } catch (e) {
      next(e);
    }
  });

  const loginSchema = z.object({
    email: z.string().email(),
    password: z.string().min(1),
  });

  router.post('/auth/login', async (req, res, next) => {
    try {
      const body = loginSchema.parse(req.body);
      const result = await ctx.authService.login(body.email, body.password);
      res.json(result);
    } catch (e) {
      next(e);
    }
  });

  router.get('/auth/me', authenticate, async (req: AuthenticatedRequest, res) => {
    const { passwordHash: _pw, ...safeUser } = req.user!;
    const usedBytes = await ctx.metadata.getUserLogicalUsageBytes(req.user!.id);
    res.json({ user: safeUser, usedBytes });
  });

  // ---- Public Signed Download & Share Links ----
  router.get('/files/signed-download', async (req, res, next) => {
    try {
      const token = String(req.query.token || '');
      const payload = ctx.fileService.verifySignedDownloadToken(token);
      const dl = await ctx.fileService.downloadVersion(payload.fileId, payload.versionId, payload.userId);
      res.setHeader('Content-Type', dl.file.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(dl.file.name)}"`);
      res.setHeader('ETag', `"${dl.version.sha256Hash}"`);
      res.setHeader('X-CloudVault-Failover', dl.hadFailover ? 'true' : 'false');
      res.setHeader('X-CloudVault-Served-Nodes', dl.servedFromNodes.join(','));
      res.send(dl.buffer);
    } catch (e) {
      next(e);
    }
  });

  router.get('/shares/link/:token', async (req, res, next) => {
    try {
      const dl = await ctx.shareService.resolveAndConsumeShareLink(param(req.params.token));
      res.setHeader('Content-Type', dl.file.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(dl.file.name)}"`);
      res.setHeader('ETag', `"${dl.version.sha256Hash}"`);
      res.setHeader('X-CloudVault-Failover', dl.hadFailover ? 'true' : 'false');
      res.send(dl.buffer);
    } catch (e) {
      next(e);
    }
  });

  // ---- Folders ----
  router.post('/folders', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({ name: z.string().min(1).max(120), parentId: z.string().nullable().optional() });
      const body = schema.parse(req.body);
      const folder = await ctx.fileService.createFolder(req.user!, body.name, body.parentId ?? null);
      res.status(201).json({ folder });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/folders/:id', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const folder = await ctx.metadata.findFolderById(param(req.params.id));
      if (!folder || folder.ownerId !== req.user!.id) {
        res.status(404).json({ error: 'Folder not found' });
        return;
      }
      await ctx.metadata.softDeleteFolder(folder.id);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---- Workspace & Files ----
  router.get('/files', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const folderId = req.query.folderId ? String(req.query.folderId) : null;
      const search = req.query.search ? String(req.query.search) : undefined;
      const trash = req.query.trash === 'true';
      const workspace = await ctx.fileService.listWorkspace(req.user!, { folderId, search, trash });
      res.json(workspace);
    } catch (e) {
      next(e);
    }
  });

  router.get('/files/:id', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const details = await ctx.fileService.getFileDetails(req.user!, param(req.params.id));
      res.json(details);
    } catch (e) {
      next(e);
    }
  });

  router.patch('/files/:id', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        name: z.string().min(1).max(255).optional(),
        folderId: z.string().nullable().optional(),
        isPrivate: z.boolean().optional(),
        tags: z.array(z.string()).optional(),
        replicationFactor: z.number().int().min(1).max(5).optional(),
      });
      const patch = schema.parse(req.body);
      const updated = await ctx.fileService.updateFileMetadata(req.user!, param(req.params.id), patch);
      res.json({ file: updated });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/files/:id', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const permanent = req.query.permanent === 'true';
      if (permanent) {
        const resGc = await ctx.fileService.permanentlyDeleteFile(req.user!, param(req.params.id));
        res.json({ ok: true, permanent: true, ...resGc });
      } else {
        const file = await ctx.fileService.softDeleteFile(req.user!, param(req.params.id));
        res.json({ ok: true, permanent: false, file });
      }
    } catch (e) {
      next(e);
    }
  });

  router.post('/files/:id/restore', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const file = await ctx.fileService.restoreFileFromTrash(req.user!, param(req.params.id));
      res.json({ file });
    } catch (e) {
      next(e);
    }
  });

  router.get('/files/:id/versions', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const fileId = param(req.params.id);
      await ctx.fileService.assertFileAccess(req.user!, fileId, 'VIEW');
      const versions = await ctx.metadata.listFileVersions(fileId);
      res.json({ versions });
    } catch (e) {
      next(e);
    }
  });

  router.post('/files/:id/versions/:versionId/restore', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const version = await ctx.fileService.restoreVersion(req.user!, param(req.params.id), param(req.params.versionId));
      res.status(201).json({ version });
    } catch (e) {
      next(e);
    }
  });

  router.post('/files/:id/signed-url', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const file = await ctx.fileService.assertFileAccess(req.user!, param(req.params.id), 'DOWNLOAD');
      const versionId = (req.body?.versionId as string | undefined) || file.currentVersionId;
      if (!versionId) {
        res.status(400).json({ error: 'File has no version available' });
        return;
      }
      const expiresInSeconds = Math.min(3600, Math.max(30, Number(req.body?.expiresInSeconds || 300)));
      const signed = ctx.fileService.createSignedDownloadToken(req.user!, file.id, versionId, expiresInSeconds);
      res.json({
        url: `/api/files/signed-download?token=${encodeURIComponent(signed.token)}`,
        token: signed.token,
        expiresAt: signed.expiresAt,
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/files/:id/download', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const fileId = param(req.params.id);
      await ctx.fileService.assertFileAccess(req.user!, fileId, 'DOWNLOAD');
      const versionId = req.query.versionId ? String(req.query.versionId) : null;
      const dl = await ctx.fileService.downloadVersion(fileId, versionId, req.user!.id);
      res.setHeader('Content-Type', dl.file.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(dl.file.name)}"`);
      res.setHeader('ETag', `"${dl.version.sha256Hash}"`);
      res.setHeader('X-CloudVault-Failover', dl.hadFailover ? 'true' : 'false');
      res.setHeader('X-CloudVault-Served-Nodes', dl.servedFromNodes.join(','));
      res.send(dl.buffer);
    } catch (e) {
      next(e);
    }
  });

  // ---- Sharing ----
  router.post('/files/:id/shares/user', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        email: z.string().email(),
        permission: z.enum(['VIEW', 'DOWNLOAD', 'EDIT']).default('DOWNLOAD'),
        expiresInHours: z.number().positive().optional(),
      });
      const body = schema.parse(req.body);
      const expiresAt = body.expiresInHours ? new Date(Date.now() + body.expiresInHours * 3600 * 1000) : null;
      const share = await ctx.shareService.shareWithUser(req.user!, param(req.params.id), body.email, body.permission, expiresAt);
      res.status(201).json({ share });
    } catch (e) {
      next(e);
    }
  });

  router.post('/files/:id/shares/link', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        permission: z.enum(['VIEW', 'DOWNLOAD']).default('DOWNLOAD'),
        expiresInSeconds: z.number().int().positive().optional(),
        maxDownloads: z.number().int().positive().nullable().optional(),
      });
      const body = schema.parse(req.body);
      const share = await ctx.shareService.createShareLink(req.user!, param(req.params.id), body);
      res.status(201).json({
        share,
        shareUrl: `/api/shares/link/${share.shareToken}`,
      });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/files/:id/shares/:shareId', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      await ctx.shareService.revokeShare(req.user!, param(req.params.id), param(req.params.shareId));
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---- Chunked Resumable Upload Engine ----
  router.post('/uploads/initiate', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        filename: z.string().min(1).max(255),
        mimeType: z.string().min(1).max(150),
        totalSizeBytes: z.number().int().nonnegative(),
        chunkSizeBytes: z.number().int().positive().optional(),
        folderId: z.string().nullable().optional(),
        fileId: z.string().nullable().optional(),
        expectedFileHash: z.string().nullable().optional(),
        replicationFactor: z.number().int().min(1).max(5).optional(),
        ttlMs: z.number().int().positive().optional(),
      });
      const body = schema.parse(req.body);
      const result = await ctx.uploadService.initiateSession(req.user!, body);
      res.status(201).json(result);
    } catch (e) {
      next(e);
    }
  });

  router.get('/uploads/:sessionId', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const status = await ctx.uploadService.getSessionStatus(req.user!, param(req.params.sessionId));
      res.json(status);
    } catch (e) {
      next(e);
    }
  });

  router.put(
    '/uploads/:sessionId/chunks/:chunkIndex',
    authenticate,
    express.raw({ type: '*/*', limit: '15mb' }),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const chunkIndex = Number(param(req.params.chunkIndex));
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
        const expectedHash = req.headers['x-chunk-sha256'] ? String(req.headers['x-chunk-sha256']) : null;
        const result = await ctx.uploadService.uploadChunk(
          req.user!,
          param(req.params.sessionId),
          chunkIndex,
          buf,
          expectedHash
        );
        res.json(result);
      } catch (e) {
        next(e);
      }
    }
  );

  router.post('/uploads/:sessionId/complete', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const expectedFileHash = req.body?.expectedFileHash ? String(req.body.expectedFileHash) : null;
      const result = await ctx.uploadService.completeSession(req.user!, param(req.params.sessionId), expectedFileHash);
      res.status(201).json(result);
    } catch (e) {
      next(e);
    }
  });

  router.delete('/uploads/:sessionId', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const session = await ctx.uploadService.cancelSession(req.user!, param(req.params.sessionId));
      res.json({ session });
    } catch (e) {
      next(e);
    }
  });

  // ---- Distributed Storage Cluster & Consistent Hashing ----
  router.get('/cluster/topology', authenticate, async (_req, res, next) => {
    try {
      const topology = await ctx.cluster.getTopologyOverview();
      res.json(topology);
    } catch (e) {
      next(e);
    }
  });

  router.get('/cluster/placement/:key', authenticate, async (req, res, next) => {
    try {
      const key = param(req.params.key);
      const rf = Math.min(5, Math.max(1, Number(req.query.rf || 2)));
      await ctx.cluster.syncRingFromStore();
      const ring = ctx.cluster.getRing();
      const preferenceList = ring.getPreferenceList(key, rf, { healthyOnly: true });
      const position = (ring.constructor as typeof import('../storage/ConsistentHashRing').ConsistentHashRing).hashPosition(
        key
      );
      res.json({ key, hashPosition: position, replicationFactor: rf, preferenceList });
    } catch (e) {
      next(e);
    }
  });

  router.post('/cluster/nodes', authenticate, requireRole('ADMIN'), async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        id: z.string().min(2).max(40).regex(/^[a-z0-9-]+$/),
        name: z.string().min(2).max(100),
        endpoint: z.string().optional(),
        bucket: z.string().optional(),
        region: z.string().optional(),
        capacityBytes: z.number().positive().optional(),
        virtualNodes: z.number().int().min(10).max(500).optional(),
      });
      const body = schema.parse(req.body);
      const node = await ctx.cluster.registerNode({ ...body, actorUserId: req.user!.id });
      res.status(201).json({ node });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/cluster/nodes/:id', authenticate, requireRole('ADMIN'), async (req: AuthenticatedRequest, res, next) => {
    try {
      await ctx.cluster.deregisterNode(param(req.params.id), req.user!.id);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.post(
    '/cluster/nodes/:id/simulate-failure',
    authenticate,
    requireRole('ADMIN'),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const node = await ctx.cluster.simulateNodeFailure(param(req.params.id), req.user!.id);
        const jobsProcessed = await ctx.worker.drainPendingJobs(100);
        res.json({ node, recoveryJobsProcessed: jobsProcessed });
      } catch (e) {
        next(e);
      }
    }
  );

  router.post(
    '/cluster/nodes/:id/recover',
    authenticate,
    requireRole('ADMIN'),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const node = await ctx.cluster.recoverNode(param(req.params.id), req.user!.id);
        res.json({ node });
      } catch (e) {
        next(e);
      }
    }
  );

  router.post('/cluster/scrub', authenticate, requireRole('ADMIN'), async (_req, res, next) => {
    try {
      const report = await ctx.chunkEngine.scrubClusterIntegrity();
      res.json({ report });
    } catch (e) {
      next(e);
    }
  });

  router.post('/cluster/simulate-bit-rot', authenticate, requireRole('ADMIN'), async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({ chunkHash: z.string().min(10), nodeId: z.string().min(2) });
      const body = schema.parse(req.body);
      await ctx.chunkEngine.simulateBitRot(body.chunkHash, body.nodeId, req.user!.id);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ---- Dashboard ----
  router.get('/dashboard', authenticate, async (req: AuthenticatedRequest, res, next) => {
    try {
      const overview = await ctx.dashboardService.getOverview(req.user!);
      res.json(overview);
    } catch (e) {
      next(e);
    }
  });

  return router;
}
