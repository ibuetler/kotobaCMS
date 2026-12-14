import nodemailer from 'nodemailer';
import type { Config } from './config.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

interface Log {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Collects messages in memory (tests). */
export class MemoryMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  async send(message: MailMessage): Promise<void> {
    this.sent.push(message);
  }
  last(to?: string): MailMessage | undefined {
    return [...this.sent].reverse().find((m) => !to || m.to === to);
  }
}

/**
 * SMTP when SMTP_HOST is set; otherwise messages are logged (development only:
 * the log then contains verification and reset links).
 */
export function createMailer(config: Config, log: Log): Mailer {
  if (!config.SMTP_HOST) {
    log.warn({}, 'SMTP_HOST not set: emails are written to the log instead of being sent');
    return {
      async send(m) {
        log.warn({ mail: { to: m.to, subject: m.subject, text: m.text } }, 'email (not sent)');
      },
    };
  }
  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465,
    auth: config.SMTP_USER
      ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD ?? '' }
      : undefined,
  });
  const from = config.SMTP_FROM ?? `kotobaCMS <no-reply@${config.BASE_DOMAIN}>`;
  return {
    async send(m) {
      await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.text, html: m.html });
      log.info({ mail: { subject: m.subject } }, 'email sent');
    },
  };
}
