import { BRAND_FOREGROUND, BRAND_MUTED, escapeHtml, wrap } from '../emailLayout';

export const ACCOUNT_DELETED_EMAIL_SUBJECT = 'Your BillGenics account has been deleted';

/** Courtesy confirmation after self-service account deletion. */
export function generateAccountDeletedEmail(name: string): string {
  const body = `
    <tr>
      <td style="padding: 40px;">
        <h2 style="margin: 0 0 12px 0; color: ${BRAND_FOREGROUND}; font-size: 22px; font-weight: 700;">
          Your account has been deleted
        </h2>
        <p style="margin: 0 0 16px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Hi ${escapeHtml(name || 'there')}, your BillGenics account and the bills, receipts and recurring schedules in it have been removed, as you asked.
        </p>
        <p style="margin: 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          If you didn't request this, reply to this email straight away.
        </p>
      </td>
    </tr>
  `;
  return wrap(ACCOUNT_DELETED_EMAIL_SUBJECT, body);
}
