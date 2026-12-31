import type { Response } from 'express';
import { contentTypeFor, formatOutput } from '../formatters';
import type { OutputFormat } from '../types/caller';

export interface SuccessEnvelope<T> {
  success: true;
  data: T;
  meta: {
    requestId: string;
    timestamp: string;
  };
}

export function createSuccessEnvelope<T>(
  data: T,
  requestId: string,
  timestamp: string,
): SuccessEnvelope<T> {
  return {
    success: true,
    data,
    meta: { requestId, timestamp },
  };
}

export function sendFormattedSuccess<T>(
  res: Response,
  options: {
    status: number;
    data: T;
    format: OutputFormat;
    requestId: string;
    timestamp: string;
  },
): void {
  const envelope = createSuccessEnvelope(options.data, options.requestId, options.timestamp);
  const body = formatOutput(envelope, options.format, { xmlRoot: 'callerintel' });
  res.status(options.status);
  res.setHeader('Content-Type', contentTypeFor(options.format));
  res.send(body);
}
