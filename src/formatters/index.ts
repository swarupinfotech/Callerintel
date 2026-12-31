import type { OutputFormat } from '../types/caller';
import { formatCsv } from './csv.formatter';
import { formatJson } from './json.formatter';
import { formatText } from './text.formatter';
import { formatXml } from './xml.formatter';
import { formatYaml } from './yaml.formatter';

export interface FormatterOptions {
  /** Root element name used by the XML formatter. Defaults to "response". */
  xmlRoot?: string;
}

export const FORMAT_CONTENT_TYPES: Record<OutputFormat, string> = {
  json: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  yaml: 'application/yaml; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
};

/** Returns the MIME type used when serving a given output format. */
export function contentTypeFor(format: OutputFormat): string {
  return FORMAT_CONTENT_TYPES[format];
}

/** Single common formatter used by the SDK examples, CLI, export command, and REST API. */
export function formatOutput(data: unknown, format: OutputFormat, options: FormatterOptions = {}): string {
  switch (format) {
    case 'json':
      return formatJson(data);
    case 'xml':
      return formatXml(data, options.xmlRoot ? { rootName: options.xmlRoot } : {});
    case 'yaml':
      return formatYaml(data);
    case 'text':
      return formatText(data);
    case 'csv':
      return formatCsv(data);
    default: {
      const unreachable: never = format;
      throw new Error(`Unsupported output format: ${String(unreachable)}`);
    }
  }
}

export { formatCsv, formatJson, formatText, formatXml, formatYaml };
export { escapeCsvCell } from './csv.formatter';
export { escapeXml, sanitizeXmlName } from './xml.formatter';
