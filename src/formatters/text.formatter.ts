import type { BulkEntry } from '../types/bulk';
import type { LookupResult } from '../types/caller';
import {
  isBulkEntryLike,
  isBulkResultLike,
  isHistoryPageLike,
  isLookupResultLike,
  isRecord,
  unwrapEnvelope,
} from './detect';

function formatLookupLines(result: LookupResult, indent = ''): string[] {
  const lines: string[] = [];
  if (result.provider.simulated) {
    lines.push(`${indent}** SIMULATED DEVELOPMENT DATA - NOT A REAL CALLER IDENTITY **`);
  }
  lines.push(`${indent}Status: ${result.status === 'found' ? 'FOUND' : 'NOT FOUND'}`);
  lines.push(`${indent}Phone: ${result.phone.international} (E.164: ${result.phone.e164})`);
  const countryLabel = [result.phone.region, result.phone.country ? `(${result.phone.country})` : null]
    .filter(Boolean)
    .join(' ');
  lines.push(`${indent}Country: ${countryLabel || 'Unknown'}`);

  if (result.caller) {
    lines.push(`${indent}Caller: ${result.caller.displayName} [${result.caller.kind}]`);
    if (result.caller.business) {
      lines.push(`${indent}Business category: ${result.caller.business.category ?? 'Not provided'}`);
      if (result.caller.business.website) {
        lines.push(`${indent}Business website: ${result.caller.business.website}`);
      }
    }
    if (result.caller.location) {
      const location = [result.caller.location.region, result.caller.location.country]
        .filter(Boolean)
        .join(', ');
      lines.push(`${indent}Caller location: ${location || 'Not provided'}`);
    }
  } else {
    lines.push(`${indent}Caller: No caller identity was returned by the provider.`);
  }

  lines.push(
    `${indent}Confidence: ${
      result.confidence
        ? `${result.confidence.level.toUpperCase()} (${Math.round(result.confidence.score * 100)}%)`
        : 'Not available'
    }`,
  );
  lines.push(`${indent}Data timestamp: ${result.dataTimestamp ?? 'Not supplied by provider'}`);
  lines.push(
    `${indent}Provider: ${result.provider.name} (source: ${result.provider.source})${
      result.provider.simulated ? ' [SIMULATED]' : ''
    }`,
  );
  if (result.provider.url) {
    lines.push(`${indent}Provider URL: ${result.provider.url}`);
  }
  lines.push(`${indent}Retrieved at: ${result.provider.retrievedAt}`);
  lines.push(`${indent}Attribution: ${result.provider.attribution}`);
  lines.push(`${indent}Disclaimer: ${result.disclaimer}`);
  return lines;
}

function bulkEntryLine(entry: BulkEntry): string {
  const number = entry.status === 'invalid' ? entry.input : entry.phone.e164;
  switch (entry.status) {
    case 'success':
      return `[${entry.index + 1}] FOUND     ${number}  ${entry.result.caller?.displayName ?? ''}`.trimEnd();
    case 'not_found':
      return `[${entry.index + 1}] NOT FOUND ${number}`;
    case 'duplicate':
      return `[${entry.index + 1}] DUPLICATE ${number}  (first seen at index ${entry.duplicateOf})`;
    case 'invalid':
      return `[${entry.index + 1}] INVALID   ${entry.input}  (${entry.error.message})`;
    case 'error':
      return `[${entry.index + 1}] ERROR     ${number}  (${entry.error.code}: ${entry.error.message})`;
  }
}

function formatGeneric(value: unknown, indent = 0): string[] {
  const pad = '  '.repeat(indent);
  if (value === null || value === undefined) {
    return [`${pad}(none)`];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return [`${pad}(empty list)`];
    }
    const lines: string[] = [];
    value.forEach((item, index) => {
      if (isRecord(item) || Array.isArray(item)) {
        lines.push(`${pad}- [${index + 1}]`);
        lines.push(...formatGeneric(item, indent + 1));
      } else {
        lines.push(`${pad}- ${String(item)}`);
      }
    });
    return lines;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return [`${pad}(empty)`];
    }
    const lines: string[] = [];
    for (const [key, child] of entries) {
      if (child === null || child === undefined || typeof child !== 'object') {
        lines.push(`${pad}${key}: ${child === null || child === undefined ? '(none)' : String(child)}`);
      } else {
        lines.push(`${pad}${key}:`);
        lines.push(...formatGeneric(child, indent + 1));
      }
    }
    return lines;
  }
  return [`${pad}${String(value)}`];
}

/** Human-readable plain text for lookups, bulk reports, history, and generic data. */
export function formatText(input: unknown): string {
  const data = unwrapEnvelope(input);

  if (isLookupResultLike(data)) {
    return `${['Caller Intelligence Result', '===========================', ...formatLookupLines(data)].join('\n')}\n`;
  }

  if (isBulkResultLike(data)) {
    const summary = data.summary;
    const lines = [
      'Bulk Lookup Report',
      '==================',
      `Batch ID: ${data.batchId}`,
      `Provider: ${data.provider.name}${data.provider.simulated ? ' [SIMULATED]' : ''}`,
      `Started: ${data.startedAt}`,
      `Completed: ${data.completedAt}`,
      `Batch size: ${data.batchSize} | Concurrency: ${data.concurrency} | Batches: ${data.totalBatches}`,
      `Requested: ${summary.requested} | Unique: ${summary.unique} | Found: ${summary.success} | Not found: ${summary.notFound} | Invalid: ${summary.invalid} | Duplicate: ${summary.duplicate} | Errors: ${summary.errors}`,
      '',
      'Results:',
      ...data.results.filter(isBulkEntryLike).map(bulkEntryLine),
    ];
    if (data.provider.simulated) {
      lines.push('', '** SIMULATED DEVELOPMENT DATA - NOT REAL CALLER IDENTITIES **');
    }
    return `${lines.join('\n')}\n`;
  }

  if (isHistoryPageLike(data)) {
    const lines = [
      'Lookup History',
      '==============',
      `Showing ${data.items.length} of ${data.total} records (limit ${data.limit}, offset ${data.offset}).`,
      'History contains metadata only: numbers are masked and caller identities are not stored.',
      '',
    ];
    if (data.items.length === 0) {
      lines.push('No lookup history found.');
    } else {
      for (const item of data.items) {
        const confidence = item.confidence
          ? ` | confidence ${item.confidence.level} (${item.confidence.score})`
          : '';
        lines.push(
          `#${item.id} ${item.lookedUpAt}  ${item.status.toUpperCase()}  ${item.numberMasked}  provider=${item.provider}${confidence}`,
        );
      }
    }
    return `${lines.join('\n')}\n`;
  }

  return `${formatGeneric(data).join('\n')}\n`;
}
