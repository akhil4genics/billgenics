import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { perUser, rateLimiter } from '../middleware/rateLimiter';
import { changePassword, deleteAccount } from '../controllers/account.controller';
import {
  getSecurity,
  totpSetup,
  totpConfirm,
  totpDisable,
  setEmailMethod,
  regenerateBackupCodes,
  stepUpEmailCode,
} from '../controllers/security.controller';

const router = Router();

router.use(requireAuth);

// Password changes re-check the current password (bcrypt), so guesses are limited per account.
router.post('/password', rateLimiter(10, 15 * 60 * 1000, perUser('change-password')), changePassword);
// Self-service account deletion, confirmed with a current two-step code.
router.delete('/', rateLimiter(5, 15 * 60 * 1000, perUser('delete-account')), deleteAccount);

// Two-step verification settings. Sensitive changes are confirmed with a second factor inside the
// controllers (step-up); these limiters are only a speed bump on top of the persisted attempt
// counter and lockout.
const stepUpLimiter = rateLimiter(10, 15 * 60 * 1000, perUser('security-step-up'));
router.get('/security', getSecurity);
router.post('/security/totp/setup', stepUpLimiter, totpSetup);
router.post('/security/totp/confirm', stepUpLimiter, totpConfirm);
router.delete('/security/totp', stepUpLimiter, totpDisable);
router.post('/security/email', stepUpLimiter, setEmailMethod);
router.post('/security/backup-codes', stepUpLimiter, regenerateBackupCodes);
router.post('/security/step-up/email-code', rateLimiter(5, 60_000, perUser('security-email-code')), stepUpEmailCode);

export default router;
