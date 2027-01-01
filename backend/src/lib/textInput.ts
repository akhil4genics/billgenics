import { z } from 'zod';
import { unsafeTextReason } from '../shared/safeText';

/**
 * Add the "display text" rules to a zod string: no links / web addresses, no HTML, no control
 * characters (`shared/safeText.ts`). Use on every user-written field that other people see or that
 * ends up in an email — names, titles, descriptions.
 *
 *   name: plainText(z.string().trim().min(1).max(120))
 */
export function plainText<T extends z.ZodString>(schema: T, options: { multiline?: boolean } = {}) {
  return schema.superRefine((value, ctx) => {
    const reason = unsafeTextReason(value, options);
    if (reason) ctx.addIssue({ code: 'custom', message: reason });
  });
}
