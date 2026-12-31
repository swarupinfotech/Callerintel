import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { runCli } from '../src/cli/program';
import type { CliIo } from '../src/cli/io';
import {
  FileSessionStore,
  MemorySessionStore,
  resolveSessionFilePath,
} from '../src/cli/session-store';
import {
  inferFormatFromPath,
  parseBulkInputFile,
  resolveRequestedFormat,
} from '../src/cli/commands';
import { baseEnv, createTempDir, TEST_SECRET, type TestEnv } from './helpers';

class FakeIo implements CliIo {
  out = '';
  err = '';
  prompts: string[] = [];
  responder: ((question: string, io: FakeIo) => string | Promise<string>) | undefined;

  write(text: string): void {
    this.out += text;
  }

  writeError(text: string): void {
    this.err += text;
  }

  async prompt(question: string): Promise<string> {
    this.prompts.push(question);
    if (!this.responder) {
      throw new Error(`Unexpected prompt: ${question}`);
    }
    return this.responder(question, this);
  }
}

interface CliHarness {
  dir: string;
  env: TestEnv;
  sessionFile: string;
  dbFile: string;
  cleanup(): void;
}

function createHarness(overrides: TestEnv = {}): CliHarness {
  const temp = createTempDir('caller-intel-cli-');
  const sessionFile = join(temp.dir, 'session.json');
  const dbFile = join(temp.dir, 'callerintel.db');
  const env: TestEnv = {
    ...baseEnv(),
    SQLITE_PATH: dbFile,
    CALLERINTEL_SESSION_FILE: sessionFile,
    ...overrides,
  };
  return { dir: temp.dir, env, sessionFile, dbFile, cleanup: temp.cleanup };
}

async function run(
  args: string[],
  env: TestEnv,
  io: FakeIo = new FakeIo(),
): Promise<{ code: number; out: string; err: string; io: FakeIo }> {
  const code = await runCli(args, { env, io });
  return { code, out: io.out, err: io.err, io };
}

function extractDevelopmentCode(text: string): string {
  const match = /One-time code: (\d{6})/.exec(text);
  if (!match?.[1]) {
    throw new Error(`No development OTP code found in output: ${text}`);
  }
  return match[1];
}

async function loginInteractively(env: TestEnv, identifier = 'user@example.test'): Promise<{ code: number; io: FakeIo }> {
  const io = new FakeIo();
  io.responder = (question, currentIo) => {
    if (question.startsWith('Email address or phone number')) {
      return identifier;
    }
    if (question.startsWith('Enter verification code')) {
      return extractDevelopmentCode(currentIo.err);
    }
    throw new Error(`Unexpected prompt: ${question}`);
  };
  const code = await runCli(['login'], { env, io });
  return { code, io };
}

describe('CLI argument parsing helpers', () => {
  it('resolves format flags and rejects conflicts', () => {
    expect(resolveRequestedFormat({})).toBeUndefined();
    expect(resolveRequestedFormat({ json: true })).toBe('json');
    expect(resolveRequestedFormat({ format: ' YAML ' })).toBe('yaml');
    expect(resolveRequestedFormat({ format: 'csv', csv: true })).toBe('csv');
    expect(() => resolveRequestedFormat({ json: true, xml: true })).toThrow(/only one output format/);
    expect(() => resolveRequestedFormat({ format: 'json', yaml: true })).toThrow(/Conflicting output formats/);
    expect(() => resolveRequestedFormat({ format: 'html' })).toThrow(/Unsupported output format/);
  });

  it('infers export formats from file extensions', () => {
    expect(inferFormatFromPath('out.JSON')).toBe('json');
    expect(inferFormatFromPath('out.xml')).toBe('xml');
    expect(inferFormatFromPath('out.yaml')).toBe('yaml');
    expect(inferFormatFromPath('out.yml')).toBe('yaml');
    expect(inferFormatFromPath('out.csv')).toBe('csv');
    expect(inferFormatFromPath('out.txt')).toBe('text');
    expect(inferFormatFromPath('out.text')).toBe('text');
    expect(inferFormatFromPath('out.dat')).toBeUndefined();
    expect(inferFormatFromPath(undefined)).toBeUndefined();
  });

  it('parses plain-text and JSON bulk input files', () => {
    expect(parseBulkInputFile('\uFEFF# comment\n+919876543210\n\n  +14155552671  \n  # indented comment\n')).toEqual([
      '+919876543210',
      '+14155552671',
    ]);
    expect(parseBulkInputFile('["+919876543210", "+14155552671"]')).toEqual(['+919876543210', '+14155552671']);
    expect(parseBulkInputFile('   \n\n')).toEqual([]);
    expect(() => parseBulkInputFile('[not json')).toThrow(/looks like JSON/);
    expect(() => parseBulkInputFile('{"numbers": []}')).toThrow(/JSON array of phone-number strings/);
    expect(() => parseBulkInputFile('[1, 2]')).toThrow(/must contain a JSON array of phone-number strings/);
  });
});

describe('CLI help, version, and argument errors', () => {
  const env = baseEnv();

  it('prints the version and exits 0', async () => {
    const result = await run(['--version'], env);
    expect(result.code).toBe(0);
    expect(result.out).toBe('1.0.0\n');
    expect(result.err).toBe('');

    const short = await run(['-V'], env);
    expect(short.out).toBe('1.0.0\n');
  });

  it('prints root and command help and exits 0', async () => {
    const root = await run(['--help'], env);
    expect(root.code).toBe(0);
    expect(root.out).toContain('Usage: callerintel [options] [command]');
    for (const command of ['login', 'logout', 'search', 'bulksearch', 'export']) {
      expect(root.out).toContain(command);
    }
    expect(root.out).toContain('Examples:');
    expect(root.out).toContain('callerintel bulksearch numbers.txt --format csv --output report.csv');
    expect(root.out).toContain('Simulated mock data is for development only.');
    // The root description is a single readable paragraph.
    expect(root.out).toContain('Provider-agnostic caller identification CLI.');

    const search = await run(['search', '--help'], env);
    expect(search.code).toBe(0);
    expect(search.out).toContain('Usage: callerintel search [options] <number>');
    for (const flag of [
      '--format <format>',
      '--json',
      '--xml',
      '--yaml',
      '--text',
      '--csv',
      '-o, --output <file>',
      '--default-country <code>',
    ]) {
      expect(search.out).toContain(flag);
    }
    expect(search.out).toContain('callerintel search "+14155550123" --json');

    const bulk = await run(['bulksearch', '--help'], env);
    expect(bulk.code).toBe(0);
    expect(bulk.out).toContain('--batch-size <count>');
    expect(bulk.out).toContain('--concurrency <count>');
    expect(bulk.out).toContain('--quiet');
    expect(bulk.out).not.toContain('--default-country');

    const login = await run(['login', '--help'], env);
    expect(login.code).toBe(0);
    expect(login.out).toContain('--identifier <email-or-phone>');
    expect(login.out).toContain('--code <code>');
    expect(login.out).toContain('Production requires an HTTP OTP provider.');

    const exportHelp = await run(['export', '--help'], env);
    expect(exportHelp.code).toBe(0);
    expect(exportHelp.out).toContain('Usage: callerintel export [options] <results.json>');
    expect(exportHelp.out).not.toContain('--default-country');
  });

  it('reports unknown commands, missing arguments, and invalid options through Commander', async () => {
    const unknown = await run(['frobnicate'], env);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("unknown command 'frobnicate'");
    expect(unknown.err).toContain('(run with --help for usage)');
    expect(unknown.out).toBe('');

    const missing = await run(['search'], env);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("missing required argument 'number'");

    const badBatch = await run(['bulksearch', 'file.txt', '--batch-size', 'abc'], env);
    expect(badBatch.code).toBe(1);
    expect(badBatch.err).toContain('Expected a positive integer.');

    const zeroBatch = await run(['bulksearch', 'file.txt', '--batch-size', '0'], env);
    expect(zeroBatch.code).toBe(1);
    expect(zeroBatch.err).toContain('Expected a positive integer.');

    const badFormat = await run(['search', '+919876543210', '--format', 'html'], env);
    expect(badFormat.code).toBe(1);
    expect(badFormat.err).toContain('Format must be one of: json, xml, yaml, text, csv.');
    expect(badFormat.out).toBe('');
  });
});

describe('CLI session store', () => {
  const sampleSession = {
    token: `cis_${'A'.repeat(43)}`,
    expiresAt: '2026-01-01T01:00:00.000Z',
    user: { id: 7, identifierMasked: 'u***@example.test', role: 'user' as const },
    savedAt: '2026-01-01T00:00:00.000Z',
  };

  it('resolves an explicit session path or the home default', () => {
    expect(resolveSessionFilePath({ CALLERINTEL_SESSION_FILE: '  /tmp/custom-session.json ' })).toContain(
      'custom-session.json',
    );
    expect(resolveSessionFilePath({})).toMatch(/\.callerintel[\\/]session\.json$/);
  });

  it('saves, loads, and clears sessions atomically in a file', async () => {
    const temp = createTempDir('caller-intel-session-');
    try {
      const store = new FileSessionStore(join(temp.dir, 'nested', 'session.json'));
      await expect(store.load()).resolves.toBeNull();
      expect(store.path).toContain('session.json');

      await expect(store.save(sampleSession as never)).resolves.toBeUndefined();
      await expect(store.load()).resolves.toEqual(sampleSession);
      // Overwriting an existing session (rename over existing file) must work.
      await expect(store.save({ ...sampleSession, user: { ...sampleSession.user, id: 8 } } as never)).resolves.toBeUndefined();
      await expect(store.load()).resolves.toMatchObject({ user: { id: 8 } });
      await store.clear();
      await expect(store.load()).resolves.toBeNull();
      await expect(store.clear()).resolves.toBeUndefined();

      await expect(store.save({ ...sampleSession, token: 'not-a-token' } as never)).rejects.toMatchObject({
        code: 'SESSION_STORE_ERROR',
      });
      expect(() => new FileSessionStore('   ')).toThrow(/must not be empty/);
    } finally {
      temp.cleanup();
    }
  });

  it('reports corrupted or invalid session files without echoing contents', async () => {
    const temp = createTempDir('caller-intel-session-');
    try {
      const path = join(temp.dir, 'session.json');
      writeFileSync(path, '{not json', 'utf8');
      const corrupted = new FileSessionStore(path);
      await expect(corrupted.load()).rejects.toMatchObject({
        code: 'SESSION_STORE_ERROR',
        message: expect.stringContaining('corrupted'),
      });

      writeFileSync(path, JSON.stringify({ token: 'cis_short', secret: 'should-not-appear' }), 'utf8');
      try {
        await corrupted.load();
        throw new Error('Expected invalid session to fail.');
      } catch (error) {
        expect((error as Error).message).toContain('invalid');
        expect((error as Error).message).not.toContain('should-not-appear');
      }
    } finally {
      temp.cleanup();
    }
  });

  it('supports an in-memory session store', async () => {
    const store = new MemorySessionStore();
    await expect(store.load()).resolves.toBeNull();
    await store.save(sampleSession);
    const loaded = await store.load();
    expect(loaded).toEqual(sampleSession);
    (loaded as { token: string }).token = 'mutated';
    await expect(store.load()).resolves.toEqual(sampleSession);
    await store.clear();
    await expect(store.load()).resolves.toBeNull();
  });
});

describe('CLI login and logout', () => {
  let harness: CliHarness;

  beforeEach(() => {
    harness = createHarness();
  });

  afterEach(() => {
    harness.cleanup();
  });

  it('explains when a lookup is attempted without a stored session', async () => {
    const search = await run(['search', '+919876543210'], harness.env);
    expect(search.code).toBe(1);
    expect(search.out).toBe('');
    expect(search.err).toBe(
      'Error [CLI_LOGIN_REQUIRED]: No stored CLI session was found. Run "callerintel login" first.\n',
    );
    expect(existsSync(harness.sessionFile)).toBe(false);

    writeFileSync(join(harness.dir, 'numbers.txt'), '+919876543210\n', 'utf8');
    const bulk = await run(['bulksearch', join(harness.dir, 'numbers.txt')], harness.env);
    expect(bulk.code).toBe(1);
    expect(bulk.err).toContain('Error [CLI_LOGIN_REQUIRED]');
  });

  it('logs in interactively with the development OTP provider and stores the session privately', async () => {
    const { code, io } = await loginInteractively(harness.env);
    expect(code).toBe(0);
    expect(io.prompts).toEqual(['Email address or phone number: ', 'Enter verification code: ']);
    expect(io.err).toContain('Development OTP provider active. One-time code: ');
    expect(io.err).toContain('(This code is shown only in non-production environments');
    expect(io.out).toContain('Logged in as u***@example.test.\n');
    expect(io.out).toContain(`Session stored at ${harness.sessionFile}`);
    expect(io.out).toContain('Session expires at ');

    const stored = JSON.parse(readFileSync(harness.sessionFile, 'utf8')) as {
      token: string;
      user: { id: number; identifierMasked: string; role: string };
      expiresAt: string;
      savedAt: string;
    };
    expect(stored.token).toMatch(/^cis_[A-Za-z0-9_-]{32,}$/);
    expect(stored.user).toEqual({ id: 1, identifierMasked: 'u***@example.test', role: 'user' });
    // The session token is never printed to stdout or stderr.
    expect(io.out).not.toContain(stored.token);
    expect(io.err).not.toContain(stored.token);
    expect(io.err).not.toContain('9876543210');

    // A second login replaces the session file.
    const second = await loginInteractively(harness.env, '+919876543210');
    expect(second.code).toBe(0);
    expect(second.io.out).toContain('Logged in as +91******3210.');
    const replaced = JSON.parse(readFileSync(harness.sessionFile, 'utf8')) as { token: string };
    expect(replaced.token).not.toBe(stored.token);
  });

  it('rejects an incorrect OTP supplied via flags and leaves no session behind', async () => {
    const result = await run(['login', '--identifier', 'user@example.test', '--code', '000000'], harness.env);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Error [INVALID_OTP]');
    expect(existsSync(harness.sessionFile)).toBe(false);
  });

  it('rejects an empty identifier without calling the provider', async () => {
    const io = new FakeIo();
    io.responder = () => '   ';
    const result = await run(['login'], harness.env, io);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Error [VALIDATION_ERROR]: An email address or phone number is required to log in.');
    expect(result.err).toContain('  - identifier: Provide --identifier or enter a value when prompted.');
    expect(existsSync(harness.sessionFile)).toBe(false);
  });

  it('reports configuration errors without leaking secrets', async () => {
    const secret = 'provider-secret-value-that-must-not-leak';
    const result = await run(['login', '--identifier', 'user@example.test'], {
      PROVIDER: 'acme-records',
      PROVIDER_BASE_URL: 'https://provider.example.test',
      PROVIDER_API_KEY: secret,
      AUTH_PROVIDER: 'development',
      HASH_SECRET: 'too-short',
      NODE_ENV: 'test',
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain('Error [CONFIGURATION_ERROR]');
    expect(result.err).toContain('HASH_SECRET');
    expect(result.err).not.toContain(secret);
    expect(result.err).not.toContain('too-short');
  });

  it('handles logout without a session, with a live session, and with invalid configuration', async () => {
    const noSession = await run(['logout'], { CALLERINTEL_SESSION_FILE: harness.sessionFile });
    expect(noSession.code).toBe(0);
    expect(noSession.out).toBe('No stored CLI session was found. Nothing to log out.\n');

    await loginInteractively(harness.env);
    const logout = await run(['logout'], harness.env);
    expect(logout.code).toBe(0);
    expect(logout.out).toBe('Logged out. The session was revoked and the local session file was removed.\n');
    expect(existsSync(harness.sessionFile)).toBe(false);

    const afterLogout = await run(['search', '+919876543210'], harness.env);
    expect(afterLogout.code).toBe(1);
    expect(afterLogout.err).toContain('Error [CLI_LOGIN_REQUIRED]');

    // Logout still clears the local file when configuration is unavailable.
    await loginInteractively(harness.env);
    const brokenConfig = await run(['logout'], { CALLERINTEL_SESSION_FILE: harness.sessionFile });
    expect(brokenConfig.code).toBe(0);
    expect(existsSync(harness.sessionFile)).toBe(false);
    expect(brokenConfig.out).toBe('');
    expect(brokenConfig.err).toContain('Removed the local session file, but the server-side session could not be revoked');
    expect(brokenConfig.err).toContain('configuration could not be loaded');
  });

  it('cleans up corrupted session files on logout and reports them on search', async () => {
    writeFileSync(harness.sessionFile, '{broken', 'utf8');
    const search = await run(['search', '+919876543210'], harness.env);
    expect(search.code).toBe(1);
    expect(search.err).toContain('Error [SESSION_STORE_ERROR]');
    expect(search.err).toContain('corrupted');
    // Searching does not delete the file; logout resets it explicitly.
    expect(existsSync(harness.sessionFile)).toBe(true);

    const cleanup = await run(['logout'], harness.env);
    expect(cleanup.code).toBe(0);
    expect(cleanup.out).toBe(
      'Removed the corrupted local session file. No server-side session could be revoked.\n',
    );
    expect(existsSync(harness.sessionFile)).toBe(false);
  });

  it('removes and rejects an expired stored session', async () => {
    await loginInteractively(harness.env);
    const stored = JSON.parse(readFileSync(harness.sessionFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(harness.sessionFile, JSON.stringify({ ...stored, expiresAt: '2020-01-01T00:00:00.000Z' }), 'utf8');

    const result = await run(['search', '+919876543210'], harness.env);
    expect(result.code).toBe(1);
    expect(result.err).toBe(
      'Error [SESSION_EXPIRED]: Your stored CLI session has expired. Run "callerintel login" again.\n',
    );
    expect(existsSync(harness.sessionFile)).toBe(false);
  });

  it('removes and rejects a locally valid but server-rejected session token', async () => {
    await loginInteractively(harness.env);
    const stored = JSON.parse(readFileSync(harness.sessionFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      harness.sessionFile,
      JSON.stringify({ ...stored, token: `cis_${'B'.repeat(43)}` }),
      'utf8',
    );

    const result = await run(['search', '+919876543210'], harness.env);
    expect(result.code).toBe(1);
    expect(result.err).toBe(
      'Error [SESSION_EXPIRED]: Your stored CLI session is no longer valid. Run "callerintel login" again.\n',
    );
    expect(existsSync(harness.sessionFile)).toBe(false);
  });
});

describe('CLI search, bulksearch, and export', () => {
  let harness: CliHarness;

  beforeAll(async () => {
    harness = createHarness();
    const login = await loginInteractively(harness.env);
    if (login.code !== 0) {
      throw new Error(`CLI test login failed: ${login.io.err}`);
    }
    expect(existsSync(harness.sessionFile)).toBe(true);
  });

  afterAll(() => {
    harness.cleanup();
  });

  it('searches in text format by default and labels simulated data', async () => {
    const result = await run(['search', '9876543210'], harness.env);
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('Caller Intelligence Result');
    expect(result.out).toContain('SIMULATED DEVELOPMENT DATA');
    expect(result.out).toContain('Status: FOUND');
    expect(result.out).toContain('Phone: +91 98765 43210 (E.164: +919876543210)');
    expect(result.out).toContain('Caller: Simulated Caller [personal]');
    expect(result.out).toContain('Provider: mock');
    expect(result.out).toContain('[SIMULATED]');
  });

  it('supports --default-country and all structured formats', async () => {
    const us = await run(['search', '4155552671', '--default-country', 'us', '--json'], harness.env);
    expect(us.code).toBe(0);
    const parsed = JSON.parse(us.out) as {
      status: string;
      phone: { e164: string; country: string };
      provider: { simulated: boolean; name: string };
    };
    expect(parsed.status).toBe('found');
    expect(parsed.phone).toMatchObject({ e164: '+14155552671', country: 'US' });
    expect(parsed.provider).toMatchObject({ simulated: true, name: 'mock' });

    const xml = await run(['search', '+919876543210', '--xml'], harness.env);
    expect(xml.code).toBe(0);
    expect(xml.out.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<response>')).toBe(true);
    expect(xml.out).toContain('<status>found</status>');
    expect(xml.out.endsWith('</response>\n')).toBe(true);

    const yaml = await run(['search', '+919876543210', '--format', 'yaml'], harness.env);
    expect(yaml.code).toBe(0);
    expect(YAML.parse(yaml.out)).toMatchObject({ status: 'found', phone: { e164: '+919876543210' } });

    const csv = await run(['search', '+919876543210', '--csv'], harness.env);
    expect(csv.code).toBe(0);
    const lines = csv.out.trimEnd().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]?.startsWith('status,e164,country,region,display_name,')).toBe(true);
    expect(lines[1]?.startsWith('found,+919876543210,IN,India,Simulated Caller,')).toBe(true);

    const textFlag = await run(['search', '+919876543210', '--format', 'json', '--json'], harness.env);
    expect(textFlag.code).toBe(0);
    expect(JSON.parse(textFlag.out)).toMatchObject({ status: 'found' });
  });

  it('writes search output atomically to a file and confirms on stderr', async () => {
    const outFile = join(harness.dir, 'lookup-result.yaml');
    const result = await run(['search', '+919876543210', '--yaml', '--output', outFile], harness.env);
    expect(result.code).toBe(0);
    expect(result.out).toBe('');
    expect(result.err).toBe(`Wrote YAML lookup result to ${outFile}\n`);
    expect(YAML.parse(readFileSync(outFile, 'utf8'))).toMatchObject({
      status: 'found',
      phone: { e164: '+919876543210' },
    });
  });

  it('rejects conflicting format flags and invalid phone numbers', async () => {
    const conflict = await run(['search', '+919876543210', '--json', '--xml'], harness.env);
    expect(conflict.code).toBe(1);
    expect(conflict.out).toBe('');
    expect(conflict.err).toBe(
      'Error [VALIDATION_ERROR]: Choose only one output format flag.\n' +
        '  - format: Combine at most one of --json, --xml, --yaml, --text, and --csv.\n',
    );

    const formatConflict = await run(['search', '+919876543210', '--format', 'yaml', '--csv'], harness.env);
    expect(formatConflict.code).toBe(1);
    expect(formatConflict.err).toContain('Error [VALIDATION_ERROR]: Conflicting output formats were requested.');
    expect(formatConflict.err).toContain('--format yaml conflicts with --csv');

    const invalid = await run(['search', 'definitely-not-a-number'], harness.env);
    expect(invalid.code).toBe(1);
    expect(invalid.out).toBe('');
    expect(invalid.err).toContain('Error [VALIDATION_ERROR]: Invalid phone number.');
    expect(invalid.out).toBe('');
  });

  it('bulk searches a text file with dedupe, progress, and JSON output', async () => {
    const file = join(harness.dir, 'numbers.txt');
    writeFileSync(
      file,
      ['# Sample list', '', '+919876543210', '9876543210', 'not-a-number', '+14155552671', '  +91 98765 43210  '].join('\n'),
      'utf8',
    );

    const result = await run(['bulksearch', file, '--batch-size', '1', '--concurrency', '2'], harness.env);
    expect(result.code).toBe(0);
    expect(result.err).toContain('Progress: 5/5 (100%)');
    expect(result.err).toContain('found 2, not found 0, invalid 1, duplicate 2, errors 0');
    expect(result.err).not.toContain('9876543210');

    const report = JSON.parse(result.out) as {
      batchId: string;
      batchSize: number;
      concurrency: number;
      totalBatches: number;
      provider: { name: string; simulated: boolean };
      summary: Record<string, number>;
      results: Array<{ index: number; input: string; status: string; duplicateOf?: number }>;
    };
    expect(report.batchSize).toBe(1);
    expect(report.concurrency).toBe(1);
    expect(report.totalBatches).toBe(2);
    expect(report.provider).toEqual({ name: 'mock', simulated: true });
    expect(report.summary).toEqual({
      requested: 5,
      unique: 2,
      success: 2,
      notFound: 0,
      invalid: 1,
      duplicate: 2,
      errors: 0,
    });
    expect(report.results.map((entry) => entry.status)).toEqual([
      'success',
      'duplicate',
      'invalid',
      'success',
      'duplicate',
    ]);
    expect(report.results[1]).toMatchObject({ duplicateOf: 0, input: '9876543210' });
    expect(report.results[4]).toMatchObject({ duplicateOf: 0 });
  });

  it('bulk searches a JSON array input, writes CSV, and supports --quiet', async () => {
    const file = join(harness.dir, 'numbers.json');
    writeFileSync(file, JSON.stringify(['+919876543210', '+14155552671', 'bad-entry']), 'utf8');
    const outFile = join(harness.dir, 'report.csv');

    const result = await run(
      ['bulksearch', file, '--quiet', '--csv', '--batch-size', '2', '--concurrency', '2', '--output', outFile],
      harness.env,
    );
    expect(result.code).toBe(0);
    expect(result.out).toBe('');
    expect(result.err).toBe(`Wrote CSV report for 3 entries to ${outFile}\n`);
    expect(result.err).not.toContain('Progress:');

    const rows = readFileSync(outFile, 'utf8').trimEnd().split('\r\n');
    expect(rows).toHaveLength(4);
    expect(rows[0]?.startsWith('index,input,status,e164,')).toBe(true);
    expect(rows[1]?.startsWith('0,+919876543210,success,+919876543210,IN,India,Simulated Caller')).toBe(true);
    expect(rows[2]?.startsWith('1,+14155552671,success,+14155552671,US,United States,Simulated Caller')).toBe(true);
    expect(rows[3]?.startsWith('2,bad-entry,invalid,,,,,')).toBe(true);
    expect(rows[3]).toContain('INVALID_PHONE_NUMBER');

    // Non-quiet output prints throttled progress lines.
    const loud = await run(['bulksearch', file, '--batch-size', '1', '--concurrency', '1'], harness.env);
    expect(loud.code).toBe(0);
    const progressLines = loud.err.trim().split('\n').filter((line) => line.startsWith('Progress:'));
    expect(progressLines.length).toBeGreaterThanOrEqual(2);
    expect(progressLines[progressLines.length - 1]).toBe(
      'Progress: 3/3 (100%) - found 2, not found 0, invalid 1, duplicate 0, errors 0',
    );
  });

  it('rejects empty, missing, or malformed bulk input files and out-of-range batch options', async () => {
    const empty = join(harness.dir, 'empty.txt');
    writeFileSync(empty, '# only comments\n\n', 'utf8');
    const emptyResult = await run(['bulksearch', empty], harness.env);
    expect(emptyResult.code).toBe(1);
    expect(emptyResult.err).toContain('Error [VALIDATION_ERROR]: The bulk input file does not contain any phone numbers.');
    expect(emptyResult.out).toBe('');

    const missing = await run(['bulksearch', join(harness.dir, 'does-not-exist.txt')], harness.env);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('Error [VALIDATION_ERROR]: Could not read bulk input file');
    expect(missing.err).toContain('ENOENT');

    const malformed = join(harness.dir, 'bad.json');
    writeFileSync(malformed, '{"numbers": ["+919876543210"]}', 'utf8');
    const malformedResult = await run(['bulksearch', malformed], harness.env);
    expect(malformedResult.code).toBe(1);
    expect(malformedResult.err).toContain('must contain a JSON array of phone-number strings');

    const valid = join(harness.dir, 'one.txt');
    writeFileSync(valid, '+919876543210\n', 'utf8');
    const bigBatch = await run(['bulksearch', valid, '--batch-size', '31'], harness.env);
    expect(bigBatch.code).toBe(1);
    expect(bigBatch.err).toContain('Error [VALIDATION_ERROR]');
    expect(bigBatch.err).toContain('batchSize cannot exceed 30');

    const bigConcurrency = await run(['bulksearch', valid, '--concurrency', '11'], harness.env);
    expect(bigConcurrency.code).toBe(1);
    expect(bigConcurrency.err).toContain('concurrency cannot exceed 10');
  });

  it('exports saved results in every format and unwraps API envelopes', async () => {
    const resultsFile = join(harness.dir, 'search-results.json');
    const searched = await run(['search', '+14155552671', '--json', '--output', resultsFile], harness.env);
    expect(searched.code).toBe(0);

    const inferredDefault = await run(['export', resultsFile], harness.env);
    expect(inferredDefault.code).toBe(0);
    expect(inferredDefault.out).toContain('Caller Intelligence Result');
    expect(inferredDefault.out).toContain('Status: FOUND');
    expect(inferredDefault.out).toContain('SIMULATED DEVELOPMENT DATA');

    const yaml = await run(['export', resultsFile, '--yaml'], harness.env);
    expect(yaml.code).toBe(0);
    expect(YAML.parse(yaml.out)).toMatchObject({ status: 'found', phone: { e164: '+14155552671' } });

    const json = await run(['export', resultsFile, '--format', 'json'], harness.env);
    expect(JSON.parse(json.out)).toMatchObject({ status: 'found' });

    const xml = await run(['export', resultsFile, '--xml'], harness.env);
    expect(xml.code).toBe(0);
    expect(xml.out.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<callerintel>')).toBe(true);
    expect(xml.out).toContain('<status>found</status>');

    const csvFile = join(harness.dir, 'exported.csv');
    const csv = await run(['export', resultsFile, '--output', csvFile], harness.env);
    expect(csv.code).toBe(0);
    expect(csv.out).toBe('');
    expect(csv.err).toBe(`Wrote CSV export to ${csvFile}\n`);
    expect(readFileSync(csvFile, 'utf8').split('\r\n')[0]?.startsWith('status,e164,country,')).toBe(true);

    // Explicit --format overrides the output extension.
    const jsonAsYamlExtension = join(harness.dir, 'explicit.yaml');
    const explicit = await run(['export', resultsFile, '--json', '--output', jsonAsYamlExtension], harness.env);
    expect(explicit.code).toBe(0);
    expect(JSON.parse(readFileSync(jsonAsYamlExtension, 'utf8'))).toMatchObject({ status: 'found' });

    // Bulk JSON results export to CSV and XML.
    const bulkFile = join(harness.dir, 'bulk-results.json');
    const bulk = await run(
      ['bulksearch', join(harness.dir, 'numbers.json'), '--quiet', '--output', bulkFile],
      harness.env,
    );
    expect(bulk.code).toBe(0);
    const bulkCsv = await run(['export', bulkFile, '--output', join(harness.dir, 'bulk.csv')], harness.env);
    expect(bulkCsv.code).toBe(0);
    expect(readFileSync(join(harness.dir, 'bulk.csv'), 'utf8').trimEnd().split('\r\n')).toHaveLength(4);

    // REST API success envelopes are unwrapped.
    const envelopeFile = join(harness.dir, 'api-response.json');
    writeFileSync(
      envelopeFile,
      JSON.stringify({
        success: true,
        data: { status: 'found', phone: { e164: '+14155552671' }, caller: { displayName: 'API Caller' } },
        meta: { requestId: 'req-12345678', timestamp: '2026-01-01T00:00:00.000Z' },
      }),
      'utf8',
    );
    const envelopeXml = await run(['export', envelopeFile, '--xml'], harness.env);
    expect(envelopeXml.code).toBe(0);
    expect(envelopeXml.out.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<callerintel>')).toBe(true);
    expect(envelopeXml.out).toContain('<displayName>API Caller</displayName>');
    expect(envelopeXml.out).not.toContain('<success>');

    // JSON arrays are accepted as top-level values.
    const arrayFile = join(harness.dir, 'array.json');
    writeFileSync(arrayFile, JSON.stringify([{ name: 'A', phone: '+14155552671' }]), 'utf8');
    const arrayCsv = await run(['export', arrayFile, '--csv'], harness.env);
    expect(arrayCsv.code).toBe(0);
    expect(arrayCsv.out).toContain('name,phone\r\nA,+14155552671\r\n');
  });

  it('rejects invalid export inputs with clear errors', async () => {
    const errorEnvelope = join(harness.dir, 'error-envelope.json');
    writeFileSync(
      errorEnvelope,
      JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'nope' }, meta: {} }),
      'utf8',
    );
    const errorResult = await run(['export', errorEnvelope], harness.env);
    expect(errorResult.code).toBe(1);
    expect(errorResult.out).toBe('');
    expect(errorResult.err).toContain(
      'Error [VALIDATION_ERROR]: The results file contains an API error envelope, not lookup results.',
    );

    const invalidJson = join(harness.dir, 'invalid.json');
    writeFileSync(invalidJson, '{oops', 'utf8');
    const invalidResult = await run(['export', invalidJson], harness.env);
    expect(invalidResult.code).toBe(1);
    expect(invalidResult.err).toContain('does not contain valid JSON');

    const scalar = join(harness.dir, 'scalar.json');
    writeFileSync(scalar, '"just a string"', 'utf8');
    const scalarResult = await run(['export', scalar], harness.env);
    expect(scalarResult.code).toBe(1);
    expect(scalarResult.err).toContain('must contain a JSON object or array');

    const missing = await run(['export', join(harness.dir, 'missing.json')], harness.env);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('Error [VALIDATION_ERROR]: Could not read results file');

    // export works without any configuration or session.
    const good = join(harness.dir, 'good.json');
    writeFileSync(good, JSON.stringify({ status: 'found' }), 'utf8');
    const noConfig = await run(['export', good, '--json'], {});
    expect(noConfig.code).toBe(0);
    expect(JSON.parse(noConfig.out)).toEqual({ status: 'found' });

    const conflict = await run(['export', good, '--json', '--yaml'], harness.env);
    expect(conflict.code).toBe(1);
    expect(conflict.out).toBe('');
    expect(conflict.err).toContain('Choose only one output format flag.');

    // A success envelope without a data member is not treated as results.
    const incomplete = join(harness.dir, 'incomplete-envelope.json');
    writeFileSync(incomplete, JSON.stringify({ success: true, meta: {} }), 'utf8');
    const incompleteResult = await run(['export', incomplete, '--json'], harness.env);
    expect(incompleteResult.code).toBe(0);
    expect(JSON.parse(incompleteResult.out)).toEqual({ success: true, meta: {} });
  });
});

describe('CLI defaults and environment isolation', () => {
  it('uses the documented defaults for the development flow', async () => {
    const harness = createHarness(undefined);
    try {
      const login = await loginInteractively(harness.env, '+919876543210');
      expect(login.code).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  it('does not require HASH_SECRET for help or version output', async () => {
    const version = await run(['--version'], {});
    expect(version.code).toBe(0);
    expect(version.out).toBe('1.0.0\n');
    const help = await run(['--help'], { HASH_SECRET: TEST_SECRET });
    expect(help.code).toBe(0);
  });
});
