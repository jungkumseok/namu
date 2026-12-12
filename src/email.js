import nodemailer from 'nodemailer';

// Sends email to the one address in AGENT_EMAIL_TO, from the SMTP account in
// AGENT_SMTP_USER (or AGENT_EMAIL_FROM). Callers choose only the subject, body
// and attachments.

const REQUIRED = ['AGENT_SMTP_HOST', 'AGENT_SMTP_USER', 'AGENT_SMTP_PASS', 'AGENT_EMAIL_TO'];
export const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/\s]*={0,2}\s*$/;

let transport;

function emailError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Made on first use, so a process without email settings still starts.
function getTransport() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw emailError('EMAIL_NOT_CONFIGURED', `Email isn't set up on the server: ${missing.join(', ')} not set`);
  }
  if (!transport) {
    const port = Number(process.env.AGENT_SMTP_PORT || 465);
    transport = nodemailer.createTransport({
      host: process.env.AGENT_SMTP_HOST,
      port,
      // 465 is TLS from the start. Any other port must upgrade with STARTTLS.
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user: process.env.AGENT_SMTP_USER, pass: process.env.AGENT_SMTP_PASS },
      connectionTimeout: 30_000,
      greetingTimeout: 30_000,
      socketTimeout: 60_000,
    });
  }
  return transport;
}

function toBuffer({ filename, content, encoding }) {
  if (encoding === 'base64' && !BASE64_RE.test(content)) {
    throw emailError('INVALID_ATTACHMENT', `${filename} isn't valid base64`);
  }
  return Buffer.from(content, encoding);
}

export async function sendEmail({ subject, text, html, attachments = [] }) {
  const parts = attachments.map((attachment) => ({ ...attachment, content: toBuffer(attachment) }));
  const bytes = parts.reduce((sum, part) => sum + part.content.length, 0);
  if (bytes > MAX_ATTACHMENT_BYTES) {
    throw emailError('TOO_LARGE', `Attachments come to ${bytes} bytes; the limit is ${MAX_ATTACHMENT_BYTES}`);
  }
  const info = await getTransport().sendMail({
    from: { name: 'Namu', address: process.env.AGENT_EMAIL_FROM || process.env.AGENT_SMTP_USER },
    to: process.env.AGENT_EMAIL_TO,
    subject,
    text,
    html,
    // Only the fields named here, so nothing can point nodemailer at a path or URL.
    attachments: parts.map(({ filename, content, contentType }) => ({ filename, content, contentType })),
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return { sent: true, messageId: info.messageId };
}
