import { loadConfig } from '../config';
import { createRuntime, type ApplicationRuntime } from '../runtime';
import { createLogger } from '../utils/logger';
import type { AppConfig } from '../types/config';
import { FileSessionStore, resolveSessionFilePath, type SessionStore } from './session-store';

export interface CliServices {
  config: AppConfig;
  runtime: ApplicationRuntime;
  sessionStore: SessionStore;
}

export type CliEnvironment = Record<string, string | undefined>;

/**
 * Builds the CLI service graph from environment configuration. Caller owns the
 * returned runtime and should call runtime.close() when finished.
 */
export async function createCliServices(
  env: CliEnvironment = process.env,
  options: { sessionStore?: SessionStore } = {},
): Promise<CliServices> {
  const config = loadConfig(env);
  // CLI logs default to silent to keep stdout/stderr clean for scripts.
  const logger = createLogger({
    level: env.CALLERINTEL_CLI_LOG_LEVEL?.trim() || 'silent',
    destination: 'stderr',
    name: 'caller-intel-cli',
  });
  const runtime = await createRuntime(config, { logger });
  const sessionStore =
    options.sessionStore ?? new FileSessionStore(resolveSessionFilePath(env));
  return { config, runtime, sessionStore };
}
