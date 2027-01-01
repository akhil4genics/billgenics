import { Express } from 'express';
import authRoutes from './auth';
import billRoutes from './bills';
import eventRoutes from './events';
import notificationRoutes from './notifications';
import blogRoutes from './blogs';
import recurringRoutes from './recurring';
import receiptRoutes from './receipts';
import expenseRoutes from './expenses';
import userRoutes from './user';
import adminRoutes from './admin';
import { requireAuth } from '../middleware/auth';
import { requireActiveAccount } from '../middleware/account';
import { getProcessingUsage } from '../controllers/receipts.controller';

export function registerRoutes(app: Express): void {
  app.use('/api/auth', authRoutes);
  app.use('/api/bills', billRoutes);
  app.use('/api/events', eventRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/blogs', blogRoutes);
  app.use('/api/recurring', recurringRoutes);
  app.use('/api/receipts', receiptRoutes);
  app.use('/api/expenses', expenseRoutes);
  app.use('/api/user', userRoutes);
  app.use('/api/admin', adminRoutes);
  app.get('/api/usage/receipt-processing', requireAuth, requireActiveAccount, getProcessingUsage);
}
