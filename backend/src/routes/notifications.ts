import { Router } from 'express';
import { requireAuth, validateObjectId } from '../middleware/auth';
import { requireActiveAccount } from '../middleware/account';
import {
  listNotifications,
  markAsRead,
  markAllAsRead,
} from '../controllers/notifications.controller';

const router = Router();

// Signature alone isn't enough for a 30-day token: the account must still exist and be active.
router.use(requireAuth, requireActiveAccount);

router.get('/', listNotifications);
router.patch('/:notificationId/read', validateObjectId('notificationId'), markAsRead);
router.patch('/read-all', markAllAsRead);

export default router;
