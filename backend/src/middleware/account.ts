import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import User from '../models/User';

type AccountState = { activated?: boolean; userVerified?: boolean; disabled?: boolean };

/**
 * Account gate for everything a member does with their data (bills, events, recurring, receipts…). Must run
 * after `requireAuth`.
 *
 * An access token lives for 30 days and `requireAuth` only checks its signature, so on its own a
 * token keeps working after the account is deleted or deactivated. This re-reads the account on
 * every request: it must still exist, be activated, have a verified email and not be deactivated.
 *
 *  - 401 `ACCOUNT_NOT_FOUND`  — the account no longer exists (deleted)
 *  - 403 `ACCOUNT_DISABLED`   — deactivated by an admin
 *  - 403 `EMAIL_NOT_VERIFIED` — not activated / email not verified yet
 */
export async function requireActiveAccount(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  let user: AccountState | null;
  try {
    user = await User.findById(req.user!.id).select('activated userVerified disabled').lean<AccountState | null>();
  } catch (error) {
    console.error('Account check failed:', error);
    res.status(500).json({ error: 'Failed to verify account' });
    return;
  }

  if (!user) {
    res.status(401).json({ code: 'ACCOUNT_NOT_FOUND', error: 'This account no longer exists. Please sign in again.' });
    return;
  }
  if (user.disabled) {
    res.status(403).json({
      code: 'ACCOUNT_DISABLED',
      error: 'This account has been deactivated. Please contact support.',
    });
    return;
  }
  if (!user.activated || !user.userVerified) {
    res.status(403).json({
      code: 'EMAIL_NOT_VERIFIED',
      error: 'Please verify your email address before using BillGenics.',
    });
    return;
  }
  next();
}
