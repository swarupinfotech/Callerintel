import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { SessionStoreError } from '../utils/errors';
import { USER_ROLES } from '../types/auth';

const storedSessionSchema = z
  .object({
    token: z.string().regex(/^cis_[A-Za-z0-9_-]{32,128}$/),
    expiresAt: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
    user: z
      .object({
        id: z.number().int().positive(),
        identifierMasked: z.string().min(1).max(200),
        role: z.enum(USER_ROLES),
      })
      .strict(),
    savedAt: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
  })
  .strict();

export interface StoredSession {
  token: string;
  expiresAt: string;
  user: {
    id: number;
    identifierMasked: string;
    role: 'user' | 'admin';
  };
  savedAt: string;
}

export interface SessionStore {
  load(): Promise<StoredSession | null>;
  save(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
}

/** Resolves the session file path. CALLERINTEL_SESSION_FILE overrides the default. */
export function resolveSessionFilePath(env: Record<string, string | undefined>): string {
  const configured = env.CALLERINTEL_SESSION_FILE?.trim();
  if (configured) {
    return resolve(configured);
  }
  return join(homedir(), '.callerintel', 'session.json');
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Stores the local CLI session token with owner-only file permissions (0600)
 * in an owner-only directory (0700) where the platform supports POSIX modes.
 * Writes are atomic via a same-directory temporary file and rename.
 */
export class FileSessionStore implements SessionStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    if (!filePath || filePath.trim().length === 0) {
      throw new SessionStoreError('Session file path must not be empty.');
    }
    this.filePath = resolve(filePath);
  }

  get path(): string {
    return this.filePath;
  }

  async load(): Promise<StoredSession | null> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw new SessionStoreError('Could not read the stored session file.');
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new SessionStoreError(
        'The stored session file is corrupted. Run "callerintel logout" to reset it, then log in again.',
      );
    }
    const parsed = storedSessionSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new SessionStoreError(
        'The stored session file is invalid. Run "callerintel logout" to reset it, then log in again.',
      );
    }
    return parsed.data;
  }

  async save(session: StoredSession): Promise<void> {
    const validated = storedSessionSchema.safeParse(session);
    if (!validated.success) {
      throw new SessionStoreError('Refusing to store an invalid session object.');
    }
    const directory = dirname(this.filePath);
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(tempPath, `${JSON.stringify(validated.data, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        await rename(tempPath, this.filePath);
      } catch (error) {
        // Windows can reject rename over an existing file; replace then retry.
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          ['EEXIST', 'EPERM', 'EACCES'].includes(String((error as { code?: unknown }).code))
        ) {
          await rm(this.filePath, { force: true });
          await rename(tempPath, this.filePath);
        } else {
          throw error;
        }
      }
      await chmod(this.filePath, 0o600).catch(() => undefined);
    } catch {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw new SessionStoreError('Could not write the local session file.');
    }
  }

  async clear(): Promise<void> {
    try {
      await rm(this.filePath, { force: true });
    } catch {
      throw new SessionStoreError('Could not remove the local session file.');
    }
  }
}

/** In-memory store used by tests and embedders that do not want a session file. */
export class MemorySessionStore implements SessionStore {
  private session: StoredSession | null = null;

  async load(): Promise<StoredSession | null> {
    return this.session ? structuredClone(this.session) : null;
  }

  async save(session: StoredSession): Promise<void> {
    this.session = structuredClone(session);
  }

  async clear(): Promise<void> {
    this.session = null;
  }
}
