import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config';
import { createRuntime, type ApplicationRuntime, type RuntimeOptions } from '../src/runtime';
import { silentLogger } from '../src/utils/logger';

export const TEST_SECRET = 'unit-test-hash-secret-0123456789abcdefghijklmnopqrstuvwxyz';
export const STRONG_PRODUCTION_SECRET = 'k7Qm2Zx9Lp4Vt8Rw3Ny6Hc1Jf5Bd0Gs7Ua2Ke9Pi4Mo6Tx1Qw8Er3';

export const API_KEYS = {
  full: { id: 'full-key', secret: 'full-key-secret-0123456789abcdef' },
  searchOnly: { id: 'search-only', secret: 'search-only-secret-0123456789abcd' },
  bulkOnly: { id: 'bulk-only', secret: 'bulk-only-secret-0123456789abcdef' },
  historyOnly: { id: 'history-only', secret: 'history-only-secret-0123456789ab' },
} as const;

export function apiKeysEnv(): string {
  return [
    `${API_KEYS.full.id}:${API_KEYS.full.secret}:search|bulk|history`,
    `${API_KEYS.searchOnly.id}:${API_KEYS.searchOnly.secret}:search`,
    `${API_KEYS.bulkOnly.id}:${API_KEYS.bulkOnly.secret}:bulk|history`,
    `${API_KEYS.historyOnly.id}:${API_KEYS.historyOnly.secret}:history`,
  ].join(';');
}

export type TestEnv = Record<string, string | undefined>;

/** Minimal fully valid development/test configuration using the synthetic mock provider. */
export function baseEnv(overrides: TestEnv = {}): TestEnv {
  return {
    NODE_ENV: 'test',
    HASH_SECRET: TEST_SECRET,
    PROVIDER: 'mock',
    ALLOW_MOCK_PROVIDER: 'true',
    AUTH_PROVIDER: 'development',
    SQLITE_PATH: ':memory:',
    DEFAULT_COUNTRY: 'IN',
    CALLERINTEL_API_KEYS: apiKeysEnv(),
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

export function createTempDir(prefix = 'caller-intel-test-'): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function createTestRuntime(
  overrides: TestEnv = {},
  options: RuntimeOptions = {},
): Promise<ApplicationRuntime> {
  const config = loadConfig(baseEnv(overrides));
  return createRuntime(config, { logger: silentLogger(), ...options });
}
