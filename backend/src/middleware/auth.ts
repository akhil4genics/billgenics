import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import User from '../models/User';

if (!process.env.AUTH_SECRET) {
  throw new Error('AUTH_SECRET environment variable is not defined');
}

const AUTH_SECRET = process.env.AUTH_SECRET;

export interface AuthRequest extends Request {
  user?: { id: string; email: string };
}

/**
 * Access tokens are `{ id, email }`. The other JWTs signed with the same secret — MFA challenge
 * tokens, login tickets, client-context assertions — all carry a `purpose` claim and a `sub`
 * instead of an `id`, and none of them may authenticate a request.
 */
function isAccessTokenPayload(payload: string | jwt.JwtPayload): payload is jwt.JwtPayload & { id: string; email: string } {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    !('purpose' in payload) &&
    typeof payload.id === 'string' &&
    mongoose.Types.ObjectId.isValid(payload.id) &&
    typeof payload.email === 'string'
  );
}

export function requireAuth(req: AuthRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  try {
    // Pin the algorithm: the secret is symmetric, so nothing but HS256 is ever valid here.
    const payload = jwt.verify(token, AUTH_SECRET, { algorithms: ['HS256'] });
    if (!isAccessTokenPayload(payload)) throw new Error('Not an access token');
    req.user = { id: payload.id, email: payload.email };
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
}

/** Admin gate. Re-reads the flag from the database on every request; must run after `requireAuth`. */
export async function requireAdmin(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  if (!req.user?.id) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const user = await User.findById(req.user.id).select('adminUser disabled').lean();
    if (!user || user.adminUser !== true || user.disabled === true) {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }
    next();
  } catch (error) {
    console.error('Admin check error:', error);
    res.status(500).json({ error: 'Failed to verify admin access' });
  }
}

export function validateObjectId(paramName: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const id = req.params[paramName];
    if (id && !mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({ error: `Invalid ${paramName}` });
      return;
    }
    next();
  };
}
