import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config/env';
import { MetadataStore } from '../metadata/MetadataStore';
import { UserRecord, UserRole } from '../types/domain';

export interface AuthTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
}

export class UnauthorizedError extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends Error {
  constructor(message = 'Forbidden') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export class AuthService {
  constructor(private readonly metadata: MetadataStore) {}

  public static hashPassword(password: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
  }

  public static verifyPassword(password: string, storedHash: string): boolean {
    const [salt, keyHex] = storedHash.split(':');
    if (!salt || !keyHex) return false;
    const derived = crypto.scryptSync(password, salt, 64);
    const keyBuf = Buffer.from(keyHex, 'hex');
    if (derived.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(derived, keyBuf);
  }

  public signToken(user: UserRecord): string {
    const payload: AuthTokenPayload = {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    };
    return jwt.sign(payload, config.jwtSecret, { expiresIn: '12h' });
  }

  public verifyToken(token: string): AuthTokenPayload {
    try {
      return jwt.verify(token, config.jwtSecret) as AuthTokenPayload;
    } catch {
      throw new UnauthorizedError('Invalid or expired authentication token');
    }
  }

  public async seedDefaultUsers(): Promise<void> {
    const existingAdmin = await this.metadata.findUserByEmail('admin@cloudvault.io');
    if (!existingAdmin) {
      await this.metadata.createUser({
        id: uuidv4(),
        email: 'admin@cloudvault.io',
        name: 'Vault Cluster Admin',
        passwordHash: AuthService.hashPassword('Admin@123456'),
        role: 'ADMIN',
        storageQuotaBytes: 10 * 1024 * 1024 * 1024, // 10 GB
      });
    }

    const existingUser = await this.metadata.findUserByEmail('engineer@cloudvault.io');
    if (!existingUser) {
      await this.metadata.createUser({
        id: uuidv4(),
        email: 'engineer@cloudvault.io',
        name: 'Storage Engineer',
        passwordHash: AuthService.hashPassword('Engineer@123456'),
        role: 'USER',
        storageQuotaBytes: 2 * 1024 * 1024 * 1024, // 2 GB
      });
    }
  }

  public async register(input: {
    email: string;
    name: string;
    password: string;
    role?: UserRole;
  }): Promise<{ user: Omit<UserRecord, 'passwordHash'>; token: string }> {
    const existing = await this.metadata.findUserByEmail(input.email);
    if (existing) {
      throw new Error('An account with this email already exists');
    }

    const user = await this.metadata.createUser({
      id: uuidv4(),
      email: input.email,
      name: input.name,
      passwordHash: AuthService.hashPassword(input.password),
      role: input.role || 'USER',
      storageQuotaBytes: 2 * 1024 * 1024 * 1024,
    });

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'USER_REGISTERED',
      resourceType: 'USER',
      resourceId: user.id,
      details: { email: user.email, role: user.role },
      severity: 'INFO',
    });

    const token = this.signToken(user);
    const { passwordHash: _pw, ...safeUser } = user;
    return { user: safeUser, token };
  }

  public async login(email: string, password: string): Promise<{ user: Omit<UserRecord, 'passwordHash'>; token: string }> {
    const user = await this.metadata.findUserByEmail(email);
    if (!user || !AuthService.verifyPassword(password, user.passwordHash)) {
      throw new UnauthorizedError('Invalid email or password');
    }

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: user.id,
      action: 'USER_LOGIN',
      resourceType: 'USER',
      resourceId: user.id,
      details: { email: user.email },
      severity: 'INFO',
    });

    const token = this.signToken(user);
    const { passwordHash: _pw, ...safeUser } = user;
    return { user: safeUser, token };
  }
}
