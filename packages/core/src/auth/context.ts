import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import type { Mailer } from '../mailer.js';
import { SecretBox } from './secretbox.js';

export interface AuthLog {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Everything the auth services need. `now` is injectable for tests. */
export interface AuthContext {
  db: Db;
  config: Config;
  mailer: Mailer;
  log: AuthLog;
  secretBox: SecretBox;
  now(): Date;
}

export function createAuthContext(deps: {
  db: Db;
  config: Config;
  mailer: Mailer;
  log: AuthLog;
  now?: () => Date;
}): AuthContext {
  return {
    ...deps,
    secretBox: new SecretBox(deps.config.DATA_ENCRYPTION_KEY),
    now: deps.now ?? (() => new Date()),
  };
}

/** Request metadata recorded with sessions and audit events. */
export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

/** Sends an email without failing the request; delivery problems are logged. */
export function sendLater(ctx: AuthContext, message: Parameters<Mailer['send']>[0]): void {
  ctx.mailer.send(message).catch((err: unknown) => {
    ctx.log.error({ err, subject: message.subject }, 'email delivery failed');
  });
}
