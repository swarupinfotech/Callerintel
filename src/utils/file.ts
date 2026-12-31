import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/**
 * Writes a file atomically via a same-directory temporary file. New files are
 * created with owner-only permissions (0600) because reports may contain caller
 * identity data.
 */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const target = resolve(filePath);
  const directory = dirname(target);
  const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      await rename(tempPath, target);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        ['EEXIST', 'EPERM', 'EACCES'].includes(String((error as { code?: unknown }).code))
      ) {
        await rm(target, { force: true });
        await rename(tempPath, target);
      } else {
        throw error;
      }
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
