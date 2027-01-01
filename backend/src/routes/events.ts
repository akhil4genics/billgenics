import { Router } from 'express';
import { requireAuth, validateObjectId } from '../middleware/auth';
import { requireActiveAccount } from '../middleware/account';
import { perUser, rateLimiter } from '../middleware/rateLimiter';
import {
  listEvents,
  createEvent,
  getEvent,
  addExpense,
  updateExpense,
  deleteExpense,
  inviteMember,
  getBalances,
  settleBalance,
  getEventByInviteCode,
  joinEventByInviteCode,
  generateInviteLink,
  updateEventStatus,
} from '../controllers/events.controller';

const router = Router();

// Public routes (must come BEFORE the auth middleware below)
router.get('/join/:code', getEventByInviteCode);

// All routes below require authentication
// Signature alone isn't enough for a 30-day token: the account must still exist and be active.
router.use(requireAuth, requireActiveAccount);

router.post('/join/:code', joinEventByInviteCode);
router.get('/', listEvents);
router.post('/', createEvent);
router.get('/:eventId', validateObjectId('eventId'), getEvent);
router.post('/:eventId/expenses', validateObjectId('eventId'), addExpense);
router.put('/:eventId/expenses/:expenseId', validateObjectId('eventId'), updateExpense);
router.delete('/:eventId/expenses/:expenseId', validateObjectId('eventId'), deleteExpense);
// Email invites can be abused for spam: 20 an hour per account, across all of its groups (the
// default IP + path bucket would start afresh with every new group).
const inviteLimiter = rateLimiter(20, 60 * 60 * 1000, perUser('event-invite'));
router.post('/:eventId/invite', inviteLimiter, validateObjectId('eventId'), inviteMember);
router.post('/:eventId/invite-link', validateObjectId('eventId'), generateInviteLink);
router.get('/:eventId/balances', validateObjectId('eventId'), getBalances);
router.post('/:eventId/settle', validateObjectId('eventId'), settleBalance);
router.patch('/:eventId/status', validateObjectId('eventId'), updateEventStatus);

export default router;
