/**
 * Shared shell for every transactional email: brand colours, header/footer, CTA button.
 *
 * Nothing user-written may reach the markup raw. `wrap()` escapes the title, `ctaButton()` and
 * `linkFallback()` escape their href/label, and templates must pass every interpolated value
 * (names, group names, email addresses) through `escapeHtml()`.
 */

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

export const BRAND_PRIMARY = '#0555f1';
export const BRAND_FOREGROUND = '#13274d';
export const BRAND_MUTED = '#5c6b87';
export const BRAND_SOFT_BG = '#f7f8fa';
export const BRAND_BORDER = '#e6e9f0';

const getBaseUrl = () => process.env.FRONTEND_URL || 'https://billgenics.com';

const getEmailHeader = () => `
  <tr>
    <td style="padding: 0; background-color: ${BRAND_PRIMARY}; border-radius: 20px 20px 0 0;">
      <table role="presentation" style="width: 100%; border-collapse: collapse;">
        <tr>
          <td align="center" style="padding: 40px 20px;">
            <a href="${getBaseUrl()}" style="text-decoration: none;">
              <h1 style="margin: 0; font-size: 28px; font-weight: 700; color: #ffffff; letter-spacing: -0.5px;">
                <span style="display: inline-block; width: 38px; height: 38px; background-color: rgba(255,255,255,0.18); border-radius: 10px; text-align: center; line-height: 38px; font-size: 20px; margin-right: 10px; vertical-align: middle; font-weight: 700;">B</span>
                BillGenics
              </h1>
            </a>
          </td>
        </tr>
      </table>
    </td>
  </tr>
`;

const getEmailFooter = () => `
  <tr>
    <td style="padding: 28px 40px; background-color: ${BRAND_SOFT_BG}; border-radius: 0 0 20px 20px; border-top: 1px solid ${BRAND_BORDER};">
      <p style="margin: 0 0 8px 0; color: ${BRAND_MUTED}; font-size: 13px; line-height: 1.6;">
        Questions? Reach the BillGenics team at <a href="mailto:support@billgenics.com" style="color: ${BRAND_PRIMARY}; text-decoration: none;">support@billgenics.com</a>
      </p>
      <p style="margin: 0; color: #94a3b8; font-size: 12px;">
        &copy; ${new Date().getFullYear()} BillGenics — smart receipt scanning & bill splitting.
      </p>
    </td>
  </tr>
`;

export function ctaButton(href: string, label: string): string {
  return `
    <table role="presentation" style="border-collapse: collapse;">
      <tr>
        <td style="border-radius: 9999px; background-color: ${BRAND_PRIMARY};">
          <a href="${escapeHtml(href)}" style="display: inline-block; padding: 14px 44px; color: #ffffff; text-decoration: none; font-size: 15px; font-weight: 600; border-radius: 9999px;">
            ${escapeHtml(label)}
          </a>
        </td>
      </tr>
    </table>
  `;
}

export function linkFallback(href: string): string {
  return `
    <p style="margin: 0 0 12px 0; color: ${BRAND_MUTED}; font-size: 13px; line-height: 1.6;">
      Or copy and paste this link into your browser:
    </p>
    <p style="margin: 0; padding: 12px; background-color: ${BRAND_SOFT_BG}; border-radius: 8px; word-break: break-all; border: 1px solid ${BRAND_BORDER};">
      <a href="${escapeHtml(href)}" style="color: ${BRAND_PRIMARY}; text-decoration: none; font-size: 13px;">
        ${escapeHtml(href)}
      </a>
    </p>
  `;
}

export function wrap(title: string, bodyRows: string): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: ${BRAND_SOFT_BG};">
  <table role="presentation" style="width: 100%; border-collapse: collapse;">
    <tr>
      <td align="center" style="padding: 40px 0;">
        <table role="presentation" style="width: 600px; max-width: 100%; border-collapse: collapse; background-color: #ffffff; border-radius: 20px; box-shadow: 0 10px 30px rgba(5, 85, 241, 0.08);">
          ${getEmailHeader()}
          ${bodyRows}
          ${getEmailFooter()}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
}
