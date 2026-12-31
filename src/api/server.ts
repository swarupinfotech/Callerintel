import 'dotenv/config';
import type { Server } from 'node:http';
import { loadConfig } from '../config';
import { createRuntime, type ApplicationRuntime } from '../runtime';
import { createLogger } from '../utils/logger';
import { serializeError } from '../services/audit.service';
import { createApp } from './app';

export interface RunningServer {
  server: Server;
  runtime: ApplicationRuntime;
  close(): Promise<void>;
}

/**
 * Starts the REST API. Exported so integration tests and embedding code can
 * start and stop it programmatically without process signal handlers.
 */
export async function startServer(env: NodeJS.ProcessEnv = process.env): Promise<RunningServer> {
  const config = loadConfig(env);
  const logger = createLogger({
    level: config.server.logLevel,
    destination: 'stdout',
    name: 'caller-intel-api',
  });
  const runtime = await createRuntime(config, { logger });
  const app = createApp(runtime);

  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(config.server.port, config.server.host);
    instance.once('listening', () => resolve(instance));
    instance.once('error', (error) => reject(error));
  });

  logger.info(
    {
      host: config.server.host,
      port: config.server.port,
      env: config.env,
      provider: runtime.client.providerName,
      simulated: runtime.client.providerSimulated,
      authProvider: runtime.authProvider.kind,
      database: config.database.client,
    },
    'server.started',
  );

  const cleanupTimer = setInterval(() => {
    runtime.cleanup().catch((error: unknown) => {
      logger.error({ err: serializeError(error) }, 'retention.scheduled_cleanup_failed');
    });
  }, config.retention.cleanupIntervalMs);
  cleanupTimer.unref();

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) {
      return closing;
    }
    closing = (async () => {
      clearInterval(cleanupTimer);
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, config.server.shutdownGraceMs);
        forceTimer.unref();
        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        server.closeIdleConnections?.();
      });
      await runtime.close();
      logger.info('server.stopped');
    })();
    return closing;
  };

  return { server, runtime, close };
}

async function main(): Promise<void> {
  let running: RunningServer;
  try {
    running = await startServer(process.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown startup error.';
    process.stderr.write(`CallerIntel API failed to start: ${message}\n`);
    process.exitCode = 1;
    return;
  }

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    running.runtime.logger.info({ signal }, 'server.shutdown_requested');
    running
      .close()
      .catch((error: unknown) => {
        process.stderr.write(
          `CallerIntel API shutdown error: ${error instanceof Error ? error.message : 'unknown error'}\n`,
        );
      })
      .finally(() => {
        process.exitCode = 0;
      });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  void main();
}
