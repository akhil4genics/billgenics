import { BRAND_BORDER, BRAND_FOREGROUND, BRAND_MUTED, BRAND_SOFT_BG, escapeHtml, wrap } from '../emailLayout';

export const MFA_CODE_EMAIL_SUBJECT = 'Your BillGenics verification code';

/**
 * One-time email code, for finishing a sign-in or confirming a security change (step-up).
 * `name` is user-supplied and escaped. Nothing about the request (IP, user agent) is echoed:
 * those are attacker-controlled strings.
 */
export function generateMfaCodeEmail(
  name: string,
  code: string,
  expiresInMinutes: number = 10,
  purpose: 'signin' | 'security' = 'signin'
): string {
  const heading = purpose === 'signin' ? 'Your sign-in code' : 'Confirm your security change';
  const action =
    purpose === 'signin'
      ? 'Enter this code to finish signing in to BillGenics.'
      : 'Enter this code to confirm a security change to your BillGenics account.';

  const body = `
    <tr>
      <td style="padding: 40px;">
        <h2 style="margin: 0 0 12px 0; color: ${BRAND_FOREGROUND}; font-size: 22px; font-weight: 700;">
          ${heading}
        </h2>
        <p style="margin: 0 0 24px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Hi ${escapeHtml(name || 'there')}, ${action} It expires in ${expiresInMinutes} minutes.
        </p>
        <div style="margin: 0 0 24px 0; padding: 24px; background-color: ${BRAND_SOFT_BG}; border-radius: 12px; border: 1px solid ${BRAND_BORDER}; text-align: center;">
          <p style="margin: 0 0 8px 0; color: ${BRAND_MUTED}; font-size: 12px; letter-spacing: 0.18em; text-transform: uppercase;">Verification code</p>
          <p style="margin: 0; color: ${BRAND_FOREGROUND}; font-size: 36px; font-weight: 700; letter-spacing: 0.4em; font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;">
            ${escapeHtml(code)}
          </p>
        </div>
        <div style="padding: 14px 16px; background-color: #fff5f5; border-left: 3px solid #dc2626; border-radius: 8px;">
          <p style="margin: 0; color: #7f1d1d; font-size: 13px; line-height: 1.6;">
            If this wasn't you, change your password now. BillGenics will never ask you for this code.
          </p>
        </div>
      </td>
    </tr>
  `;
  return wrap(MFA_CODE_EMAIL_SUBJECT, body);
}
