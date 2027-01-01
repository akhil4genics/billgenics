import { Router } from 'express';
import { requireAdmin, requireAuth, validateObjectId } from '../middleware/auth';
import { listUsers, updateUser } from '../controllers/admin.controller';

const router = Router();

// The admin flag is re-read from the database on every request (requireAdmin).
router.use(requireAuth, requireAdmin);

router.get('/users', listUsers);
router.patch('/users/:userId', validateObjectId('userId'), updateUser);

export default router;
