import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import User, { ELoginActivityStatus, MFA_SECRET_SELECT } from '../models/User';
import { sendEmail, generateVerificationEmail, generatePasswordResetEmail } from '../lib/email';
import { AuthRequest } from '../middleware/auth';
import {
  LOCKOUT_DURATION_MS,
  extractRequestContext,
  lockRetryAfter,
  recordActivity,
  registerFailedAttempt,
  registerPasswordSuccess,
} from '../lib/loginSecurity';
import { sendEmailCodeFailure, sendMfaLocked, sendVerifyFailure } from '../lib/mfaResponses';
import {
  clearChallenge,
  consumeLoginTicket,
  findTrustedDevice,
  issueLoginTicket,
  loadLoginChallenge,
  mfaLockRetryAfter,
  publicUser,
  sendEmailCode,
  startLoginChallenge,
  touchTrustedDevice,
  trustDevice,
  verifyMfaCode,
  type LoadChallengeError,
} from '../services/mfa.service';
import { plainText } from '../lib/textInput';
import { unsafeTextReason } from '../shared/safeText';

const ACCOUNT_DISABLED = {
  code: 'account_disabled',
  error: 'This account has been deactivated. Please contact support.',
};

const INVALID_CREDENTIALS = { error: 'Invalid email or password' };

/** FRONTEND_URL may list several origins (CORS allowlist); links in emails use the first. */
function primaryFrontendUrl(): string {
  return (process.env.FRONTEND_URL || 'http://localhost:3000').split(',')[0].trim().replace(/\/+$/, '');
}

/** A real bcrypt hash of a random value: gives an unknown email the same work as a wrong password. */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);

function sendPasswordLocked(res: Response, retryAfter: number): void {
  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  res.set('Retry-After', String(retryAfter));
  res.status(423).json({
    code: 'ACCOUNT_LOCKED',
    error: `Too many failed attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
    retryAfter,
  });
}

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(200),
  deviceToken: z.string().max(200).optional(),
});

/**
 * POST /api/auth/login — step one of sign-in.
 *
 * Two-step verification is mandatory: only a browser holding a trusted-device token gets
 * `{ ticket }` (which the frontend server redeems once at /ticket) straight after the password.
 * Every other browser gets `{ mfaRequired: true, challengeToken, ... }` for /mfa/email-code +
 * /mfa/verify, which end in the same ticket.
 *
 * Before any of that: five wrong passwords lock the account for 15 minutes (423), and every
 * outcome is written to the account's sign-in activity log.
 */
export async function login(req: Request, res: Response): Promise<void> {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }
    const { email, password, deviceToken } = parsed.data;
    const ctx = extractRequestContext(req);

    const user = await User.findOne({ email: email.toLowerCase() }).select(MFA_SECRET_SELECT);

    if (!user) {
      // Same work as a wrong password, so response time doesn't reveal which emails have accounts.
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      res.status(401).json(INVALID_CREDENTIALS);
      return;
    }
    const userId = user._id.toString();

    // Checked before the password: while locked, not even the right password gets an answer.
    const lockedFor = lockRetryAfter(user);
    if (lockedFor > 0) {
      await recordActivity(userId, ELoginActivityStatus.LOCKED, ctx);
      sendPasswordLocked(res, lockedFor);
      return;
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      const { locked } = await registerFailedAttempt(userId, ctx);
      if (locked) sendPasswordLocked(res, LOCKOUT_DURATION_MS / 1000);
      else res.status(401).json(INVALID_CREDENTIALS);
      return;
    }

    // Account state is only revealed to someone who knows the password.
    if (!user.activated) {
      res.status(403).json({
        code: 'email_unverified',
        error: 'Please verify your email before logging in. Check your inbox for the verification link.',
      });
      return;
    }
    if (user.disabled) {
      res.status(403).json(ACCOUNT_DISABLED);
      return;
    }

    const device = findTrustedDevice(user, deviceToken);
    if (device) {
      await registerPasswordSuccess(userId, ELoginActivityStatus.SUCCESS, ctx);
      void touchTrustedDevice(userId, device.tokenHash);
      res.json({ ticket: issueLoginTicket(userId) });
      return;
    }

    const mfaLockedFor = mfaLockRetryAfter(user);
    if (mfaLockedFor > 0) {
      await registerPasswordSuccess(userId, ELoginActivityStatus.LOCKED, ctx);
      sendMfaLocked(res, mfaLockedFor);
      return;
    }

    await registerPasswordSuccess(userId, ELoginActivityStatus.CHALLENGED, ctx);
    const { challengeToken, methods, emailHint, challenge } = await startLoginChallenge(user);
    // Email-only accounts get their code without an extra round-trip; authenticator users ask
    // for one explicitly via /mfa/email-code if they want it.
    const emailCodeSent =
      !methods.includes('totp') && (await sendEmailCode(user, 'loginSession.mfaChallenge', challenge, 'signin')).ok;

    res.json({
      mfaRequired: true,
      challengeToken,
      methods,
      emailHint,
      emailCodeSent,
      deviceTokenRejected: !!deviceToken,
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
}

function sendChallengeFailure(res: Response, error: LoadChallengeError): void {
  switch (error) {
    case 'MFA_CHALLENGE_EXPIRED':
      res.status(401).json({ code: error, error: 'This sign-in attempt has expired. Please sign in again.' });
      return;
    case 'account_disabled':
      res.status(403).json(ACCOUNT_DISABLED);
      return;
  }
}

const challengeTokenSchema = z.string().min(20).max(2048);

const mfaEmailCodeSchema = z.object({ challengeToken: challengeTokenSchema });

// POST /api/auth/mfa/email-code  { challengeToken }
export async function mfaEmailCode(req: Request, res: Response): Promise<void> {
  try {
    const parsed = mfaEmailCodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }

    const loaded = await loadLoginChallenge(parsed.data.challengeToken);
    if ('error' in loaded) {
      sendChallengeFailure(res, loaded.error);
      return;
    }

    const result = await sendEmailCode(loaded.user, 'loginSession.mfaChallenge', loaded.challenge, 'signin');
    if (!result.ok) {
      sendEmailCodeFailure(res, result);
      return;
    }
    res.json({ sent: true, retryAfter: result.retryAfter });
  } catch (error) {
    console.error('MFA email code error:', error);
    res.status(500).json({ error: 'Failed to send verification code' });
  }
}

const mfaVerifySchema = z.object({
  challengeToken: challengeTokenSchema,
  method: z.enum(['totp', 'email', 'backup']),
  code: z.string().trim().min(6).max(16),
  rememberDevice: z.boolean().optional(),
});

// POST /api/auth/mfa/verify  { challengeToken, method, code, rememberDevice? }
export async function mfaVerify(req: Request, res: Response): Promise<void> {
  try {
    const parsed = mfaVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }
    const { challengeToken, method, code, rememberDevice } = parsed.data;
    const ctx = extractRequestContext(req);

    const loaded = await loadLoginChallenge(challengeToken);
    if ('error' in loaded) {
      sendChallengeFailure(res, loaded.error);
      return;
    }
    const { user, challenge } = loaded;
    const userId = user._id.toString();

    const result = await verifyMfaCode(user, 'loginSession.mfaChallenge', challenge, method, code);
    if (!result.ok) {
      // A request that was never a real guess (method not enabled, no live email code) isn't logged.
      if (result.code === 'MFA_INVALID_CODE' || result.code === 'MFA_LOCKED') {
        await recordActivity(
          userId,
          result.code === 'MFA_LOCKED' ? ELoginActivityStatus.LOCKED : ELoginActivityStatus.CHALLENGE_FAILED,
          ctx
        );
      }
      sendVerifyFailure(res, result);
      return;
    }

    const deviceToken = rememberDevice ? await trustDevice(userId) : undefined;
    await clearChallenge(userId, 'loginSession.mfaChallenge');
    await recordActivity(userId, ELoginActivityStatus.CHALLENGE_PASSED, ctx);

    res.json({
      ticket: issueLoginTicket(userId),
      ...(deviceToken ? { deviceToken } : {}),
      ...(result.backupCodesRemaining !== undefined ? { backupCodesRemaining: result.backupCodesRemaining } : {}),
    });
  } catch (error) {
    console.error('MFA verify error:', error);
    res.status(500).json({ error: 'Failed to verify code' });
  }
}

const ticketSchema = z.object({ ticket: z.string().min(20).max(2048) });

// POST /api/auth/ticket  { ticket }
// Server-to-server: the frontend's NextAuth `authorize` swaps the single-use ticket for the user.
export async function ticketLogin(req: Request, res: Response): Promise<void> {
  try {
    const parsed = ticketSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }

    const user = await consumeLoginTicket(parsed.data.ticket);
    if (!user) {
      res.status(401).json({ code: 'TICKET_INVALID', error: 'Invalid or expired ticket' });
      return;
    }
    if (user.disabled || !user.activated) {
      res.status(403).json(ACCOUNT_DISABLED);
      return;
    }

    res.json(publicUser(user));
  } catch (error) {
    console.error('Ticket login error:', error);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
}

const oauthBodySchema = z.object({ assertion: z.string().min(10).max(4096) });

const oauthAssertionSchema = z.object({
  // Distinguishes this assertion from the long-lived access tokens signed with the same shared
  // secret (those carry { id, email } and no purpose claim).
  purpose: z.literal('google-oauth'),
  email: z.string().email(),
  firstName: z.string().max(300).nullish(),
  lastName: z.string().max(300).nullish(),
  name: z.string().max(300).nullish(),
});

async function generateUniqueUsername(emailLower: string): Promise<string> {
  const prefix = emailLower.split('@')[0].replace(/[^a-z0-9_]/g, '').slice(0, 20) || 'user';
  for (let i = 0; i < 5; i++) {
    const candidate = `${prefix}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 30);
    if (!(await User.exists({ username: candidate }))) return candidate;
  }
  return `user_${crypto.randomBytes(6).toString('hex')}`;
}

async function createGoogleUser(
  emailLower: string,
  profile: { firstName?: string | null; lastName?: string | null; name?: string | null }
) {
  // A Google display name is whatever its owner typed, and it later appears in invite emails. One
  // carrying a link or markup is dropped rather than failing the sign-in.
  const clean = (value?: string | null) => (value && !unsafeTextReason(value.trim()) ? value.trim() : '');
  const fullName = clean(profile.name);
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const firstName = (clean(profile.firstName) || nameParts[0] || 'New').slice(0, 50);
  const lastName = (clean(profile.lastName) || nameParts.slice(1).join(' ') || 'User').slice(0, 50);
  // Google accounts have no usable password; an unguessable hash satisfies the required field
  // without enabling password sign-in. "Forgot password" sets a real one.
  const password = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
  const doc = {
    firstName,
    lastName,
    email: emailLower,
    password,
    name: (fullName || `${firstName} ${lastName}`).slice(0, 120),
    // Google has verified the address, which is all email verification proves.
    activated: true,
    userVerified: true,
  };
  try {
    return await User.create({ ...doc, username: await generateUniqueUsername(emailLower) });
  } catch {
    // Duplicate key: a concurrent first sign-in already created this email, or the generated
    // username collided. Refetch, then retry once with a random username.
    const existing = await User.findOne({ email: emailLower });
    if (existing) return existing;
    return User.create({ ...doc, username: `user_${crypto.randomBytes(6).toString('hex')}` });
  }
}

// POST /api/auth/oauth  { assertion }
// Server-to-server call from the frontend's NextAuth signIn callback after Google has
// authenticated the user. The assertion is a 60-second JWT signed with the shared AUTH_SECRET, so
// only the frontend server can mint it. Google sign-ins skip BillGenics' own two-step check:
// Google runs its own.
export async function oauthLogin(req: Request, res: Response): Promise<void> {
  try {
    const body = oauthBodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Assertion is required' });
      return;
    }

    let payload: unknown;
    try {
      payload = jwt.verify(body.data.assertion, process.env.AUTH_SECRET as string, { algorithms: ['HS256'] });
    } catch {
      res.status(401).json({ error: 'Invalid or expired assertion' });
      return;
    }
    const parsed = oauthAssertionSchema.safeParse(payload);
    if (!parsed.success) {
      res.status(401).json({ error: 'Invalid or expired assertion' });
      return;
    }

    const emailLower = parsed.data.email.toLowerCase();
    const ctx = extractRequestContext(req);
    let user = await User.findOne({ email: emailLower });
    if (!user) user = await createGoogleUser(emailLower, parsed.data);

    if (user.disabled) {
      await recordActivity(user._id.toString(), ELoginActivityStatus.FAILURE, ctx);
      res.status(403).json(ACCOUNT_DISABLED);
      return;
    }

    // Google has verified this email, so a pending sign-up verification (or an invited account
    // that was never completed) is settled here.
    if (!user.activated || !user.userVerified) {
      user.activated = true;
      user.userVerified = true;
      user.loginSession.registrationCode = null;
      user.loginSession.registrationCodeExpiresAt = null;
    }
    user.loginSession.loggedInAt = new Date();
    user.loginSession.loginSessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await user.save();
    await recordActivity(user._id.toString(), ELoginActivityStatus.SUCCESS, ctx);

    res.json(publicUser(user));
  } catch (error) {
    console.error('OAuth login error:', (error as Error).name);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
}

// GET /api/auth/sessions
// Returns the user's recent sign-in activity (latest first). Auth required.
export async function getSessions(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await User.findById(req.user!.id).select('loginSecurity.recentActivity').lean();
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const activity = (user.loginSecurity?.recentActivity || [])
      .slice()
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    res.json({ success: true, data: { recentActivity: activity } });
  } catch (error) {
    console.error('Get sessions error:', error);
    res.status(500).json({ error: 'Failed to load sessions' });
  }
}

const passwordRule = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(200, 'Password is too long')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one number');

const registerSchema = z.object({
  firstName: plainText(z.string().trim().min(1, 'First name is required').max(50)),
  lastName: plainText(z.string().trim().min(1, 'Last name is required').max(50)),
  username: z
    .string()
    .min(3, 'Username must be at least 3 characters')
    .max(30)
    .regex(/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers, and underscores'),
  email: z.string().email('Invalid email address').max(254),
  password: passwordRule,
});

// POST /api/auth/register
export async function register(req: Request, res: Response): Promise<void> {
  try {
    const validatedData = registerSchema.parse(req.body);

    const existingUser = await User.findOne({
      $or: [
        { email: validatedData.email.toLowerCase() },
        { username: validatedData.username.toLowerCase() },
      ],
    });

    if (existingUser) {
      if (existingUser.email === validatedData.email.toLowerCase()) {
        res.status(400).json({ error: 'An account with this email already exists' });
        return;
      }
      res.status(400).json({ error: 'Username is already taken' });
      return;
    }

    const hashedPassword = await bcrypt.hash(validatedData.password, 12);
    const verificationCode = crypto.randomBytes(32).toString('hex');
    const verificationExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const newUser = await User.create({
      firstName: validatedData.firstName,
      lastName: validatedData.lastName,
      username: validatedData.username.toLowerCase(),
      email: validatedData.email.toLowerCase(),
      password: hashedPassword,
      name: `${validatedData.firstName} ${validatedData.lastName}`,
      activated: false,
      userVerified: false,
      loginSession: {
        registrationCode: verificationCode,
        registrationCodeExpiresAt: verificationExpiry,
      },
    });

    const frontendUrl = primaryFrontendUrl();
    const verificationLink = `${frontendUrl}/verify-email?code=${verificationCode}&email=${encodeURIComponent(validatedData.email)}`;

    const emailHtml = generateVerificationEmail(validatedData.firstName, verificationLink, 24);
    await sendEmail({
      to: validatedData.email,
      subject: 'Verify Your Email - BillGenics',
      html: emailHtml,
    });

    res.status(201).json({
      success: true,
      message: 'Registration successful! Please check your email to verify your account.',
      userId: newUser._id,
    });
  } catch (error) {
    console.error('Registration error:', error);

    if (error instanceof z.ZodError) {
      res.status(400).json({
        error: 'Validation error',
        details: error.issues.map((err) => ({
          field: err.path.join('.'),
          message: err.message,
        })),
      });
      return;
    }

    res.status(500).json({ error: 'An error occurred during registration. Please try again.' });
  }
}

type VerifyOutcome =
  | { status: 'verified' }
  | { status: 'invalid' }
  | { status: 'expired' };

async function performEmailVerification(
  rawCode: unknown,
  rawEmail: unknown
): Promise<VerifyOutcome> {
  const code = typeof rawCode === 'string' ? rawCode : '';
  const email = typeof rawEmail === 'string' ? rawEmail : '';
  if (!code || !email) return { status: 'invalid' };

  const user = await User.findOne({
    email: email.toLowerCase(),
    'loginSession.registrationCode': code,
  });
  if (!user) return { status: 'invalid' };

  if (
    user.loginSession.registrationCodeExpiresAt &&
    new Date() > new Date(user.loginSession.registrationCodeExpiresAt)
  ) {
    return { status: 'expired' };
  }

  user.activated = true;
  user.userVerified = true;
  user.loginSession.registrationCode = null;
  user.loginSession.registrationCodeExpiresAt = null;
  await user.save();

  return { status: 'verified' };
}

/**
 * Legacy GET — kept so verification emails already in user inboxes (which
 * pointed at the backend) continue to work. Redirects through the frontend.
 */
export async function verifyEmail(req: Request, res: Response): Promise<void> {
  const frontendUrl = primaryFrontendUrl();
  try {
    const { code, email } = req.query as { code?: string; email?: string };
    const outcome = await performEmailVerification(code, email);
    switch (outcome.status) {
      case 'verified':
        res.redirect(`${frontendUrl}/signin?verified=true`);
        return;
      case 'expired':
        res.redirect(`${frontendUrl}/signin?error=expired_verification`);
        return;
      case 'invalid':
        res.redirect(`${frontendUrl}/signin?error=invalid_verification`);
        return;
    }
  } catch (error) {
    console.error('Verification error:', error);
    res.redirect(`${frontendUrl}/signin?error=verification_failed`);
  }
}

/**
 * JSON POST — used by the frontend `/verify-email` page so the link in the
 * verification email can point at the frontend directly.
 */
export async function verifyEmailJson(req: Request, res: Response): Promise<void> {
  try {
    const { code, email } = (req.body ?? {}) as { code?: unknown; email?: unknown };
    const outcome = await performEmailVerification(code, email);
    switch (outcome.status) {
      case 'verified':
        res.json({ success: true });
        return;
      case 'expired':
        res.status(400).json({ error: 'expired', message: 'Verification link has expired.' });
        return;
      case 'invalid':
        res.status(400).json({ error: 'invalid', message: 'Invalid verification link.' });
        return;
    }
  } catch (error) {
    console.error('Verification error:', error);
    res.status(500).json({ error: 'failed', message: 'Verification failed. Please try again later.' });
  }
}

const completeAccountSchema = z.object({
  email: z.string().email('Invalid email address').max(254),
  code: z.string().min(1, 'Invitation code is required').max(200),
  firstName: plainText(z.string().trim().min(1, 'First name is required').max(50)),
  lastName: plainText(z.string().trim().min(1, 'Last name is required').max(50)),
  password: passwordRule,
});

// POST /api/auth/complete-account
export async function completeAccount(req: Request, res: Response): Promise<void> {
  try {
    const validation = completeAccountSchema.safeParse(req.body);
    if (!validation.success) {
      res.status(400).json({ error: validation.error.issues[0].message });
      return;
    }

    const { email, code, firstName, lastName, password } = validation.data;
    const emailLower = email.toLowerCase();

    const user = await User.findOne({ email: emailLower });

    if (!user) {
      res.status(400).json({
        error: 'Invalid invitation link. Please contact the person who invited you.',
      });
      return;
    }

    if (user.activated) {
      res.status(400).json({ error: 'This account is already active. Please sign in instead.' });
      return;
    }

    if (!user.loginSession?.registrationCode || user.loginSession.registrationCode !== code) {
      res.status(400).json({ error: 'Invalid invitation code. Please use the link from your email.' });
      return;
    }

    if (
      user.loginSession.registrationCodeExpiresAt &&
      new Date() > new Date(user.loginSession.registrationCodeExpiresAt)
    ) {
      res.status(400).json({
        error: 'Invitation link has expired. Please ask the person who invited you to send a new invitation.',
      });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    user.firstName = firstName;
    user.lastName = lastName;
    user.name = `${firstName} ${lastName}`;
    user.password = hashedPassword;
    user.activated = true;
    user.userVerified = true;
    user.loginSession.registrationCode = null;
    user.loginSession.registrationCodeExpiresAt = null;

    await user.save();

    res.json({ success: true, message: 'Account setup complete! You can now sign in.' });
  } catch (error) {
    console.error('Complete account error:', error);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
}

const forgotPasswordSchema = z.object({ email: z.string().email().max(254) });

// POST /api/auth/forgot-password
export async function forgotPassword(req: Request, res: Response): Promise<void> {
  const sent = { message: 'If an account exists with this email, you will receive a password reset link.' };
  try {
    const parsed = forgotPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Email is required' });
      return;
    }

    const user = await User.findOne({ email: parsed.data.email.toLowerCase() });
    if (!user) {
      res.json(sent);
      return;
    }

    const resetCode = crypto.randomBytes(32).toString('hex');
    const resetExpiry = new Date(Date.now() + 60 * 60 * 1000);

    user.loginSession.passwordResetCode = resetCode;
    user.loginSession.passwordResetCodeExpiresAt = resetExpiry;
    await user.save();

    const frontendUrl = primaryFrontendUrl();
    const resetUrl = `${frontendUrl}/reset-password?code=${resetCode}&email=${encodeURIComponent(user.email)}`;

    await sendEmail({
      to: user.email,
      subject: 'Reset Your BillGenics Password',
      html: generatePasswordResetEmail(user.name || user.email, resetUrl),
    });

    res.json(sent);
  } catch (error) {
    console.error('Password reset request error:', error);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
}

const resetPasswordSchema = z.object({
  email: z.string().email().max(254),
  code: z.string().min(1).max(200),
  password: passwordRule,
});

// POST /api/auth/reset-password
export async function resetPassword(req: Request, res: Response): Promise<void> {
  try {
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      res.status(400).json({ error: issue.path[0] === 'password' ? issue.message : 'Missing required fields' });
      return;
    }
    const { email, code, password } = parsed.data;

    const user = await User.findOne({
      email: email.toLowerCase(),
      'loginSession.passwordResetCode': code,
    });

    if (!user) {
      res.status(400).json({ error: 'Invalid or expired reset link. Please request a new one.' });
      return;
    }

    if (
      !user.loginSession.passwordResetCodeExpiresAt ||
      new Date() > new Date(user.loginSession.passwordResetCodeExpiresAt)
    ) {
      res.status(400).json({ error: 'Reset link has expired. Please request a new one.' });
      return;
    }

    user.password = await bcrypt.hash(password, 12);
    user.loginSession.passwordResetCode = null;
    user.loginSession.passwordResetCodeExpiresAt = null;
    // A reset usually means the old password leaked: browsers that could skip the second factor
    // and any half-finished sign-in stop being trusted along with it. The password lockout is
    // lifted, since its owner has just proved control of the mailbox.
    user.trustedDevices = [];
    user.loginSession.mfaChallenge = null;
    user.loginSecurity.failedLoginAttempts = 0;
    user.loginSecurity.lockedUntil = null;
    await user.save();

    res.json({ message: 'Password reset successful' });
  } catch (error) {
    console.error('Password reset error:', error);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
}
