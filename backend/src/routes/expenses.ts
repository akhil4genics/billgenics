import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { requireActiveAccount } from '../middleware/account';
import { exportCsv, getCategories, getGstSummary, getMerchants, getMonthly, getPriceHistory, getSummary, getUtilities } from '../controllers/expenses.controller';

const router = Router();

// Signature alone isn't enough for a 30-day token: the account must still exist and be active.
router.use(requireAuth, requireActiveAccount);

router.get('/summary', getSummary);
router.get('/categories', getCategories);
router.get('/merchants', getMerchants);
router.get('/monthly', getMonthly);
router.get('/gst', getGstSummary);
router.get('/utilities', getUtilities);
router.get('/prices', getPriceHistory);
router.get('/export', exportCsv);

export default router;
