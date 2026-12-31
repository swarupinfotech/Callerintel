import type { Logger } from 'pino';
import type { Principal } from './auth';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      log: Logger;
      auth?: Principal;
      /** Exact request bytes captured for webhook signature verification. */
      rawBody?: Buffer;
    }
  }
}

export {};
