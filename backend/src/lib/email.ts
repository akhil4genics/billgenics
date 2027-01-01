import nodemailer from 'nodemailer';
import {
  BRAND_BORDER,
  BRAND_FOREGROUND,
  BRAND_MUTED,
  BRAND_PRIMARY,
  BRAND_SOFT_BG,
  ctaButton,
  escapeHtml,
  linkFallback,
  wrap,
} from './emailLayout';

// Three transports, first match wins:
//   ZEPTOMAIL_TOKEN set → Zoho ZeptoMail's HTTPS API (a Mail Agent's send-mail token)
//   SMTP_HOST set       → that SMTP server
//   neither             → Gmail SMTP with an app password, as before
// ZeptoMail needs EMAIL_FROM: an address on a domain verified in the Mail Agent.
const zeptoToken = process.env.ZEPTOMAIL_TOKEN?.trim();
const zeptoApiHost = process.env.ZEPTOMAIL_API_HOST?.trim() || 'api.zeptomail.com.au';

const smtpAuth = {
  user: process.env.SMTP_USER,
  pass: process.env.SMTP_PASSWORD,
};
const smtpHost = process.env.SMTP_HOST?.trim();
const smtpPort = Number(process.env.SMTP_PORT) || 587;

const transporter = smtpHost
  ? nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      // 465 is TLS from the first byte; 587 starts plain and must upgrade.
      secure: smtpPort === 465,
      requireTLS: smtpPort !== 465,
      auth: smtpAuth,
    })
  : nodemailer.createTransport({ service: 'gmail', auth: smtpAuth });

const getFromAddress = () =>
  process.env.EMAIL_FROM?.trim() || `"${process.env.SMTP_FROM_NAME || 'BillGenics'}" <${process.env.SMTP_USER}>`;

/** `"Name" <a@b.c>`, `Name <a@b.c>` or a bare address → the two parts ZeptoMail's API wants. */
export function parseFromAddress(from: string): { address: string; name?: string } {
  const match = from.match(/^\s*"?([^"<]*?)"?\s*<([^<>\s]+)>\s*$/);
  if (!match) return { address: from.trim() };
  return match[1] ? { address: match[2], name: match[1] } : { address: match[2] };
}

interface EmailOptions {
  to: string;
  subject: string;
  html: string;
}

async function sendViaZeptoMail({ to, subject, html }: EmailOptions): Promise<string> {
  const response = await fetch(`https://${zeptoApiHost}/v1.1/email`, {
    method: 'POST',
    headers: {
      Authorization: `Zoho-enczapikey ${zeptoToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      from: parseFromAddress(getFromAddress()),
      to: [{ email_address: { address: to } }],
      subject,
      htmlbody: html,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = (await response.json().catch(() => null)) as {
    request_id?: string;
    error?: { code?: string; details?: { code?: string }[] };
  } | null;
  if (!response.ok) {
    // Codes only: the error body can quote the recipient.
    const codes = [payload?.error?.code, ...(payload?.error?.details ?? []).map((d) => d.code)].filter(Boolean);
    throw new Error(`ZeptoMail ${response.status} ${codes.join(' ')}`.trim());
  }
  return payload?.request_id ?? 'zeptomail';
}

export async function sendEmail(options: EmailOptions) {
  try {
    const messageId = zeptoToken
      ? await sendViaZeptoMail(options)
      : (await transporter.sendMail({ from: getFromAddress(), ...options })).messageId;

    console.log('Email sent: %s', messageId);
    return { success: true, messageId };
  } catch (error) {
    console.error('Error sending email:', error instanceof Error ? error.message : 'unknown error');
    return { success: false, error };
  }
}

export function generateVerificationEmail(
  name: string,
  verificationLink: string,
  expiresInHours: number = 24
): string {
  const body = `
    <tr>
      <td style="padding: 40px 40px 20px 40px;">
        <h2 style="margin: 0 0 16px 0; color: ${BRAND_FOREGROUND}; font-size: 24px; font-weight: 700;">
          Welcome to BillGenics, ${escapeHtml(name)}!
        </h2>
        <p style="margin: 0 0 24px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          You're one click away from scanning receipts, tracking bills, and splitting expenses with friends. Verify your email to activate your account.
        </p>
      </td>
    </tr>
    <tr>
      <td align="center" style="padding: 0 40px 40px 40px;">
        ${ctaButton(verificationLink, 'Verify Email Address')}
      </td>
    </tr>
    <tr>
      <td style="padding: 0 40px 24px 40px;">
        ${linkFallback(verificationLink)}
      </td>
    </tr>
    <tr>
      <td style="padding: 0 40px 40px 40px;">
        <div style="padding: 14px 16px; background-color: ${BRAND_SOFT_BG}; border-left: 3px solid ${BRAND_PRIMARY}; border-radius: 8px;">
          <p style="margin: 0; color: ${BRAND_FOREGROUND}; font-size: 13px; line-height: 1.6;">
            This verification link expires in ${expiresInHours} hours. If you didn't create a BillGenics account, you can safely ignore this email.
          </p>
        </div>
      </td>
    </tr>
  `;
  return wrap('Verify Your BillGenics Email', body);
}

export function generatePasswordResetEmail(name: string, resetLink: string, expiresInMinutes: number = 60): string {
  const body = `
    <tr>
      <td style="padding: 40px 40px 20px 40px;">
        <h2 style="margin: 0 0 16px 0; color: ${BRAND_FOREGROUND}; font-size: 24px; font-weight: 700;">
          Reset your BillGenics password
        </h2>
        <p style="margin: 0 0 24px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Hi ${escapeHtml(name)}, we received a request to reset your BillGenics password. Click below to pick a new one.
        </p>
      </td>
    </tr>
    <tr>
      <td align="center" style="padding: 0 40px 40px 40px;">
        ${ctaButton(resetLink, 'Reset Password')}
      </td>
    </tr>
    <tr>
      <td style="padding: 0 40px 24px 40px;">
        ${linkFallback(resetLink)}
      </td>
    </tr>
    <tr>
      <td style="padding: 0 40px 40px 40px;">
        <div style="padding: 14px 16px; background-color: #fff5f5; border-left: 3px solid #dc2626; border-radius: 8px;">
          <p style="margin: 0; color: #7f1d1d; font-size: 13px; line-height: 1.6;">
            This link expires in ${expiresInMinutes} minutes. If you didn't request a password reset, ignore this email — your account stays secure.
          </p>
        </div>
      </td>
    </tr>
  `;
  return wrap('Reset Your BillGenics Password', body);
}

export function generateEventInviteEmail(
  recipientName: string,
  invitedByName: string,
  eventName: string,
  acceptLink: string
): string {
  const body = `
    <tr>
      <td style="padding: 40px 40px 20px 40px;">
        <h2 style="margin: 0 0 16px 0; color: ${BRAND_FOREGROUND}; font-size: 24px; font-weight: 700;">
          You're invited to split bills with friends
        </h2>
        <p style="margin: 0 0 20px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Hi ${escapeHtml(recipientName)}, <strong style="color: ${BRAND_FOREGROUND};">${escapeHtml(invitedByName)}</strong> added you to the BillGenics group "<strong style="color: ${BRAND_FOREGROUND};">${escapeHtml(eventName)}</strong>".
        </p>
        <p style="margin: 0 0 24px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Jump in to add shared expenses, track who paid what, and settle up in a tap.
        </p>
      </td>
    </tr>
    <tr>
      <td align="center" style="padding: 0 40px 40px 40px;">
        ${ctaButton(acceptLink, 'Open Group')}
      </td>
    </tr>
    <tr>
      <td style="padding: 0 40px 40px 40px;">
        ${linkFallback(acceptLink)}
      </td>
    </tr>
  `;
  return wrap(`Invitation to "${eventName}" on BillGenics`, body);
}

export function generateEventInviteNewUserEmail(
  email: string,
  invitedByName: string,
  eventName: string,
  completeAccountLink: string
): string {
  const body = `
    <tr>
      <td style="padding: 40px 40px 20px 40px;">
        <h2 style="margin: 0 0 16px 0; color: ${BRAND_FOREGROUND}; font-size: 24px; font-weight: 700;">
          Welcome to BillGenics
        </h2>
        <p style="margin: 0 0 20px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          <strong style="color: ${BRAND_FOREGROUND};">${escapeHtml(invitedByName)}</strong> invited you to the BillGenics group "<strong style="color: ${BRAND_FOREGROUND};">${escapeHtml(eventName)}</strong>" — a shared space to track and split bills with the people you spend with.
        </p>
        <p style="margin: 0 0 24px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Finish setting up your free BillGenics account to view the group, scan receipts, and settle up easily.
        </p>
      </td>
    </tr>
    <tr>
      <td align="center" style="padding: 0 40px 40px 40px;">
        ${ctaButton(completeAccountLink, 'Finish Account Setup')}
      </td>
    </tr>
    <tr>
      <td style="padding: 0 40px 24px 40px;">
        ${linkFallback(completeAccountLink)}
      </td>
    </tr>
    <tr>
      <td style="padding: 0 40px 40px 40px;">
        <div style="padding: 14px 16px; background-color: ${BRAND_SOFT_BG}; border-left: 3px solid ${BRAND_PRIMARY}; border-radius: 8px;">
          <p style="margin: 0; color: ${BRAND_FOREGROUND}; font-size: 13px; line-height: 1.6;">
            This invitation expires in 7 days. Your BillGenics account will be linked to <strong>${escapeHtml(email)}</strong>.
          </p>
        </div>
      </td>
    </tr>
  `;
  return wrap(`Join "${eventName}" on BillGenics`, body);
}

export function generateSettlementNotificationEmail(
  recipientName: string,
  settledByName: string,
  amount: number,
  eventName: string,
  eventLink: string
): string {
  const body = `
    <tr>
      <td style="padding: 40px 40px 20px 40px;">
        <h2 style="margin: 0 0 16px 0; color: ${BRAND_FOREGROUND}; font-size: 24px; font-weight: 700;">
          You've been paid back on BillGenics
        </h2>
        <p style="margin: 0 0 24px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Hi ${escapeHtml(recipientName)}, <strong style="color: ${BRAND_FOREGROUND};">${escapeHtml(settledByName)}</strong> marked a settlement of <strong style="color: ${BRAND_PRIMARY};">$${amount.toFixed(2)}</strong> in the group "<strong style="color: ${BRAND_FOREGROUND};">${escapeHtml(eventName)}</strong>".
        </p>
        <p style="margin: 0 0 24px 0; color: ${BRAND_MUTED}; font-size: 15px; line-height: 1.6;">
          Open the group to review the updated balances.
        </p>
      </td>
    </tr>
    <tr>
      <td align="center" style="padding: 0 40px 40px 40px;">
        ${ctaButton(eventLink, 'View Group')}
      </td>
    </tr>
  `;
  return wrap(`Settlement recorded in "${eventName}"`, body);
}
