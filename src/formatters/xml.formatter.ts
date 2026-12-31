import { isRecord } from './detect';

const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Converts arbitrary JSON keys into safe, portable XML element names. */
export function sanitizeXmlName(key: string): string {
  let safe = key.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (safe.length === 0) {
    safe = 'item';
  }
  if (!/^[A-Za-z_]/.test(safe)) {
    safe = `_${safe}`;
  }
  if (/^xml/i.test(safe)) {
    safe = `_${safe}`;
  }
  return safe;
}

function scalarText(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return String(value);
}

function serializeNode(name: string, value: unknown, depth: number): string {
  const indent = '  '.repeat(depth);

  if (value === null || value === undefined) {
    return `${indent}<${name} nil="true"/>`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${indent}<${name}/>`;
    }
    const children = value.map((item) => serializeNode('item', item, depth + 1)).join('\n');
    return `${indent}<${name}>\n${children}\n${indent}</${name}>`;
  }

  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, child]) => typeof child !== 'function' && typeof child !== 'symbol');
    if (entries.length === 0) {
      return `${indent}<${name}/>`;
    }
    const children = entries
      .map(([key, child]) => serializeNode(sanitizeXmlName(key), child, depth + 1))
      .join('\n');
    return `${indent}<${name}>\n${children}\n${indent}</${name}>`;
  }

  if (typeof value === 'function' || typeof value === 'symbol') {
    return `${indent}<${name} nil="true"/>`;
  }

  return `${indent}<${name}>${escapeXml(scalarText(value))}</${name}>`;
}

export interface XmlFormatterOptions {
  rootName?: string;
}

/**
 * Deterministic XML 1.0 formatter for plain JSON-like data. Arrays use
 * repeated <item> elements, null values use nil="true", and control characters
 * that are illegal in XML are removed.
 */
export function formatXml(data: unknown, options: XmlFormatterOptions = {}): string {
  const rootName = sanitizeXmlName(options.rootName ?? 'response');
  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeNode(rootName, data, 0)}\n`;
}
