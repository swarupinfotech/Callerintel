import type { BulkEntry, BulkSearchResult } from '../types/bulk';
import type { LookupResult } from '../types/caller';
import {
  isBulkEntryLike,
  isBulkResultLike,
  isHistoryPageLike,
  isLookupResultLike,
  isRecord,
  unwrapEnvelope,
  type HistoryPageLike,
} from './detect';

type CsvValue = string | number | boolean | null | undefined;

const LOOKUP_HEADERS = [
  'status',
  'e164',
  'country',
  'region',
  'display_name',
  'caller_kind',
  'business_name',
  'category',
  'website',
  'provider',
  'source',
  'confidence',
  'confidence_level',
  'data_timestamp',
  'retrieved_at',
  'simulated',
  'disclaimer',
] as const;

const BULK_HEADERS = [
  'index',
  'input',
  'status',
  'e164',
  'country',
  'region',
  'display_name',
  'caller_kind',
  'business_name',
  'category',
  'website',
  'provider',
  'source',
  'confidence',
  'confidence_level',
  'data_timestamp',
  'retrieved_at',
  'simulated',
  'error_code',
  'error_message',
  'duplicate_of',
] as const;

const HISTORY_HEADERS = [
  'id',
  'number_masked',
  'status',
  'provider',
  'confidence',
  'confidence_level',
  'batch_id',
  'looked_up_at',
  'expires_at',
] as const;

function cellText(value: CsvValue): string {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value);
}

/**
 * Neutralizes spreadsheet formula prefixes while preserving normal E.164 values
 * (a leading "+" followed by digits) and plain numbers.
 */
function neutralizeFormula(value: string): string {
  if (/^[=@\t\r]/.test(value) || /^[+-](?![0-9])/.test(value)) {
    return `'${value}`;
  }
  return value;
}

export function escapeCsvCell(value: CsvValue): string {
  const text = neutralizeFormula(cellText(value));
  if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function toCsv(headers: readonly string[], rows: CsvValue[][]): string {
  const lines = [headers.map(escapeCsvCell).join(','), ...rows.map((row) => row.map(escapeCsvCell).join(','))];
  return `${lines.join('\r\n')}\r\n`;
}

function lookupRow(result: LookupResult): CsvValue[] {
  const caller = result.caller;
  return [
    result.status,
    result.phone.e164,
    result.phone.country,
    result.phone.region,
    caller?.displayName ?? null,
    caller?.kind ?? null,
    caller?.business?.name ?? null,
    caller?.business?.category ?? null,
    caller?.business?.website ?? null,
    result.provider.name,
    result.provider.source,
    result.confidence?.score ?? null,
    result.confidence?.level ?? null,
    result.dataTimestamp,
    result.provider.retrievedAt,
    result.provider.simulated,
    result.disclaimer,
  ];
}

function bulkEntryRow(entry: BulkEntry): CsvValue[] {
  const result = entry.status === 'success' || entry.status === 'not_found' ? entry.result : null;
  const phone = entry.status === 'invalid' ? null : entry.phone;
  const caller = result?.caller ?? null;
  const error = entry.status === 'invalid' || entry.status === 'error' ? entry.error : null;
  return [
    entry.index,
    entry.input,
    entry.status,
    phone?.e164 ?? null,
    phone?.country ?? null,
    phone?.region ?? null,
    caller?.displayName ?? null,
    caller?.kind ?? null,
    caller?.business?.name ?? null,
    caller?.business?.category ?? null,
    caller?.business?.website ?? null,
    result?.provider.name ?? null,
    result?.provider.source ?? null,
    result?.confidence?.score ?? null,
    result?.confidence?.level ?? null,
    result?.dataTimestamp ?? null,
    result?.provider.retrievedAt ?? null,
    result?.provider.simulated ?? null,
    error?.code ?? null,
    error?.message ?? null,
    entry.status === 'duplicate' ? entry.duplicateOf : null,
  ];
}

function lookupCsv(result: LookupResult): string {
  return toCsv(LOOKUP_HEADERS, [lookupRow(result)]);
}

function bulkCsv(result: BulkSearchResult): string {
  const rows = result.results.filter(isBulkEntryLike).map(bulkEntryRow);
  return toCsv(BULK_HEADERS, rows);
}

function historyCsv(page: HistoryPageLike): string {
  const rows = page.items.map((item) => [
    item.id,
    item.numberMasked,
    item.status,
    item.provider,
    item.confidence?.score ?? null,
    item.confidence?.level ?? null,
    item.batchId,
    item.lookedUpAt,
    item.expiresAt,
  ]);
  return toCsv(HISTORY_HEADERS, rows);
}

function flattenValue(value: unknown, prefix: string, target: Record<string, CsvValue>): void {
  if (value === null || value === undefined) {
    target[prefix] = null;
    return;
  }
  if (Array.isArray(value)) {
    target[prefix] = JSON.stringify(value);
    return;
  }
  if (value instanceof Date) {
    target[prefix] = value.toISOString();
    return;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      target[prefix] = '';
      return;
    }
    for (const [key, child] of entries) {
      flattenValue(child, prefix ? `${prefix}.${key}` : key, target);
    }
    return;
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    target[prefix] = value;
    return;
  }
  target[prefix] = String(value);
}

function genericCsv(data: unknown): string {
  if (Array.isArray(data)) {
    const records = data.map((item) => {
      const record: Record<string, CsvValue> = {};
      flattenValue(item, '', record);
      return record;
    });
    const headers: string[] = [];
    for (const record of records) {
      for (const key of Object.keys(record)) {
        if (!headers.includes(key)) {
          headers.push(key);
        }
      }
    }
    if (headers.length === 0) {
      return '\r\n';
    }
    return toCsv(
      headers,
      records.map((record) => headers.map((header) => record[header] ?? null)),
    );
  }

  if (isRecord(data)) {
    const record: Record<string, CsvValue> = {};
    flattenValue(data, '', record);
    const headers = Object.keys(record);
    if (headers.length === 0) {
      return '\r\n';
    }
    return toCsv(
      headers,
      [headers.map((header) => record[header] ?? null)],
    );
  }

  return toCsv(['value'], [[data === null || data === undefined ? null : String(data)]]);
}

/**
 * CSV formatter for lookup results, bulk reports, history pages, and arbitrary
 * JSON-like data. API envelopes are unwrapped so tabular output is human-useful.
 */
export function formatCsv(input: unknown): string {
  const data = unwrapEnvelope(input);
  if (isBulkResultLike(data)) {
    return bulkCsv(data);
  }
  if (isLookupResultLike(data)) {
    return lookupCsv(data);
  }
  if (isHistoryPageLike(data)) {
    return historyCsv(data);
  }
  return genericCsv(data);
}
