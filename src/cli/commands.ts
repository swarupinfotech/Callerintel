import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  AuthenticationError,
  SessionStoreError,
  ValidationError,
  isAppError,
} from '../utils/errors';
import { formatOutput } from '../formatters';
import { isRecord } from '../formatters/detect';
import { OUTPUT_FORMATS, type OutputFormat } from '../types/caller';
import type { PublicUser, Scope } from '../types/auth';
import { resolveRequestId } from '../utils/request-id';
import { writeFileAtomic } from '../utils/file';
import { getVersion } from '../utils/version';
import type { CliIo } from './io';
import type { CliEnvironment } from './services';
import { createCliServices } from './services';
import {
  FileSessionStore,
  resolveSessionFilePath,
  type SessionStore,
  type StoredSession,
} from './session-store';

export interface FormatCliOptions {
  format?: string;
  json?: boolean;
  xml?: boolean;
  yaml?: boolean;
  text?: boolean;
  csv?: boolean;
  output?: string;
}

export interface LoginCliOptions {
  identifier?: string;
  code?: string;
}

export interface SearchCliOptions extends FormatCliOptions {
  defaultCountry?: string;
}

export interface BulkSearchCliOptions extends FormatCliOptions {
  batchSize?: number;
  concurrency?: number;
  quiet?: boolean;
}

export interface ExportCliOptions extends FormatCliOptions {}

export interface ApiKeyCreateCliOptions {
  id?: string;
  name?: string;
  scopes?: string;
  expiresInDays?: number;
}

export interface CliCommandContext {
  env: CliEnvironment;
  io: CliIo;
}

const FORMAT_FLAGS: ReadonlyArray<{ key: 'json' | 'xml' | 'yaml' | 'text' | 'csv'; format: OutputFormat }> = [
  { key: 'json', format: 'json' },
  { key: 'xml', format: 'xml' },
  { key: 'yaml', format: 'yaml' },
  { key: 'text', format: 'text' },
  { key: 'csv', format: 'csv' },
];

export function isOutputFormat(value: unknown): value is OutputFormat {
  return typeof value === 'string' && (OUTPUT_FORMATS as readonly string[]).includes(value);
}

/**
 * Resolves --format and the --json/--xml/--yaml/--text/--csv shorthand flags.
 * Conflicting selections are rejected rather than silently picking one.
 */
export function resolveRequestedFormat(opts: FormatCliOptions): OutputFormat | undefined {
  let explicit: OutputFormat | undefined;
  if (opts.format !== undefined) {
    const normalized = String(opts.format).trim().toLowerCase();
    if (!isOutputFormat(normalized)) {
      throw new ValidationError(
        `Unsupported output format "${String(opts.format)}". Choose one of: ${OUTPUT_FORMATS.join(', ')}.`,
        [{ path: 'format', message: `Allowed formats: ${OUTPUT_FORMATS.join(', ')}.` }],
      );
    }
    explicit = normalized;
  }

  const selectedFlags = FORMAT_FLAGS.filter((flag) => opts[flag.key] === true);
  if (selectedFlags.length > 1) {
    throw new ValidationError('Choose only one output format flag.', [
      { path: 'format', message: 'Combine at most one of --json, --xml, --yaml, --text, and --csv.' },
    ]);
  }
  const flagFormat = selectedFlags[0]?.format;
  if (explicit && flagFormat && explicit !== flagFormat) {
    throw new ValidationError('Conflicting output formats were requested.', [
      { path: 'format', message: `--format ${explicit} conflicts with --${flagFormat}.` },
    ]);
  }
  return explicit ?? flagFormat;
}

export function inferFormatFromPath(filePath: string | undefined): OutputFormat | undefined {
  if (!filePath) {
    return undefined;
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.xml')) return 'xml';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.txt') || lower.endsWith('.text')) return 'text';
  return undefined;
}

function formatHint(error: unknown): string {
  if (isAppError(error)) {
    if (Array.isArray(error.details)) {
      return error.details.map((issue) => issue.message).join(' ');
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

async function withServices<T>(
  env: CliEnvironment,
  fn: (services: Awaited<ReturnType<typeof createCliServices>>) => Promise<T>,
): Promise<T> {
  const services = await createCliServices(env);
  try {
    return await fn(services);
  } finally {
    await services.runtime.close().catch(() => undefined);
  }
}

function sessionPathOf(store: SessionStore): string | undefined {
  return store instanceof FileSessionStore ? store.path : undefined;
}

/**
 * Ensures a stored CLI session exists, has not exceeded its recorded lifetime,
 * and is still accepted by the server-side store (not expired or revoked).
 * Stale or invalid local sessions are removed so the user is prompted to log
 * in again rather than left with a broken token.
 */
async function requireCliSession(
  services: Awaited<ReturnType<typeof createCliServices>>,
): Promise<{ principalId: string; user: PublicUser }> {
  let stored: StoredSession | null;
  try {
    stored = await services.sessionStore.load();
  } catch (error) {
    if (error instanceof SessionStoreError) {
      throw error;
    }
    throw new SessionStoreError('Could not read the local session.');
  }
  if (!stored) {
    throw new AuthenticationError(
      'No stored CLI session was found. Run "callerintel login" first.',
      'CLI_LOGIN_REQUIRED',
    );
  }

  const nowMs = services.runtime.clock().getTime();
  const expiresAtMs = Date.parse(stored.expiresAt);
  if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) {
    await services.sessionStore.clear().catch(() => undefined);
    throw new AuthenticationError(
      'Your stored CLI session has expired. Run "callerintel login" again.',
      'SESSION_EXPIRED',
    );
  }

  try {
    const session = await services.runtime.authService.authenticateSession(stored.token);
    return { principalId: `user:${session.user.id}`, user: session.user };
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await services.sessionStore.clear().catch(() => undefined);
      throw new AuthenticationError(
        'Your stored CLI session is no longer valid. Run "callerintel login" again.',
        'SESSION_EXPIRED',
      );
    }
    throw error;
  }
}

async function emitRenderedOutput(
  rendered: string,
  options: { output?: string; format: OutputFormat; io: CliIo; label: string },
): Promise<void> {
  if (options.output) {
    const target = resolve(options.output);
    await writeFileAtomic(target, rendered);
    options.io.writeError(`Wrote ${options.format.toUpperCase()} ${options.label} to ${target}\n`);
    return;
  }
  options.io.write(rendered);
}

export async function runLogin(
  opts: LoginCliOptions,
  context: CliCommandContext,
): Promise<number> {
  const { env, io } = context;
  let identifier = opts.identifier?.trim();
  if (!identifier) {
    identifier = (await io.prompt('Email address or phone number: ')).trim();
  }
  if (!identifier) {
    throw new ValidationError('An email address or phone number is required to log in.', [
      { path: 'identifier', message: 'Provide --identifier or enter a value when prompted.' },
    ]);
  }

  const requestId = resolveRequestId();
  const result = await withServices(env, async (services) => {
    const loginRequest = await services.runtime.authService.requestLogin(identifier, { requestId });
    if (loginRequest.developmentCode) {
      io.writeError(
        `Development OTP provider active. One-time code: ${loginRequest.developmentCode}\n` +
          '(This code is shown only in non-production environments because no SMS/email transport is configured.)\n',
      );
    } else {
      io.writeError(`Verification code requested for ${loginRequest.destinationMasked}.\n`);
    }

    let code = opts.code?.trim();
    if (!code) {
      code = (await io.prompt('Enter verification code: ')).trim();
    }
    const verified = await services.runtime.authService.verifyLogin(
      { identifier, challengeId: loginRequest.challengeId, code },
      { requestId },
    );
    const stored: StoredSession = {
      token: verified.token,
      expiresAt: verified.expiresAt,
      user: {
        id: verified.user.id,
        identifierMasked: verified.user.identifierMasked,
        role: verified.user.role,
      },
      savedAt: services.runtime.clock().toISOString(),
    };
    await services.sessionStore.save(stored);
    return { verified, sessionPath: sessionPathOf(services.sessionStore) };
  });

  const lines = [
    `Logged in as ${result.verified.user.identifierMasked}.`,
    `Session expires at ${result.verified.expiresAt}.`,
  ];
  if (result.sessionPath) {
    lines.push(`Session stored at ${result.sessionPath} (owner-only permissions where supported).`);
  }
  io.write(`${lines.join('\n')}\n`);
  return 0;
}

export async function runLogout(
  context: CliCommandContext,
  options: { all?: boolean } = {},
): Promise<number> {
  const { env, io } = context;
  const sessionStore = new FileSessionStore(resolveSessionFilePath(env));

  let stored: StoredSession | null = null;
  let wasCorrupted = false;
  try {
    stored = await sessionStore.load();
  } catch (error) {
    if (error instanceof SessionStoreError) {
      wasCorrupted = true;
    } else {
      throw error;
    }
  }

  // Always remove local credentials, even if server-side revocation cannot run.
  await sessionStore.clear();

  if (!stored) {
    io.write(
      wasCorrupted
        ? 'Removed the corrupted local session file. No server-side session could be revoked.\n'
        : 'No stored CLI session was found. Nothing to log out.\n',
    );
    return 0;
  }

  let services: Awaited<ReturnType<typeof createCliServices>>;
  try {
    services = await createCliServices(env, { sessionStore });
  } catch (error) {
    io.writeError(
      `Removed the local session file, but the server-side session could not be revoked because configuration could not be loaded: ${formatHint(error)}\n`,
    );
    return 0;
  }

  try {
    if (options.all) {
      const revoked = await services.runtime.authService.logoutAllByToken(stored.token, {
        requestId: resolveRequestId(),
      });
      io.write(
        `Logged out all sessions (${revoked} revoked). The local session file was removed.\n` +
          'If you suspect other tokens were exposed, rotate HASH_SECRET.\n',
      );
    } else {
      await services.runtime.authService.logout(stored.token, { requestId: resolveRequestId() });
      io.write('Logged out. The session was revoked and the local session file was removed.\n');
    }
  } catch (error) {
    io.writeError(
      `Removed the local session file, but server-side revocation failed: ${formatHint(error)}\n` +
        'If you suspect the token was exposed, rotate HASH_SECRET or wait for the session to expire.\n',
    );
  } finally {
    await services.runtime.close().catch(() => undefined);
  }
  return 0;
}

export async function runSearch(
  number: string,
  opts: SearchCliOptions,
  context: CliCommandContext,
): Promise<number> {
  const { env, io } = context;
  const format = resolveRequestedFormat(opts) ?? 'text';
  const defaultCountry = opts.defaultCountry?.trim().toUpperCase();

  const result = await withServices(env, async (services) => {
    const auth = await requireCliSession(services);
    return services.runtime.client.search(
      {
        number,
        ...(defaultCountry ? { defaultCountry } : {}),
      },
      { principalId: auth.principalId, source: 'cli', requestId: resolveRequestId() },
    );
  });

  const rendered = formatOutput(result, format);
  await emitRenderedOutput(rendered, { io, format, label: 'lookup result', ...(opts.output ? { output: opts.output } : {}) });
  return 0;
}

/**
 * Reads a bulk input file. Plain-text files contain one phone number per line
 * with blank lines and lines starting with "#" ignored. JSON files must be an
 * array of strings.
 */
export function parseBulkInputFile(content: string, sourceLabel = 'bulk input file'): string[] {
  const stripped = content.replace(/^\uFEFF/, '');
  const trimmed = stripped.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ValidationError(`The ${sourceLabel} looks like JSON but could not be parsed.`, [
        { path: 'file', message: 'Provide a JSON array of phone-number strings or one number per line.' },
      ]);
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
      throw new ValidationError(`The ${sourceLabel} must contain a JSON array of phone-number strings.`, [
        { path: 'file', message: 'Every JSON array entry must be a string.' },
      ]);
    }
    return parsed as string[];
  }
  return stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

export async function runBulkSearch(
  filePath: string,
  opts: BulkSearchCliOptions,
  context: CliCommandContext,
): Promise<number> {
  const { env, io } = context;
  const format = resolveRequestedFormat(opts) ?? 'json';

  let content: string;
  try {
    content = await readFile(resolve(filePath), 'utf8');
  } catch (error) {
    throw new ValidationError(`Could not read bulk input file "${filePath}".`, [
      {
        path: 'file',
        message:
          typeof error === 'object' && error !== null && 'code' in error
            ? `File system error: ${String((error as { code?: unknown }).code)}`
            : 'The file could not be read.',
      },
    ]);
  }

  const numbers = parseBulkInputFile(content, `"${filePath}"`);
  if (numbers.length === 0) {
    throw new ValidationError('The bulk input file does not contain any phone numbers.', [
      { path: 'file', message: 'Add one phone number per line (or a JSON array of strings).' },
    ]);
  }

  let lastReportedPercentage = -1;
  const result = await withServices(env, async (services) => {
    const auth = await requireCliSession(services);
    return services.runtime.client.bulkSearch(
      {
        numbers,
        ...(opts.batchSize !== undefined ? { batchSize: opts.batchSize } : {}),
        ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      },
      {
        principalId: auth.principalId,
        source: 'cli',
        requestId: resolveRequestId(),
        ...(opts.quiet
          ? {}
          : {
              onProgress: (progress) => {
                const finished = progress.processed >= progress.total;
                if (!finished && progress.percentage === lastReportedPercentage) {
                  return;
                }
                lastReportedPercentage = progress.percentage;
                io.writeError(
                  `Progress: ${progress.processed}/${progress.total} (${progress.percentage}%) - ` +
                    `found ${progress.summary.success}, not found ${progress.summary.notFound}, ` +
                    `invalid ${progress.summary.invalid}, duplicate ${progress.summary.duplicate}, ` +
                    `errors ${progress.summary.errors}\n`,
                );
              },
            }),
      },
    );
  });

  const rendered = formatOutput(result, format);
  await emitRenderedOutput(rendered, {
    io,
    format,
    label: `report for ${result.summary.requested} entries`,
    ...(opts.output ? { output: opts.output } : {}),
  });
  return 0;
}

export async function runExport(
  sourcePath: string,
  opts: ExportCliOptions,
  context: CliCommandContext,
): Promise<number> {
  const { io } = context;
  let raw: string;
  try {
    raw = await readFile(resolve(sourcePath), 'utf8');
  } catch (error) {
    throw new ValidationError(`Could not read results file "${sourcePath}".`, [
      {
        path: 'file',
        message:
          typeof error === 'object' && error !== null && 'code' in error
            ? `File system error: ${String((error as { code?: unknown }).code)}`
            : 'The file could not be read.',
      },
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new ValidationError(`The results file "${sourcePath}" does not contain valid JSON.`, [
      { path: 'file', message: 'Provide a JSON file produced by search, bulksearch, or the REST API.' },
    ]);
  }
  if (!isRecord(parsed) && !Array.isArray(parsed)) {
    throw new ValidationError('The results file must contain a JSON object or array.', [
      { path: 'file', message: 'Top-level JSON must be an object or array.' },
    ]);
  }

  let data: unknown = parsed;
  if (isRecord(parsed) && parsed.success === false) {
    throw new ValidationError('The results file contains an API error envelope, not lookup results.', [
      { path: 'file', message: 'Export files produced by successful search/bulksearch requests.' },
    ]);
  }
  if (isRecord(parsed) && parsed.success === true && 'data' in parsed) {
    data = parsed.data;
  }

  const format = resolveRequestedFormat(opts) ?? inferFormatFromPath(opts.output) ?? 'text';
  const rendered = formatOutput(data, format, format === 'xml' ? { xmlRoot: 'callerintel' } : {});
  await emitRenderedOutput(rendered, {
    io,
    format,
    label: 'export',
    ...(opts.output ? { output: opts.output } : {}),
  });
  return 0;
}

function parseScopeList(raw: string | undefined): Scope[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return raw
    .split(',')
    .map((scope) => scope.trim().toLowerCase())
    .filter((scope) => scope.length > 0) as Scope[];
}

export async function runApiKeyCreate(
  opts: ApiKeyCreateCliOptions,
  context: CliCommandContext,
): Promise<number> {
  const { env, io } = context;
  const created = await withServices(env, (services) => {
    const expiresAt =
      opts.expiresInDays !== undefined
        ? new Date(
            services.runtime.clock().getTime() + opts.expiresInDays * 86_400_000,
          ).toISOString()
        : undefined;
    return services.runtime.apiKeyService.create({
      ...(opts.id ? { id: opts.id } : {}),
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.scopes !== undefined ? { scopes: parseScopeList(opts.scopes) } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    });
  });
  io.write(`Created API key ${created.id}.\n`);
  io.write(`  Name: ${created.name}\n`);
  io.write(`  Scopes: ${created.scopes.join(', ')}\n`);
  io.write(`  Expires at: ${created.expiresAt ?? 'never'}\n`);
  io.write(`Secret (shown once, store securely): ${created.secret}\n`);
  return 0;
}

export async function runApiKeyList(context: CliCommandContext): Promise<number> {
  const { env, io } = context;
  const keys = await withServices(env, (services) => services.runtime.apiKeyService.list());
  io.write(`${JSON.stringify(keys, null, 2)}\n`);
  return 0;
}

export async function runApiKeyRotate(id: string, context: CliCommandContext): Promise<number> {
  const { env, io } = context;
  const rotated = await withServices(env, (services) => services.runtime.apiKeyService.rotate(id));
  io.write(`Rotated API key ${rotated.id}. The previous secret is no longer valid.\n`);
  io.write(`Secret (shown once, store securely): ${rotated.secret}\n`);
  return 0;
}

export async function runApiKeyRevoke(id: string, context: CliCommandContext): Promise<number> {
  const { env, io } = context;
  const revoked = await withServices(env, (services) => services.runtime.apiKeyService.revoke(id));
  io.write(`Revoked API key ${revoked.id} at ${revoked.revokedAt ?? 'unknown'}.\n`);
  return 0;
}

export { getVersion };
