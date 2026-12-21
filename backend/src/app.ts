import fs from 'fs';
import path from 'path';
import cors from 'cors';
import express, { Express } from 'express';
import helmet from 'helmet';
import yaml from 'js-yaml';
import swaggerUi from 'swagger-ui-express';
import { CloudVaultRuntime } from './bootstrap';
import { config } from './config/env';
import { createAuthMiddleware } from './middleware/auth';
import { errorHandler } from './middleware/errorHandler';
import { createApiRouter } from './routes';

export function createApp(runtime: CloudVaultRuntime): Express {
  const app = express();

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  app.use(
    cors({
      origin: config.corsOrigin,
      exposedHeaders: ['ETag', 'Content-Disposition', 'X-CloudVault-Failover', 'X-CloudVault-Served-Nodes'],
    })
  );
  app.use(express.json({ limit: '2mb' }));

  // OpenAPI Swagger UI
  const openApiCandidates = [
    path.resolve(process.cwd(), '../docs/openapi.yaml'),
    path.resolve(process.cwd(), 'docs/openapi.yaml'),
    path.resolve(__dirname, '../../docs/openapi.yaml'),
    path.resolve(__dirname, '../../../docs/openapi.yaml'),
  ];
  const openApiPath = openApiCandidates.find((p) => fs.existsSync(p));
  if (openApiPath) {
    try {
      const spec = yaml.load(fs.readFileSync(openApiPath, 'utf8')) as Record<string, unknown>;
      app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(spec));
      app.get('/api/openapi.json', (_req, res) => res.json(spec));
    } catch {
      // ignore malformed yaml during startup
    }
  }

  const authenticate = createAuthMiddleware(runtime.authService, runtime.metadata);
  app.use('/api', createApiRouter(runtime, authenticate));

  app.use(errorHandler);
  return app;
}
