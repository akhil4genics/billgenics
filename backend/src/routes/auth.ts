import { Router } from 'express';
import { rateLimiter } from '../middleware/rateLimiter';
import { requireAuth } from '../middleware/auth';
import {
  login,
  mfaEmailCode,
  mfaVerify,
  ticketLogin,
  oauthLogin,
  register,
  verifyEmail,
  verifyEmailJson,
  completeAccount,
  forgotPassword,
  resetPassword,
  getSessions,
} from '../controllers/auth.controller';

const router = Router();

// Speed bumps per client IP + path. The real limits are persisted on the account: password
// lockout, two-step code lockout, and the per-challenge cap on emailed codes.
const authLimiter = rateLimiter(10, 15 * 60 * 1000); // 10 requests per 15 minutes
const registerLimiter = rateLimiter(5, 60 * 60 * 1000); // 5 requests per hour
// Called by the frontend server, so every Google sign-in shares one IP; the signed assertion is the
// real gate and this only caps a flood.
const oauthLimiter = rateLimiter(300, 15 * 60 * 1000);
const mfaLimiter = rateLimiter(20, 15 * 60 * 1000); // resend + a few wrong codes fit comfortably

// Sign-in: /login → /mfa/email-code + /mfa/verify → /ticket.
router.post('/login', authLimiter, login);
router.post('/mfa/email-code', mfaLimiter, mfaEmailCode);
router.post('/mfa/verify', mfaLimiter, mfaVerify);
// No IP limiter: only the frontend server calls this (every sign-in arrives from its address), and
// a ticket is a signed, 60-second, single-use token — there is nothing to guess.
router.post('/ticket', ticketLogin);
router.post('/oauth', oauthLimiter, oauthLogin);
router.post('/register', registerLimiter, register);
router.get('/verify', verifyEmail);
router.post('/verify', authLimiter, verifyEmailJson);
router.post('/complete-account', authLimiter, completeAccount);
router.post('/forgot-password', authLimiter, forgotPassword);
router.post('/reset-password', authLimiter, resetPassword);
router.get('/sessions', requireAuth, getSessions);

export default router;
