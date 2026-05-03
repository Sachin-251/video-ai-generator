import winston from 'winston';

/** Winston logger instance — level set via env after bootstrap */
export function createWinstonLogger(level: string): winston.Logger {
  const isProd = process.env.NODE_ENV === 'production';
  return winston.createLogger({
    level,
    format: winston.format.combine(
      winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
      winston.format.errors({ stack: true }),
      isProd
        ? winston.format.json()
        : winston.format.combine(winston.format.colorize(), winston.format.simple()),
    ),
    transports: [new winston.transports.Console({ stderrLevels: ['error'] })],
    exitOnError: false,
  });
}
