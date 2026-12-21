import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { ForbiddenError, UnauthorizedError } from '../services/AuthService';
import { ValidationError } from '../services/UploadService';
import { ChecksumMismatchError, ChunkUnavailableError } from '../storage/ChunkEngine';

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof UnauthorizedError) {
    res.status(401).json({ error: err.message, code: 'UNAUTHORIZED' });
    return;
  }
  if (err instanceof ForbiddenError) {
    res.status(403).json({ error: err.message, code: 'FORBIDDEN' });
    return;
  }
  if (err instanceof ChecksumMismatchError) {
    res.status(400).json({
      error: err.message,
      code: 'CHECKSUM_MISMATCH',
      expected: err.expected,
      actual: err.actual,
    });
    return;
  }
  if (err instanceof ValidationError) {
    res.status(400).json({ error: err.message, code: 'VALIDATION_ERROR' });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Invalid request payload',
      code: 'VALIDATION_ERROR',
      issues: err.issues,
    });
    return;
  }
  if (err instanceof ChunkUnavailableError) {
    res.status(503).json({ error: err.message, code: 'CHUNK_UNAVAILABLE' });
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal Server Error';
  const status = message.toLowerCase().includes('not found') ? 404 : 500;
  res.status(status).json({ error: message, code: status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR' });
}
