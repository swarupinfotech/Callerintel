import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { createApp } from '../src/api/app';
import { createTestRuntime, baseEnv, createTempDir, type TestEnv } from './helpers';

jest.setTimeout(90_000);

const REPO_ROOT = join(__dirname, '..');

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function toProcessEnv(overrides: TestEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function spawnCli(args: string[], env: TestEnv): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', ...args], {
      cwd: REPO_ROOT,
      env: toProcessEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    child.stdin?.end();
  });
}

function spawnInteractiveLogin(env: TestEnv, identifier: string): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/cli/index.ts', 'login', '--identifier', identifier],
      {
        cwd: REPO_ROOT,
        env: toProcessEnv(env),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let sentCode = false;
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
      if (!sentCode) {
        const match = /One-time code: (\d{6})/.exec(stderr);
        if (match?.[1]) {
          sentCode = true;
          child.stdin?.write(`${match[1]}\n`);
        }
      }
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

function createHarness(): {
  dir: string;
  env: TestEnv;
  sessionFile: string;
  dbFile: string;
  cleanup(): void;
} {
  const temp = createTempDir('caller-intel-phase2-cli-');
  const sessionFile = join(temp.dir, 'session.json');
  const dbFile = join(temp.dir, 'callerintel.db');
  const env: TestEnv = {
    ...baseEnv(),
    SQLITE_PATH: dbFile,
    CALLERINTEL_SESSION_FILE: sessionFile,
    CALLERINTEL_CLI_LOG_LEVEL: 'silent',
  };
  return { dir: temp.dir, env, sessionFile, dbFile, cleanup: temp.cleanup };
}

function extractSecret(output: string): string {
  const match = /Secret \(shown once, store securely\): (cik_[A-Za-z0-9_-]+)/.exec(output);
  if (!match?.[1]) {
    throw new Error(`Could not find created API key secret in output:\n${output}`);
  }
  return match[1];
}

describe('Phase 2 CLI end-to-end processes', () => {
  it('logs in with an interactive dev OTP, searches with a real session file, and logs out of all sessions', async () => {
    const harness = createHarness();
    try {
      const login = await spawnInteractiveLogin(harness.env, 'e2e@example.test');
      expect(login.code).toBe(0);
      expect(login.stderr).toContain('Development OTP provider active. One-time code: ');
      expect(login.stdout).toContain('Logged in as e***@example.test.');
      expect(existsSync(harness.sessionFile)).toBe(true);
      const stored = JSON.parse(readFileSync(harness.sessionFile, 'utf8')) as { token: string };
      expect(stored.token).toMatch(/^cis_/);
      expect(login.stdout).not.toContain(stored.token);
      expect(login.stderr).not.toContain(stored.token);

      const search = await spawnCli(['search', '+919876543210', '--json'], harness.env);
      expect(search.code).toBe(0);
      expect(search.stderr).toBe('');
      const result = JSON.parse(search.stdout) as Record<string, any>;
      expect(result).toMatchObject({
        status: 'found',
        phone: { e164: '+919876543210', country: 'IN' },
        caller: { kind: 'personal', displayName: 'Simulated Caller' },
        provider: { name: 'mock', simulated: true, source: 'Development mock provider' },
      });
      expect(result.disclaimer).toMatch(/Simulated development data/);

      const logout = await spawnCli(['logout', '--all'], harness.env);
      expect(logout.code).toBe(0);
      expect(logout.stdout).toContain('Logged out all sessions (1 revoked).');
      expect(logout.stdout).toContain('rotate HASH_SECRET');
      expect(existsSync(harness.sessionFile)).toBe(false);

      const afterLogout = await spawnCli(['search', '+919876543210'], harness.env);
      expect(afterLogout.code).toBe(1);
      expect(afterLogout.stderr).toContain('Error [CLI_LOGIN_REQUIRED]');
    } finally {
      harness.cleanup();
    }
  });

  it('creates, lists, rotates, and revokes durable API keys via the CLI against a shared database', async () => {
    const harness = createHarness();
    let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
    try {
      const help = await spawnCli(['apikeys', '--help'], harness.env);
      expect(help.code).toBe(0);
      for (const subcommand of ['create', 'list', 'rotate', 'revoke']) {
        expect(help.stdout).toContain(subcommand);
      }

      const created = await spawnCli(
        [
          'apikeys',
          'create',
          '--id',
          'e2e-key',
          '--name',
          'E2E Key',
          '--scopes',
          'search,history',
          '--expires-in-days',
          '2',
        ],
        harness.env,
      );
      expect(created.code).toBe(0);
      expect(created.stderr).toBe('');
      expect(created.stdout).toContain('Created API key e2e-key.');
      expect(created.stdout).toContain('Scopes: search, history');
      const firstSecret = extractSecret(created.stdout);
      expect(firstSecret).toMatch(/^cik_[A-Za-z0-9_-]{32,}$/);

      const listed = await spawnCli(['apikeys', 'list'], harness.env);
      expect(listed.code).toBe(0);
      const metadata = JSON.parse(listed.stdout) as Array<Record<string, unknown>>;
      expect(metadata).toHaveLength(1);
      expect(metadata[0]).toMatchObject({
        id: 'e2e-key',
        name: 'E2E Key',
        scopes: ['search', 'history'],
        revokedAt: null,
        lastUsedAt: null,
        expiresAt: expect.any(String),
      });
      expect(JSON.stringify(metadata)).not.toContain(firstSecret);
      expect(JSON.stringify(metadata)).not.toContain('secretHash');

      // A reserved environment-configured key id is rejected with a clear error.
      const reserved = await spawnCli(
        ['apikeys', 'create', '--id', 'full-key', '--scopes', 'search'],
        harness.env,
      );
      expect(reserved.code).toBe(1);
      expect(reserved.stderr).toContain('Error [API_KEY_EXISTS]');

      const duplicate = await spawnCli(
        ['apikeys', 'create', '--id', 'e2e-key', '--scopes', 'search'],
        harness.env,
      );
      expect(duplicate.code).toBe(1);
      expect(duplicate.stderr).toContain('Error [API_KEY_EXISTS]');

      const invalidScope = await spawnCli(
        ['apikeys', 'create', '--id', 'bad-scope-key', '--scopes', 'root'],
        harness.env,
      );
      expect(invalidScope.code).toBe(1);
      expect(invalidScope.stderr).toContain('Error [VALIDATION_ERROR]');

      runtime = await createTestRuntime(
        { SQLITE_PATH: harness.dbFile },
        { cleanupOnStart: false },
      );
      const app = createApp(runtime);

      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', firstSecret)
        .send({ number: '+919876543210' })
        .expect(200);

      const bulkDenied = await request(app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', firstSecret)
        .send({ numbers: ['+919876543210'] });
      expect(bulkDenied.status).toBe(403);
      expect(bulkDenied.body.error.code).toBe('INSUFFICIENT_SCOPE');

      const listAfterUse = await spawnCli(['apikeys', 'list'], harness.env);
      const usedMetadata = JSON.parse(listAfterUse.stdout) as Array<Record<string, unknown>>;
      expect(usedMetadata[0]?.lastUsedAt).toEqual(expect.any(String));

      const rotated = await spawnCli(['apikeys', 'rotate', 'e2e-key'], harness.env);
      expect(rotated.code).toBe(0);
      expect(rotated.stdout).toContain('Rotated API key e2e-key.');
      const secondSecret = extractSecret(rotated.stdout);
      expect(secondSecret).not.toBe(firstSecret);

      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', firstSecret)
        .send({ number: '+919876543210' })
        .expect(401);
      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', secondSecret)
        .send({ number: '+919876543210' })
        .expect(200);

      const revoked = await spawnCli(['apikeys', 'revoke', 'e2e-key'], harness.env);
      expect(revoked.code).toBe(0);
      expect(revoked.stdout).toContain('Revoked API key e2e-key at ');
      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', secondSecret)
        .send({ number: '+919876543210' })
        .expect(401);

      const rotateRevoked = await spawnCli(['apikeys', 'rotate', 'e2e-key'], harness.env);
      expect(rotateRevoked.code).toBe(1);
      expect(rotateRevoked.stderr).toContain('Error [API_KEY_REVOKED]');
    } finally {
      await runtime?.close();
      harness.cleanup();
    }
  });
});
