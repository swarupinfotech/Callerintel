import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let cachedVersion: string | undefined;

/**
 * Reads the package version at runtime. This avoids importing package.json into
 * the TypeScript output tree while keeping the CLI and health endpoint in sync
 * with package.json.
 */
export function getVersion(): string {
  if (cachedVersion !== undefined) {
    return cachedVersion;
  }
  try {
    const packagePath = resolve(__dirname, '..', '..', 'package.json');
    const parsed: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'version' in parsed &&
      typeof (parsed as { version?: unknown }).version === 'string'
    ) {
      cachedVersion = (parsed as { version: string }).version;
    } else {
      cachedVersion = '0.0.0';
    }
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}
