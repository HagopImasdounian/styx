import {type ActionFunctionArgs, data} from 'react-router';
import {dailyCapAllow, rateLimitAllow} from '~/lib/rate-limit.server';
import {
  DEFAULT_NOTIFY_EMAIL,
  formNotifyRecipients,
  sendResendEmail,
  cleanVisitorText,
} from '~/lib/form-submit.server';

type FormPayload = {
  formId?: string;
  formName?: string;
  name?: string;
  email?: string;
  phone?: string;
  subject?: string;
  message?: string;
  fields?: Record<string, unknown>;
  // Honeypot fields, real users never fill these (hidden inputs).
  _gotcha?: string;
  website?: string;
  // Make-an-Offer specific fields
  product?: string;
  sku?: string;
  variant?: string;
  options?: string;
  listedPrice?: string;
  offerAmount?: string;
  [key: string]: unknown;
};

// Reject request bodies larger than this (bytes of raw JSON text).
const MAX_BODY_BYTES = 10 * 1024;
// Cap any individual string field when rendering into emails.
const MAX_FIELD_LENGTH = 2000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Audit S-2: only these keys are forwarded to the owner email and webhook.
// Everything the site's forms send is listed here; anything else is dropped.
const ALLOWED_KEYS = [
  'formId',
  'formName',
  'name',
  'email',
  'phone',
  'subject',
  'message',
  'product',
  'sku',
  'variant',
  'options',
  'listedPrice',
  'offerAmount',
] as const;
const MAX_NESTED_FIELDS = 20;
// The name is echoed to the (unverified) submitted address, keep it short.
const MAX_GREETING_NAME = 60;

type Primitive = string | number | boolean;

/** Strings capped, numbers and booleans kept, anything else dropped. */
function primitive(v: unknown): Primitive | undefined {
  if (typeof v === 'string') return v.slice(0, MAX_FIELD_LENGTH);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  return undefined;
}

function pickFields(fields: unknown): Record<string, Primitive> | undefined {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return undefined;
  }
  const kept: Record<string, Primitive> = {};
  for (const [k, v] of Object.entries(fields).slice(0, MAX_NESTED_FIELDS)) {
    const value = primitive(v);
    if (value !== undefined && /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(k)) {
      kept[k] = value;
    }
  }
  return kept;
}

/** Keep allowed keys with primitive values; flatten `fields` one level. */
function pickAllowed(body: FormPayload): FormPayload {
  const out: FormPayload = {};
  for (const key of ALLOWED_KEYS) {
    const value = primitive(body[key]);
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  const fields = pickFields(body.fields);
  if (fields) out.fields = fields;
  return out;
}

/** Strip newlines and control characters (header/subject injection hygiene). */
function sanitizeHeaderText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

export async function action({request, context}: ActionFunctionArgs) {
  if (request.method !== 'POST') {
    return data({error: 'Method not allowed'}, {status: 405});
  }

  // Each submission triggers outbound email from our verified domain
  // throttle per IP so bots can't burn quota or spam arbitrary inboxes.
  if (
    !(await rateLimitAllow(request, 'form-submit', {
      limit: 5,
      windowSeconds: 600,
    }))
  ) {
    return data(
      {error: 'Too many requests, please try again in a few minutes'},
      {status: 429},
    );
  }

  let body: FormPayload;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return data({error: 'Request body too large'}, {status: 413});
    }
    body = JSON.parse(raw) as FormPayload;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return data({error: 'Invalid request body'}, {status: 400});
    }
  } catch {
    return data({error: 'Invalid request body'}, {status: 400});
  }

  // Honeypot: hidden fields humans never fill. If present, silently discard
  // pretend success so bots don't learn they were caught.
  const gotcha = body._gotcha ?? body.website;
  if (typeof gotcha === 'string' && gotcha.trim() !== '') {
    return data({success: true});
  }

  if (body.name != null && typeof body.name !== 'string') {
    return data({error: 'Invalid name'}, {status: 400});
  }
  if (body.formName != null && typeof body.formName !== 'string') {
    return data({error: 'Invalid request body'}, {status: 400});
  }
  const clean = pickAllowed(body);
  const {formId, name} = clean;
  const formName =
    typeof clean.formName === 'string'
      ? sanitizeHeaderText(clean.formName).slice(0, 60)
      : undefined;
  const email = typeof body.email === 'string' ? body.email.trim() : '';

  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return data({error: 'A valid email address is required'}, {status: 400});
  }

  const env = context.env as Record<string, string>;
  const webhookUrl = env.FORM_WEBHOOK_URL;
  // Store notification goes to the shared inbox only (FORM_NOTIFY_EMAIL,
  // default hello@styxgold.com). Hagop 2026-10-20: all form email to Patil.
  const notifyRecipients = formNotifyRecipients(env);

  const friendlyFormName = prettyFormName(formName);
  // Subject-line hygiene: never let newlines/control chars reach the subject.
  const safeName = sanitizeHeaderText(String(name || '')).slice(0, 120);
  const safeEmail = sanitizeHeaderText(email).slice(0, 254);
  const timestamp = new Date().toISOString();
  const payload: FormPayload = {
    ...clean,
    email,
    formId,
    formName,
    timestamp,
    source: new URL(request.url).origin,
  };

  const results: {
    webhook?: string;
    notification?: string;
    confirmation?: string;
  } = {};

  // Daily ceiling for the whole endpoint, counted only for real sends.
  if (!(await dailyCapAllow('form-submit', 300))) {
    return data({error: 'Too many requests, please try again later'}, {status: 429});
  }

  // 1. Send to webhook (optional)
  if (webhookUrl) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
      results.webhook = res.ok ? 'sent' : `failed: ${res.status}`;
    } catch (err) {
      results.webhook = `error: ${
        err instanceof Error ? err.message : 'unknown'
      }`;
    }
  }

  // 2. Send emails via Resend.
  // 2a. Store notification, every submitted field, scannable summary.
  results.notification = await sendResendEmail(env, {
    to: notifyRecipients,
    reply_to: email,
    subject: `[${friendlyFormName}] New submission from ${
      safeName || safeEmail
    }`,
    html: buildOwnerEmail(friendlyFormName, payload),
  });

  // 2b. Customer confirmation, short, branded, no internal info.
  if (results.notification === 'sent') {
    results.confirmation = await sendResendEmail(env, {
      reply_to: DEFAULT_NOTIFY_EMAIL,
      to: [email],
      subject: getConfirmationSubject(formName),
      html: buildConfirmationEmail(
        formName,
        cleanVisitorText(name, MAX_GREETING_NAME),
      ),
    });
  }

  // Keep delivery details server-side only, never leak webhook/notification
  // internals to the client. Log failures for operator visibility.
  const failures = Object.entries(results).filter(
    ([, status]) => status !== 'sent',
  );
  if (failures.length > 0) {
    console.error(
      `[form-submit] delivery issues for "${friendlyFormName}":`,
      JSON.stringify(results),
    );
  }

  // The store must actually receive it (email or webhook). Never show the
  // customer a success screen for a request nobody got.
  if (results.notification !== 'sent' && results.webhook !== 'sent') {
    return data(
      {error: 'We could not send your message. Please email us at hello@styxgold.com.'},
      {status: 502},
    );
  }

  if (process.env.NODE_ENV === 'development') {
    // Dev-only: surface delivery results to make local debugging easier.
    return data({success: true, results});
  }
  return data({success: true});
}

// ──────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────

function prettyFormName(formName?: string): string {
  switch (formName) {
    case 'contact':
      return 'Contact';
    case 'newsletter':
      return 'Newsletter';
    case 'make-offer':
    case 'offer':
      return 'Make an Offer';
    default:
      return formName
        ? formName
            .replace(/[-_]/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase())
        : 'Form';
  }
}

// Fields we never want to render as raw rows in the owner email.
const HIDDEN_OWNER_KEYS = new Set(['formId', 'formName', '_gotcha', 'website']);

function humanizeKey(key: string): string {
  const overrides: Record<string, string> = {
    sku: 'SKU',
    offerAmount: 'Offer Amount',
    listedPrice: 'Listed Price',
    emailOptIn: 'Email Opt-In',
    smsOptIn: 'SMS Opt-In',
    firstName: 'First Name',
    lastName: 'Last Name',
  };
  if (overrides[key]) return overrides[key];
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderValue(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') {
    // Flatten nested `fields` objects into readable lines.
    return Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v != null && v !== '')
      .map(
        ([k, v]) =>
          `${escapeHtml(humanizeKey(k))}: ${escapeHtml(renderValue(v))}`,
      )
      .join('<br/>');
  }
  // Cap individual values so a single oversized field can't bloat the email.
  return escapeHtml(String(value).slice(0, MAX_FIELD_LENGTH));
}

function buildOwnerEmail(friendlyFormName: string, data: FormPayload): string {
  const rows = Object.entries(data)
    .filter(([k, v]) => !HIDDEN_OWNER_KEYS.has(k) && v != null && v !== '')
    .map(([k, v]) => {
      const label = humanizeKey(k);
      const rendered = renderValue(v);
      if (!rendered) return '';
      return `<tr>
        <td style="padding:10px 14px;font-weight:600;color:#1a1a1a;border-bottom:1px solid #eee;vertical-align:top;white-space:nowrap">${escapeHtml(
          label,
        )}</td>
        <td style="padding:10px 14px;color:#333;border-bottom:1px solid #eee;vertical-align:top">${rendered}</td>
      </tr>`;
    })
    .join('');

  return `
    <div style="font-family:Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto">
      <h2 style="color:#1a1a1a;border-bottom:2px solid #b8a26a;padding-bottom:8px;margin-bottom:4px">New ${escapeHtml(
        friendlyFormName,
      )} Submission</h2>
      <p style="color:#888;font-size:13px;margin:0 0 16px">A customer just submitted the ${escapeHtml(
        friendlyFormName,
      )} form on styxgold.com.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>
    </div>
  `;
}

function getConfirmationSubject(formName?: string): string {
  if (formName === 'newsletter') return 'Welcome to The Dispatch. STYX Gold';
  if (formName === 'make-offer' || formName === 'offer') {
    return "We've received your offer. STYX Gold";
  }
  return "We've received your inquiry. STYX Gold";
}

function buildConfirmationEmail(formName?: string, name?: string): string {
  const greeting = name ? `Hi ${escapeHtml(name)},` : 'Hi,';

  // Newsletter gets its own short welcome.
  if (formName === 'newsletter') {
    return wrapBrandedEmail(
      'Welcome to The Dispatch',
      `
        <p style="margin:0 0 16px">${greeting}</p>
        <p style="margin:0 0 16px">You're on the list. You'll be first to hear about new drops, restocks, and stories from the workshop.</p>
      `,
    );
  }

  const isOffer = formName === 'make-offer' || formName === 'offer';
  const heading = isOffer ? 'Your Offer Is In' : 'We Have Your Message';
  const lead = isOffer
    ? `Thank you for your offer. Our team reviews every offer carefully and will get back to you within 24–48 hours.`
    : `Thank you for reaching out. We've received your inquiry and will get back to you within 24–48 hours.`;

  return wrapBrandedEmail(
    heading,
    `
      <p style="margin:0 0 16px">${greeting}</p>
      <p style="margin:0 0 16px">${lead}</p>
    `,
  );
}

/**
 * Dark, premium Styx-branded email shell. Inline styles only (email-safe).
 */
function wrapBrandedEmail(heading: string, innerHtml: string): string {
  return `
  <div style="margin:0;padding:0;background:#0d0d0c">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0d0d0c;padding:40px 16px">
      <tr>
        <td align="center">
          <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#141516;border:1px solid #28292a">
            <tr>
              <td style="padding:36px 40px 28px;text-align:center;border-bottom:1px solid #28292a">
                <div style="font-family:Georgia,'Times New Roman',serif;font-size:24px;letter-spacing:0.32em;text-transform:uppercase;color:#b8a26a;font-weight:400">STYX</div>
                <div style="font-family:Helvetica,Arial,sans-serif;font-size:10px;letter-spacing:0.3em;text-transform:uppercase;color:#76787a;margin-top:8px">Gold &middot; Worn for the Crossing</div>
              </td>
            </tr>
            <tr>
              <td style="padding:36px 40px 40px">
                <h1 style="font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:22px;letter-spacing:0.04em;color:#f1f1ef;margin:0 0 20px">${escapeHtml(
                  heading,
                )}</h1>
                <div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.7;color:#cfcfcb">
                  ${innerHtml}
                  <p style="margin:24px 0 0;color:#cfcfcb">, The STYX Gold Team</p>
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:22px 40px;border-top:1px solid #28292a;text-align:center">
                <div style="font-family:Helvetica,Arial,sans-serif;font-size:11px;color:#66686a;line-height:1.6">
                  STYX Gold &middot; <a href="https://styxgold.com" style="color:#b8a26a;text-decoration:none">styxgold.com</a><br/>
                  This message confirms we received your inquiry. No reply is needed.
                </div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </div>
  `;
}
