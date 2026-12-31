import YAML from 'yaml';
import {
  escapeCsvCell,
  escapeXml,
  formatCsv,
  formatJson,
  formatOutput,
  formatText,
  formatXml,
  formatYaml,
  sanitizeXmlName,
  FORMAT_CONTENT_TYPES,
  contentTypeFor,
} from '../src/formatters';
import {
  AUTHORIZED_PROVIDER_DISCLAIMER,
  SIMULATED_DISCLAIMER,
  normalizeProviderResponse,
  providerLookupResponseSchema,
} from '../src/providers/schema';
import { PhoneValidator } from '../src/validators/phone.validator';
import type { BulkSearchResult } from '../src/types/bulk';
import type { LookupResult } from '../src/types/caller';

const validator = new PhoneValidator('IN');
const indianPhone = validator.parse('9876543210');
const usPhone = validator.parse('+14155552671');

function makeFoundResult(): LookupResult {
  return normalizeProviderResponse(
    indianPhone,
    {
      found: true,
      caller: {
        name: 'Asha <Rao> & Co',
        country: 'IN',
        region: 'India',
      },
      confidence: 0.9,
      dataTimestamp: '2026-01-02T03:04:05+05:30',
      attribution: {
        source: 'Authorized demo partner',
        attribution: 'Demo attribution notice.',
        url: 'https://partner.example.test/terms',
      },
    },
    { name: 'acme-records', simulated: false },
    '2026-01-02T03:05:00.000Z',
  );
}

function makeSimulatedResult(): LookupResult {
  return normalizeProviderResponse(
    indianPhone,
    { found: true, caller: { name: 'Simulated Caller' }, confidence: 0.6 },
    { name: 'mock', simulated: true },
    '2026-01-02T03:05:00.000Z',
  );
}

function makeBulkResult(): BulkSearchResult {
  const found = makeFoundResult();
  const notFound = normalizeProviderResponse(
    usPhone,
    { found: false },
    { name: 'acme-records', simulated: false },
    '2026-01-02T03:05:10.000Z',
  );
  return {
    batchId: 'batch-fixture-1',
    startedAt: '2026-01-02T03:05:00.000Z',
    completedAt: '2026-01-02T03:05:20.000Z',
    batchSize: 2,
    concurrency: 2,
    totalBatches: 2,
    provider: { name: 'acme-records', simulated: false },
    summary: { requested: 5, unique: 3, success: 1, notFound: 1, invalid: 1, duplicate: 1, errors: 1 },
    results: [
      { index: 0, input: '9876543210', status: 'success', phone: indianPhone, result: found },
      {
        index: 1,
        input: 'not-a-number',
        status: 'invalid',
        error: { code: 'INVALID_PHONE_NUMBER', message: 'The phone number is not valid.' },
      },
      { index: 2, input: '+919876543210', status: 'duplicate', duplicateOf: 0, phone: indianPhone },
      {
        index: 3,
        input: '+14155552671',
        status: 'not_found',
        phone: usPhone,
        result: notFound,
      },
      {
        index: 4,
        input: '+14155550123',
        status: 'error',
        phone: validator.parse('+14155550123'),
        error: { code: 'PROVIDER_UNAVAILABLE', message: 'The caller data provider timed out.', retryable: true },
      },
    ],
  };
}

/** Minimal RFC 4180-style parser used to verify formatter output structure. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (char !== '\r') {
      cell += char;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

describe('provider response normalization', () => {
  it('normalizes a found personal caller with attribution, confidence, and disclaimer', () => {
    const result = makeFoundResult();
    expect(result.status).toBe('found');
    expect(result.phone.e164).toBe('+919876543210');
    expect(result.caller).toEqual({
      kind: 'personal',
      displayName: 'Asha <Rao> & Co',
      name: 'Asha <Rao> & Co',
      business: null,
      location: { country: 'IN', region: 'India' },
    });
    expect(result.confidence).toEqual({ score: 0.9, level: 'high' });
    expect(result.dataTimestamp).toBe('2026-01-01T21:34:05.000Z');
    expect(result.provider).toEqual({
      name: 'acme-records',
      source: 'Authorized demo partner',
      attribution: 'Demo attribution notice.',
      url: 'https://partner.example.test/terms',
      retrievedAt: '2026-01-02T03:05:00.000Z',
      simulated: false,
    });
    expect(result.disclaimer).toBe(AUTHORIZED_PROVIDER_DISCLAIMER);
  });

  it('normalizes a business caller', () => {
    const result = normalizeProviderResponse(
      indianPhone,
      {
        found: true,
        caller: {
          name: 'Branch Contact',
          business: { name: 'Example Clinic', category: 'Healthcare', website: 'https://clinic.example.test' },
          region: 'Karnataka',
        },
        confidence: 0.55,
      },
      { name: 'acme-records', simulated: false },
      '2026-01-02T03:05:00.000Z',
    );
    expect(result.caller).toEqual({
      kind: 'business',
      displayName: 'Example Clinic',
      name: null,
      business: { name: 'Example Clinic', category: 'Healthcare', website: 'https://clinic.example.test' },
      location: { country: null, region: 'Karnataka' },
    });
    expect(result.confidence).toEqual({ score: 0.55, level: 'medium' });
    expect(result.dataTimestamp).toBeNull();
    expect(result.provider.source).toBe('acme-records');
    expect(result.provider.url).toBeNull();
  });

  it('normalizes not-found responses and labels simulated providers', () => {
    const notFound = normalizeProviderResponse(
      usPhone,
      { found: false, attribution: { source: 'Partner' } },
      { name: 'acme-records', simulated: false },
      '2026-01-02T03:05:00.000Z',
    );
    expect(notFound.status).toBe('not_found');
    expect(notFound.caller).toBeNull();
    expect(notFound.confidence).toBeNull();
    expect(notFound.dataTimestamp).toBeNull();
    expect(notFound.provider.source).toBe('Partner');

    const simulated = makeSimulatedResult();
    expect(simulated.provider.simulated).toBe(true);
    expect(simulated.disclaimer).toBe(SIMULATED_DISCLAIMER);
    expect(simulated.confidence).toEqual({ score: 0.6, level: 'medium' });
  });

  it.each([
    ['missing caller', { found: true, confidence: 0.5 }],
    ['confidence out of range', { found: true, caller: { name: 'X' }, confidence: 1.5 }],
    ['no name or business', { found: true, caller: { region: 'India' }, confidence: 0.5 }],
    ['unknown top-level key', { found: false, extra: true }],
    ['bad dataTimestamp', { found: true, caller: { name: 'X' }, confidence: 0.5, dataTimestamp: 'yesterday' }],
    ['wrong found type', { found: 'yes' }],
  ])('rejects invalid provider payloads: %s', (_label, payload) => {
    expect(() => providerLookupResponseSchema.parse(payload)).toThrow();
  });
});

describe('structured formatters', () => {
  it('formats indented JSON with a trailing newline', () => {
    const found = makeFoundResult();
    const output = formatJson(found);
    expect(output.endsWith('\n')).toBe(true);
    expect(JSON.parse(output)).toEqual(found);
    expect(output).toContain('\n  "status": "found"');
  });

  it('round-trips through YAML', () => {
    const found = makeFoundResult();
    const yaml = formatYaml(found);
    expect(yaml).toContain('status: found');
    expect(YAML.parse(yaml)).toEqual(JSON.parse(JSON.stringify(found)));
  });

  it('escapes XML text and sanitizes element names', () => {
    expect(escapeXml(`a<b>&"'`)).toBe('a&lt;b&gt;&amp;&quot;&apos;');
    expect(sanitizeXmlName('1bad key')).toBe('_1bad_key');
    expect(sanitizeXmlName('xmlThing')).toBe('_xmlThing');
    expect(sanitizeXmlName('snake_case.ok')).toBe('snake_case.ok');
    expect(sanitizeXmlName('')).toBe('item');

    const xml = formatXml({
      '1bad key': '<a & "b">',
      xmlThing: 'x',
      nothing: null,
      emptyList: [],
      list: [1, 2],
      ctrl: 'a\u0000b',
      ok: true,
      nested: { value: 3 },
    });
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<response>')).toBe(true);
    expect(xml).toContain('<_1bad_key>&lt;a &amp; &quot;b&quot;&gt;</_1bad_key>');
    expect(xml).toContain('<_xmlThing>x</_xmlThing>');
    expect(xml).toContain('<nothing nil="true"/>');
    expect(xml).toContain('<emptyList/>');
    expect(xml).toContain('<list>\n    <item>1</item>\n    <item>2</item>\n  </list>');
    expect(xml).toContain('<ctrl>ab</ctrl>');
    expect(xml).toContain('<ok>true</ok>');
    expect(xml).toContain('<nested>\n    <value>3</value>\n  </nested>');
    expect(xml.endsWith('</response>\n')).toBe(true);
  });

  it('supports a custom XML root and maps formats to content types', () => {
    expect(formatOutput({ a: 1 }, 'xml', { xmlRoot: 'callerintel' })).toContain('<callerintel>');
    expect(Object.keys(FORMAT_CONTENT_TYPES).sort()).toEqual(['csv', 'json', 'text', 'xml', 'yaml']);
    expect(contentTypeFor('json')).toBe('application/json; charset=utf-8');
    expect(contentTypeFor('csv')).toBe('text/csv; charset=utf-8');
    expect(() => formatOutput({}, 'html' as never)).toThrow(/Unsupported output format/);
  });
});

describe('text formatter', () => {
  it('renders a found lookup with attribution and disclaimer', () => {
    const text = formatText(makeFoundResult());
    expect(text).toContain('Caller Intelligence Result');
    expect(text).toContain('Status: FOUND');
    expect(text).toContain('Phone: +91 98765 43210 (E.164: +919876543210)');
    expect(text).toContain('Country: India (IN)');
    expect(text).toContain('Caller: Asha <Rao> & Co [personal]');
    expect(text).toContain('Caller location: India, IN');
    expect(text).toContain('Confidence: HIGH (90%)');
    expect(text).toContain('Provider: acme-records (source: Authorized demo partner)');
    expect(text).toContain(`Disclaimer: ${AUTHORIZED_PROVIDER_DISCLAIMER}`);
    expect(text).not.toContain('SIMULATED');
  });

  it('prominently labels simulated data', () => {
    const text = formatText(makeSimulatedResult());
    expect(text).toContain('** SIMULATED DEVELOPMENT DATA - NOT A REAL CALLER IDENTITY **');
    expect(text).toContain('Provider: mock (source: mock) [SIMULATED]');
    expect(text).toContain('Confidence: MEDIUM (60%)');
  });

  it('renders not-found lookups without inventing a caller', () => {
    const notFound = normalizeProviderResponse(
      usPhone,
      { found: false },
      { name: 'acme-records', simulated: false },
      '2026-01-02T03:05:00.000Z',
    );
    const text = formatText(notFound);
    expect(text).toContain('Status: NOT FOUND');
    expect(text).toContain('Caller: No caller identity was returned by the provider.');
    expect(text).toContain('Confidence: Not available');
  });

  it('renders bulk reports with per-entry lines and summary', () => {
    const text = formatText(makeBulkResult());
    expect(text).toContain('Bulk Lookup Report');
    expect(text).toContain('Batch ID: batch-fixture-1');
    expect(text).toContain('Requested: 5 | Unique: 3 | Found: 1 | Not found: 1 | Invalid: 1 | Duplicate: 1 | Errors: 1');
    expect(text).toContain('[1] FOUND     +919876543210  Asha <Rao> & Co');
    expect(text).toContain('[2] INVALID   not-a-number  (The phone number is not valid.)');
    expect(text).toContain('[3] DUPLICATE +919876543210  (first seen at index 0)');
    expect(text).toContain('[4] NOT FOUND +14155552671');
    expect(text).toContain('[5] ERROR     +14155550123  (PROVIDER_UNAVAILABLE: The caller data provider timed out.)');
  });

  it('renders history pages and unwraps API envelopes', () => {
    const page = {
      items: [
        {
          id: 7,
          numberMasked: '+91********10',
          status: 'found',
          provider: 'acme-records',
          confidence: { score: 0.9, level: 'high' },
          batchId: null,
          lookedUpAt: '2026-01-02T03:05:00.000Z',
          expiresAt: '2026-02-01T03:05:00.000Z',
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    };
    const text = formatText({ success: true, data: page, meta: { requestId: 'r', timestamp: 't' } });
    expect(text).toContain('Lookup History');
    expect(text).toContain('#7 2026-01-02T03:05:00.000Z  FOUND  +91********10  provider=acme-records | confidence high (0.9)');
    expect(text).toContain('caller identities are not stored');
  });

  it('renders generic values including empty collections', () => {
    expect(formatText({ a: 1, nested: { b: [1, 2] }, empty: null })).toBe(
      'a: 1\nnested:\n  b:\n    - 1\n    - 2\nempty: (none)\n',
    );
  });
});

describe('CSV formatter', () => {
  it('escapes quotes, commas, whitespace, and spreadsheet formulas', () => {
    expect(escapeCsvCell('plain')).toBe('plain');
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(escapeCsvCell(' padded ')).toBe('" padded "');
    expect(escapeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('-cmd')).toBe("'-cmd");
    expect(escapeCsvCell('\tcmd')).toBe("'\tcmd");
    expect(escapeCsvCell('-2+3')).toBe('-2+3');
    expect(escapeCsvCell('+14155552671')).toBe('+14155552671');
    expect(escapeCsvCell(5)).toBe('5');
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
  });

  it('renders lookup results with the documented header set', () => {
    const csv = formatCsv(makeFoundResult());
    expect(csv.endsWith('\r\n')).toBe(true);
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual([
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
    ]);
    expect(rows[1]).toEqual([
      'found',
      '+919876543210',
      'IN',
      'India',
      'Asha <Rao> & Co',
      'personal',
      '',
      '',
      '',
      'acme-records',
      'Authorized demo partner',
      '0.9',
      'high',
      '2026-01-01T21:34:05.000Z',
      '2026-01-02T03:05:00.000Z',
      'false',
      AUTHORIZED_PROVIDER_DISCLAIMER,
    ]);
  });

  it('renders bulk reports with one aligned row per input entry', () => {
    const csv = formatCsv(makeBulkResult());
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(6);
    const header = rows[0] as string[];
    expect(header).toEqual([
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
    ]);
    for (const row of rows) {
      expect(row).toHaveLength(header.length);
    }
    const byIndex = new Map(rows.slice(1).map((row) => [row[0], row]));
    expect(byIndex.get('0')?.slice(0, 5)).toEqual(['0', '9876543210', 'success', '+919876543210', 'IN']);
    expect(byIndex.get('0')?.[6]).toBe('Asha <Rao> & Co');
    expect(byIndex.get('0')?.[11]).toBe('acme-records');
    expect(byIndex.get('0')?.[12]).toBe('Authorized demo partner');
    expect(byIndex.get('0')?.[13]).toBe('0.9');
    expect(byIndex.get('1')?.[2]).toBe('invalid');
    expect(byIndex.get('1')?.[3]).toBe('');
    expect(byIndex.get('1')?.[18]).toBe('INVALID_PHONE_NUMBER');
    expect(byIndex.get('1')?.[19]).toBe('The phone number is not valid.');
    expect(byIndex.get('2')?.[2]).toBe('duplicate');
    expect(byIndex.get('2')?.[20]).toBe('0');
    expect(byIndex.get('3')?.[2]).toBe('not_found');
    expect(byIndex.get('3')?.[3]).toBe('+14155552671');
    expect(byIndex.get('4')?.[2]).toBe('error');
    expect(byIndex.get('4')?.[18]).toBe('PROVIDER_UNAVAILABLE');
    expect(byIndex.get('4')?.[19]).toBe('The caller data provider timed out.');
  });

  it('unwraps REST envelopes before rendering tabular CSV', () => {
    const csv = formatCsv({
      success: true,
      data: makeFoundResult(),
      meta: { requestId: 'req-1', timestamp: '2026-01-02T03:05:00.000Z' },
    });
    const rows = parseCsv(csv);
    expect(rows[0]?.[0]).toBe('status');
    expect(rows[1]?.[0]).toBe('found');
  });

  it('renders history pages with metadata columns only', () => {
    const csv = formatCsv({
      items: [
        {
          id: 1,
          numberMasked: '+91********10',
          status: 'found',
          provider: 'acme-records',
          confidence: null,
          batchId: 'batch-1',
          lookedUpAt: '2026-01-02T03:05:00.000Z',
          expiresAt: '2026-02-01T03:05:00.000Z',
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    });
    const rows = parseCsv(csv);
    expect(rows[0]).toEqual([
      'id',
      'number_masked',
      'status',
      'provider',
      'confidence',
      'confidence_level',
      'batch_id',
      'looked_up_at',
      'expires_at',
    ]);
    expect(rows[1]).toEqual([
      '1',
      '+91********10',
      'found',
      'acme-records',
      '',
      '',
      'batch-1',
      '2026-01-02T03:05:00.000Z',
      '2026-02-01T03:05:00.000Z',
    ]);
  });

  it('neutralizes formulas from caller data and falls back to generic flattening', () => {
    const csv = formatCsv([
      {
        name: '=CMD()',
        phone: '+14155552671',
        nested: { note: 'a,b', count: 2 },
        list: [1, 'two'],
      },
    ]);
    const rows = parseCsv(csv);
    expect(rows[0]).toEqual(['name', 'phone', 'nested.note', 'nested.count', 'list']);
    expect(rows[1]).toEqual(["'=CMD()", '+14155552671', 'a,b', '2', '[1,"two"]']);

    expect(formatCsv('just text')).toBe('value\r\njust text\r\n');
    expect(formatCsv([])).toBe('\r\n');
    expect(formatCsv({ ok: true })).toBe('ok\r\ntrue\r\n');
  });
});
