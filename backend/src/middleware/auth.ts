import { NextFunction, Request, Response } from 'express';
import { MetadataStore } from '../metadata/MetadataStore';
import { AuthService, ForbiddenError, UnauthorizedError } from '../services/AuthService';
import { UserRecord, UserRole } from '../types/domain';

export interface AuthenticatedRequest extends Request {
  user?: UserRecord;
}

export function createAuthMiddleware(authService: AuthService, metadata: MetadataStore) {
  return async (req: AuthenticatedRequest, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const header = req.headers.authorization;
      if (!header || !header.startsWith('Bearer ')) {
        throw new UnauthorizedError('Missing Bearer authorization header');
      }
      const token = header.slice(7).trim();
      const payload = authService.verifyToken(token);
      const user = await metadata.findUserById(payload.sub);
      if (!user) {
        throw new UnauthorizedError('Authenticated user no longer exists');
      }
      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...roles: UserRole[]) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(new ForbiddenError(`Requires role: ${roles.join(' or ')}`));
      return;
    }
    next();
  };
}
