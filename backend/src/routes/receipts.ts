import { Router } from 'express';
import { requireAuth, validateObjectId } from '../middleware/auth';
import { requireActiveAccount } from '../middleware/account';
import { rateLimiter } from '../middleware/rateLimiter';
import {
  confirmDocument,
  confirmUpload,
  createUploadUrl,
  deleteDocument,
  getDocument,
  getDocumentStatus,
  listDocuments,
  reprocessDocument,
  updateDocument,
} from '../controllers/receipts.controller';

const router = Router();

// Signature alone isn't enough for a 30-day token: the account must still exist and be active.
router.use(requireAuth, requireActiveAccount);

// Each upload can lead to a paid model call; the monthly quota is the real cap, these stop bursts.
const uploadLimiter = rateLimiter(60, 60 * 60 * 1000);
const reprocessLimiter = rateLimiter(20, 60 * 60 * 1000);
const id = validateObjectId('documentId');

router.post('/upload-url', uploadLimiter, createUploadUrl);
router.post('/', uploadLimiter, confirmUpload);
router.get('/', listDocuments);
router.get('/:documentId', id, getDocument);
router.get('/:documentId/status', id, getDocumentStatus);
router.patch('/:documentId', id, updateDocument);
router.post('/:documentId/confirm', id, confirmDocument);
router.post('/:documentId/reprocess', id, reprocessLimiter, reprocessDocument);
router.delete('/:documentId', id, deleteDocument);

export default router;
