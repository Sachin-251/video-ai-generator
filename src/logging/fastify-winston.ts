import type { FastifyBaseLogger } from 'fastify';
import type { Logger as WinstonLogger } from 'winston';

function dispatch(
  log: WinstonLogger,
  level: 'error' | 'warn' | 'info' | 'debug',
  obj: unknown,
  msg?: string,
): void {
  if (typeof obj === 'string') {
    log[level](obj);
    return;
  }
  if (msg !== undefined) {
    log[level](msg, obj as Record<string, unknown>);
    return;
  }
  log[level](obj as Record<string, unknown>);
}

/** Bridges Fastify's expected logger shape (pino-like) to Winston. */
export function fastifyLoggerFromWinston(log: WinstonLogger): FastifyBaseLogger {
  const child = (bindings: Record<string, unknown>): FastifyBaseLogger =>
    fastifyLoggerFromWinston(log.child(bindings));

  return {
    level: 'info',
    child,
    fatal: (obj: unknown, msg?: string) => dispatch(log, 'error', obj, msg ?? 'fatal'),
    error: (obj: unknown, msg?: string) => dispatch(log, 'error', obj, msg),
    warn: (obj: unknown, msg?: string) => dispatch(log, 'warn', obj, msg),
    info: (obj: unknown, msg?: string) => dispatch(log, 'info', obj, msg),
    debug: (obj: unknown, msg?: string) => dispatch(log, 'debug', obj, msg),
    trace: (obj: unknown, msg?: string) => dispatch(log, 'debug', obj, msg ?? 'trace'),
    silent: () => {},
  } as FastifyBaseLogger;
}
