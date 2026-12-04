import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export async function openPrivateSqlite(path: string): Promise<DatabaseSync> {
  if (path === ':memory:' || path.startsWith('file:')) throw new Error('A persistent filesystem path is required')
  const { DatabaseSync } = await import('node:sqlite')
  const filename = resolve(path)
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  try { closeSync(openSync(filename, 'wx', 0o600)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const stat = lstatSync(filename)
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw new Error('Database must be a private regular file (0600)')
  }
  const db = new DatabaseSync(filename)
  try {
    db.exec('PRAGMA busy_timeout = 200; PRAGMA synchronous = FULL;')
    return db
  } catch (error) { db.close(); throw error }
}
