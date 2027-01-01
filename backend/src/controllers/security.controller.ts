import { Response } from 'express';
import { z } from 'zod';
import User, { IUser, MFA_SECRET_SELECT } from '../models/User';
import { AuthRequest } from '../middleware/auth';
import { base32Encode, buildOtpauthUrl, generateTotpSecret, verifyTotp } from '../lib/totp';
import { decryptSecret, encryptSecret } from '../lib/mfaCrypto';
import { sendEmailCodeFailure, sendVerifyFailure } from '../lib/mfaResponses';
import {
  PENDING_TOTP_TTL_MS,
  clearChallenge,
  emailCodesActive,
  ensureStepUpChallenge,
  getMfaStatus,
  issueBackupCodes,
  sendEmailCode,
  verifyMfaCode,
  type MfaStatus,
} from '../services/mfa.service';

/**
 * Account → Security: two-factor settings for the signed-in user. Turning a method off or
 * regenerating backup codes is "step-up" — it must be confirmed with a current second factor,
 * so a stolen session alone can't weaken the account.
 */

const TOTP_ISSUER = 'BillGenics';

const stepUpSchema = z.object({
  method: z.enum(['totp', 'email', 'backup']),
  code: z.string().trim().min(6).max(16),
});
const totpConfirmSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app'),
});
const emailMethodSchema = z.object({ enabled: z.boolean() });

const loadUser = (id: string) => User.findById(id).select(MFA_SECRET_SELECT);

/** Status after a mutation, re-read so counts (backup codes) are authoritative. */
async function freshStatus(userId: string): Promise<MfaStatus> {
  const user = await loadUser(userId);
  if (!user) throw new Error('User disappeared during security update');
  return getMfaStatus(user);
}

/**
 * Verifies the second factor for a sensitive change. On failure the response has already been
 * written (same codes as /api/auth/mfa/verify) and the caller returns. Also used by account
 * deletion (account.controller.ts) so every step-up speaks the same dialect.
 */
export async function requireStepUp(user: IUser, body: unknown, res: Response): Promise<boolean> {
  const parsed = stepUpSchema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json({ code: 'MFA_STEP_UP_REQUIRED', error: 'Confirm this change with a verification code.' });
    return false;
  }
  const challenge = await ensureStepUpChallenge(user);
  const result = await verifyMfaCode(user, 'mfa.stepUpChallenge', challenge, parsed.data.method, parsed.data.code);
  if (!result.ok) {
    sendVerifyFailure(res, result);
    return false;
  }
  await clearChallenge(user._id.toString(), 'mfa.stepUpChallenge');
  return true;
}

// GET /api/user/security
export async function getSecurity(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await loadUser(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json({ mfa: getMfaStatus(user) });
  } catch (error) {
    console.error('Get security error:', error);
    res.status(500).json({ error: 'Failed to load security settings' });
  }
}

// POST /api/user/security/totp/setup
export async function totpSetup(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await loadUser(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (user.mfa.totp) {
      res.status(409).json({
        code: 'TOTP_ALREADY_ENABLED',
        error: 'An authenticator app is already set up. Remove it first to set up a new one.',
      });
      return;
    }

    const userId = user._id.toString();
    const secret = generateTotpSecret();
    await User.updateOne(
      { _id: userId },
      { $set: { 'mfa.pendingTotp': { secretEnc: encryptSecret(secret, userId), createdAt: new Date() } } }
    );

    const secretBase32 = base32Encode(secret);
    res.json({
      secret: secretBase32,
      otpauthUrl: buildOtpauthUrl({ secretBase32, accountName: user.email, issuer: TOTP_ISSUER }),
    });
  } catch (error) {
    console.error('TOTP setup error:', error);
    res.status(500).json({ error: 'Failed to start authenticator setup' });
  }
}

// POST /api/user/security/totp/confirm  { code }
export async function totpConfirm(req: AuthRequest, res: Response): Promise<void> {
  try {
    const parsed = totpConfirmSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0].message });
      return;
    }

    const user = await loadUser(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (user.mfa.totp) {
      res.status(409).json({ code: 'TOTP_ALREADY_ENABLED', error: 'An authenticator app is already set up.' });
      return;
    }
    const pending = user.mfa.pendingTotp;
    if (!pending) {
      res.status(400).json({ code: 'TOTP_SETUP_REQUIRED', error: 'Start authenticator setup first.' });
      return;
    }
    if (new Date(pending.createdAt).getTime() + PENDING_TOTP_TTL_MS < Date.now()) {
      res.status(400).json({ code: 'TOTP_SETUP_EXPIRED', error: 'Setup timed out. Scan a new QR code to try again.' });
      return;
    }

    const userId = user._id.toString();
    // Setup is not step-up: a wrong code here charges no attempts and never locks the account.
    const step = verifyTotp(decryptSecret(pending.secretEnc, userId), parsed.data.code);
    if (step === null) {
      res.status(401).json({ code: 'MFA_INVALID_CODE', error: "That code isn't right. Check your authenticator app and try again." });
      return;
    }

    await User.updateOne(
      { _id: userId },
      {
        $set: {
          'mfa.totp': { secretEnc: pending.secretEnc, enabledAt: new Date(), lastUsedStep: step },
          'mfa.pendingTotp': null,
          // Email codes were on until now (implicitly, for an account that never touched the
          // setting); adding an app must not silently turn them off.
          'mfa.emailEnabled': emailCodesActive(user),
        },
      }
    );
    // Backup codes matter once a phone can be lost: issue the first set with the first app.
    const backupCodes = user.mfa.backupCodeHashes?.length ? undefined : await issueBackupCodes(userId);

    res.json({ mfa: await freshStatus(userId), ...(backupCodes ? { backupCodes } : {}) });
  } catch (error) {
    console.error('TOTP confirm error:', error);
    res.status(500).json({ error: 'Failed to confirm authenticator' });
  }
}

// DELETE /api/user/security/totp  { method, code }
export async function totpDisable(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await loadUser(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (!user.mfa.totp) {
      res.status(400).json({ code: 'MFA_METHOD_NOT_ENABLED', error: 'No authenticator app is set up.' });
      return;
    }
    if (!(await requireStepUp(user, req.body, res))) return;

    const userId = user._id.toString();
    // Email codes take over (emailCodesActive) — an account is never left without a method.
    await User.updateOne({ _id: userId }, { $set: { 'mfa.totp': null } });

    res.json({ mfa: await freshStatus(userId) });
  } catch (error) {
    console.error('TOTP disable error:', error);
    res.status(500).json({ error: 'Failed to remove authenticator' });
  }
}

// POST /api/user/security/email  { enabled, method?, code? }  (method/code only when disabling)
export async function setEmailMethod(req: AuthRequest, res: Response): Promise<void> {
  try {
    const parsed = emailMethodSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0].message });
      return;
    }

    const user = await loadUser(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const userId = user._id.toString();
    const status = getMfaStatus(user);

    if (parsed.data.enabled) {
      if (!user.mfa.emailEnabled) await User.updateOne({ _id: userId }, { $set: { 'mfa.emailEnabled': true } });
      res.json({ mfa: await freshStatus(userId) });
      return;
    }

    if (!status.email) {
      res.json({ mfa: status });
      return;
    }
    if (!user.mfa.totp) {
      res.status(409).json({
        code: 'MFA_LAST_METHOD',
        error: 'Two-step verification is required. Set up an authenticator app before turning off email codes.',
      });
      return;
    }
    if (!(await requireStepUp(user, req.body, res))) return;

    await User.updateOne({ _id: userId }, { $set: { 'mfa.emailEnabled': false } });

    res.json({ mfa: await freshStatus(userId) });
  } catch (error) {
    console.error('Set email MFA error:', error);
    res.status(500).json({ error: 'Failed to update email verification' });
  }
}

// POST /api/user/security/backup-codes  { method, code }
export async function regenerateBackupCodes(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await loadUser(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (!(await requireStepUp(user, req.body, res))) return;

    const userId = user._id.toString();
    const backupCodes = await issueBackupCodes(userId);
    res.json({ mfa: await freshStatus(userId), backupCodes });
  } catch (error) {
    console.error('Regenerate backup codes error:', error);
    res.status(500).json({ error: 'Failed to regenerate backup codes' });
  }
}

// POST /api/user/security/step-up/email-code
export async function stepUpEmailCode(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await loadUser(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (!emailCodesActive(user)) {
      res.status(400).json({ code: 'MFA_METHOD_NOT_ENABLED', error: 'Email verification is not enabled on this account.' });
      return;
    }

    const challenge = await ensureStepUpChallenge(user);
    const result = await sendEmailCode(user, 'mfa.stepUpChallenge', challenge, 'security');
    if (!result.ok) {
      sendEmailCodeFailure(res, result);
      return;
    }
    res.json({ sent: true, retryAfter: result.retryAfter });
  } catch (error) {
    console.error('Step-up email code error:', error);
    res.status(500).json({ error: 'Failed to send verification code' });
  }
}
