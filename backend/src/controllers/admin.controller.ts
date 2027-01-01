import { Response } from 'express';
import { z } from 'zod';
import User from '../models/User';
import { AuthRequest } from '../middleware/auth';

/** Admin users console: find accounts, deactivate or reactivate them. */

const USER_FIELDS = 'name email username adminUser activated userVerified disabled createdAt loginSession.loggedInAt';

type AdminUserSource = {
  _id: unknown;
  name: string;
  email: string;
  username: string;
  adminUser?: boolean;
  activated?: boolean;
  userVerified?: boolean;
  disabled?: boolean;
  createdAt?: Date;
  loginSession?: { loggedInAt?: Date | null };
};

function adminUserView(user: AdminUserSource) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    username: user.username,
    adminUser: user.adminUser === true,
    activated: user.activated === true,
    userVerified: user.userVerified === true,
    disabled: user.disabled === true,
    createdAt: user.createdAt ?? null,
    lastLoginAt: user.loginSession?.loggedInAt ?? null,
  };
}

const listSchema = z.object({
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// GET /api/admin/users?q=&page=&limit=
export async function listUsers(req: AuthRequest, res: Response): Promise<void> {
  try {
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query' });
      return;
    }
    const { q, page, limit } = parsed.data;

    // The search text is matched literally — never interpreted as a pattern.
    const pattern = q ? new RegExp(escapeRegex(q), 'i') : null;
    const filter = pattern ? { $or: [{ name: pattern }, { email: pattern }, { username: pattern }] } : {};

    const [users, total] = await Promise.all([
      User.find(filter)
        .select(USER_FIELDS)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean<AdminUserSource[]>(),
      User.countDocuments(filter),
    ]);

    res.json({ users: users.map(adminUserView), total, page, limit });
  } catch (error) {
    console.error('Admin list users error:', error);
    res.status(500).json({ error: 'Failed to load users' });
  }
}

const updateSchema = z.object({ disabled: z.boolean() });

// PATCH /api/admin/users/:userId  { disabled }
export async function updateUser(req: AuthRequest, res: Response): Promise<void> {
  try {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }
    const { userId } = req.params;

    if (userId === req.user!.id) {
      res.status(403).json({ error: 'You can’t deactivate your own account.' });
      return;
    }

    const target = await User.findById(userId).select('adminUser');
    if (!target) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (target.adminUser) {
      res.status(403).json({ error: 'Admin accounts can’t be deactivated here.' });
      return;
    }

    const updated = await User.findOneAndUpdate(
      { _id: userId, adminUser: { $ne: true } },
      {
        $set: {
          disabled: parsed.data.disabled,
          // Deactivating also ends "trusted browser" status and any sign-in in flight.
          ...(parsed.data.disabled ? { trustedDevices: [], 'loginSession.mfaChallenge': null } : {}),
        },
      },
      { new: true }
    )
      .select(USER_FIELDS)
      .lean<AdminUserSource | null>();
    if (!updated) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    console.log(`[admin] ${req.user!.id} set disabled=${parsed.data.disabled} on user ${userId}`);
    res.json({ user: adminUserView(updated) });
  } catch (error) {
    console.error('Admin update user error:', error);
    res.status(500).json({ error: 'Failed to update user' });
  }
}
