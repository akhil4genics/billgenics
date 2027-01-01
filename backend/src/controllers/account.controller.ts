import { Response } from 'express';
import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { z } from 'zod';
import User, { MFA_SECRET_SELECT } from '../models/User';
import Bill from '../models/Bill';
import Event, { EMemberStatus } from '../models/Event';
import Expense from '../models/Expense';
import MerchantProfile from '../models/MerchantProfile';
import Notification from '../models/Notification';
import ReceiptDocument from '../models/ReceiptDocument';
import ReceiptUsage from '../models/ReceiptUsage';
import RecurringBill from '../models/RecurringBill';
import { AuthRequest } from '../middleware/auth';
import { sendEmail } from '../lib/email';
import { ACCOUNT_DELETED_EMAIL_SUBJECT, generateAccountDeletedEmail } from '../lib/emailTemplates/account';
import { getPipelineDeps } from '../lib/receipts/deps';
import { deleteS3Object } from '../lib/s3';
import { requireStepUp } from './security.controller';

const passwordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required').max(200),
  newPassword: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(200, 'Password is too long')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
});

/**
 * POST /api/user/password  { currentPassword, newPassword }
 *
 * Re-authenticates with the current password. Like a reset, a new password ends every "trusted
 * browser": whoever knew the old one must pass two-step verification again.
 */
export async function changePassword(req: AuthRequest, res: Response): Promise<void> {
  try {
    const validation = passwordSchema.safeParse(req.body);
    if (!validation.success) {
      res.status(400).json({ error: validation.error.issues[0].message });
      return;
    }
    const { currentPassword, newPassword } = validation.data;

    const user = await User.findById(req.user!.id).select('password');
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    if (!(await bcrypt.compare(currentPassword, user.password))) {
      res.status(400).json({ error: 'Current password is incorrect' });
      return;
    }
    if (await bcrypt.compare(newPassword, user.password)) {
      res.status(400).json({ error: 'New password must be different from your current password' });
      return;
    }

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          password: await bcrypt.hash(newPassword, 12),
          trustedDevices: [],
          'loginSession.passwordResetCode': null,
          'loginSession.passwordResetCodeExpiresAt': null,
        },
      }
    );

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Failed to update password' });
  }
}

/** Runs `task` over `items`, a few at a time; failures are counted, never thrown. */
async function eachLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<number> {
  let failed = 0;
  for (let i = 0; i < items.length; i += limit) {
    const results = await Promise.allSettled(items.slice(i, i + limit).map(task));
    failed += results.filter((r) => r.status === 'rejected').length;
  }
  return failed;
}

/**
 * What a departed member's entry in a shared group becomes. The group's expenses and splits refer
 * to members by id, so the id stays (an opaque value once the account is gone) while the name and
 * email — the personal data — are replaced.
 */
function anonymisedMember(userId: Types.ObjectId) {
  return { name: 'Deleted user', email: `deleted-${userId.toString()}@deleted.invalid` };
}

/**
 * DELETE /api/user  { method, code }
 *
 * Self-service account deletion. The caller re-authenticates with a current two-step code
 * (emailed, authenticator or backup — every account has at least email codes), so a stolen session
 * alone can't erase an account.
 *
 * Removed: the user's bills, recurring schedules, scanned documents, merchant profiles, usage
 * counters and notifications, and the files behind them in S3. Groups nobody else has joined are
 * deleted with their expenses. A group shared with other people is *their* ledger too, so it
 * stays: the member entry is anonymised and, if the user created it, it passes to another member.
 * The user record goes last — a failure before that leaves an account that can simply retry.
 */
export async function deleteAccount(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await User.findById(req.user!.id).select(MFA_SECRET_SELECT);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (user.adminUser) {
      res.status(403).json({
        code: 'ADMIN_ACCOUNT',
        error: 'Admin accounts can’t be deleted from here. Remove the admin flag first.',
      });
      return;
    }

    if (!(await requireStepUp(user, req.body, res))) return;

    const userId = user._id as Types.ObjectId;

    // 1. Files. Keys come from the user's own records, so nothing outside the account is touched.
    const [bills, documents] = await Promise.all([
      Bill.find({ userId }).select('receiptImageKey attachments.key').lean(),
      ReceiptDocument.find({ userId }).select('source.key').lean(),
    ]);
    const billKeys = bills.flatMap((b) => [b.receiptImageKey, ...(b.attachments ?? []).map((a) => a.key)]).filter((k): k is string => !!k);
    const documentKeys = documents.map((d) => d.source?.key).filter((k): k is string => !!k);
    const { storage } = getPipelineDeps();
    const failedFiles =
      (await eachLimited(billKeys, 10, (key) => deleteS3Object(key))) +
      (await eachLimited(documentKeys, 10, (key) => storage.delete(key)));
    if (failedFiles > 0) {
      // Leave the records that point at the files, so a retry can finish the job.
      console.error(`[account] ${failedFiles} file(s) could not be deleted for user ${userId.toString()}`);
      res.status(500).json({ error: 'We couldn’t remove all of your files. Please try again.' });
      return;
    }

    // 2. Private data.
    await Promise.all([
      Bill.deleteMany({ userId }),
      RecurringBill.deleteMany({ userId }),
      ReceiptDocument.deleteMany({ userId }),
      MerchantProfile.deleteMany({ userId }),
      ReceiptUsage.deleteMany({ userId }),
      Notification.deleteMany({ userId }),
      Notification.updateMany({ relatedUserId: userId }, { $set: { relatedUserId: null } }),
    ]);

    // 3. Groups.
    const events = await Event.find({ $or: [{ createdBy: userId }, { 'members.userId': userId }] }).select('createdBy members');
    for (const event of events) {
      const others = event.members.filter(
        (m) => m.userId && m.userId.toString() !== userId.toString() && m.status === EMemberStatus.ACTIVE
      );
      if (others.length === 0) {
        await Expense.deleteMany({ eventId: event._id });
        await Event.deleteOne({ _id: event._id });
        continue;
      }
      await Event.updateOne(
        { _id: event._id },
        {
          $set: {
            'members.$[me].name': anonymisedMember(userId).name,
            'members.$[me].email': anonymisedMember(userId).email,
            ...(event.createdBy.toString() === userId.toString() ? { createdBy: others[0].userId } : {}),
          },
        },
        { arrayFilters: [{ 'me.userId': userId }] }
      );
    }

    // 4. The account itself.
    await User.deleteOne({ _id: userId });

    // Confirmation is a courtesy: the account is gone whether or not the mail goes out.
    try {
      await sendEmail({
        to: user.email,
        subject: ACCOUNT_DELETED_EMAIL_SUBJECT,
        html: generateAccountDeletedEmail(user.firstName || user.name),
      });
    } catch (error) {
      console.warn('[account] deletion email failed:', error);
    }

    res.json({ deleted: true });
  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({ error: 'Failed to delete account' });
  }
}
