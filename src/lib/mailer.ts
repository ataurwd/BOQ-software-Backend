import { env } from '../config/env.ts';

export interface OutboundEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Dispatches transactional email out-of-band via Resend API or configured webhook.
 * NEVER returns secret tokens/codes to HTTP callers.
 */
export async function sendTransactionalEmail(mail: OutboundEmail): Promise<{ delivered: boolean; provider: string }> {
  if (env.resendApiKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.emailFrom,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
    });
    if (!res.ok) {
      console.error(`[BOQ WIZ] Resend email dispatch failed (HTTP ${res.status})`);
      return { delivered: false, provider: 'resend' };
    }
    return { delivered: true, provider: 'resend' };
  }

  if (env.emailWebhookUrl) {
    const res = await fetch(env.emailWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.emailFrom,
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
    });
    if (!res.ok) {
      console.error(`[BOQ WIZ] Email webhook dispatch failed (HTTP ${res.status})`);
      return { delivered: false, provider: 'webhook' };
    }
    return { delivered: true, provider: 'webhook' };
  }

  if (env.isProduction) {
    console.error(
      '[BOQ WIZ] Operational error: No email provider configured (set RESEND_API_KEY or EMAIL_WEBHOOK_URL). Outbound email dropped.'
    );
    return { delivered: false, provider: 'none' };
  }

  if (!env.isTest) {
    console.info(`[BOQ WIZ DEV MAIL] To: ${mail.to} | Subject: ${mail.subject}\n${mail.text}`);
  }
  return { delivered: false, provider: 'dev-console' };
}
