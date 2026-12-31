import pino, { type DestinationStream, type Logger } from 'pino';

export type { Logger };

export type LoggerDestination = 'stdout' | 'stderr' | 'silent';

export interface CreateLoggerOptions {
  level?: string;
  destination?: LoggerDestination;
  name?: string;
}

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers.cookie',
  'headers.authorization',
  'headers["x-api-key"]',
  '*.apiKey',
  '*.api_key',
  '*.token',
  '*.sessionToken',
  '*.password',
  '*.secret',
  '*.code',
  '*.otp',
  '*.authorization',
  'config.security.hashSecret',
];

/**
 * Pino logger factory. HTTP traffic goes to stdout, CLI logs to stderr, and
 * tests can request a silent logger. Credentials are redacted even if an object
 * containing them is accidentally logged.
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const destination = options.destination ?? 'stdout';
  const base = pino({
    name: options.name ?? 'caller-intel',
    level: destination === 'silent' ? 'silent' : level,
    base: { service: options.name ?? 'caller-intel' },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  });

  if (destination === 'silent') {
    return base;
  }

  const stream: DestinationStream = pino.destination({
    dest: destination === 'stderr' ? 2 : 1,
    sync: true,
  });
  return pino(
    {
      name: options.name ?? 'caller-intel',
      level,
      base: { service: options.name ?? 'caller-intel' },
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    },
    stream,
  );
}

export function silentLogger(): Logger {
  return createLogger({ destination: 'silent' });
}
