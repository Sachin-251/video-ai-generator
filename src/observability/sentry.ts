import * as Sentry from '@sentry/node';

let inited = false;

export function initSentry(opts: {
  dsn: string;
  environment: string;
  tracesSampleRate: number;
}): void {
  if (inited || !opts.dsn.trim()) {
    return;
  }
  Sentry.init({
    dsn: opts.dsn.trim(),
    environment: opts.environment,
    tracesSampleRate: opts.tracesSampleRate,
    integrations: [Sentry.httpIntegration()],
  });
  inited = true;
}

export function captureException(err: unknown): void {
  if (!inited) return;
  Sentry.captureException(err);
}

export function flushSentry(timeoutMs = 2000): Promise<boolean> {
  return Sentry.flush(timeoutMs);
}
