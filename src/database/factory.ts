import type { DatabaseConfig } from '../types/config';
import type { Logger } from '../utils/logger';
import { ConfigurationError } from '../utils/errors';
import { PostgresStorage } from './postgres.storage';
import { SqliteStorage } from './sqlite.storage';
import type { Storage } from './storage.interface';

export function createStorage(config: DatabaseConfig, logger?: Logger): Storage {
  if (config.client === 'sqlite') {
    return new SqliteStorage({
      path: config.sqlitePath,
      ...(logger ? { logger } : {}),
    });
  }
  if (config.client === 'postgres') {
    if (!config.databaseUrl) {
      throw new ConfigurationError('DATABASE_URL is required when DATABASE_CLIENT=postgres.');
    }
    return new PostgresStorage({
      connectionString: config.databaseUrl,
      ssl: config.databaseSsl,
      max: config.poolMax,
      ...(logger ? { logger } : {}),
    });
  }
  throw new ConfigurationError('Unsupported DATABASE_CLIENT. Use sqlite or postgres.');
}
