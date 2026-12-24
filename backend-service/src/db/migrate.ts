import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolClient } from 'pg'

type MigrationFile = { version: number; name: string; file: string; sql: string; checksum: string }

const migrationDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/main/resources/db/migration',
)
const advisoryLock = 884_210_071

async function discoverMigrations(): Promise<MigrationFile[]> {
  const files = await readdir(migrationDirectory)
  const migrations = await Promise.all(files.map(async (file) => {
    const match = /^V(\d+)__(.+)\.sql$/u.exec(file)
    if (!match?.[1] || !match[2]) return null
    const sql = await readFile(path.join(migrationDirectory, file), 'utf8')
    return { version: Number(match[1]), name: match[2].replaceAll('_', ' '), file, sql, checksum: checksumOf(sql) }
  }))
  return migrations
    .filter((migration): migration is MigrationFile => migration !== null)
    .sort((left, right) => left.version - right.version)
}

/** Huella del contenido. Los saltos de línea de Windows no cuentan como cambio. */
function checksumOf(sql: string) {
  return createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex')
}

/**
 * Una migración ya ejecutada no se puede cambiar ni borrar: en esta base no volvería a ejecutarse y
 * dejaría de ser igual a las demás. Se comprueba antes de aplicar nada; si algo no cuadra, se para.
 * Las que se ejecutaron antes de guardar huellas toman la de su fichero actual.
 */
async function verifyApplied(client: PoolClient, migrations: MigrationFile[], applied: { version: number; checksum: string | null }[]) {
  const byVersion = new Map(migrations.map((migration) => [migration.version, migration]))
  const missing = applied.filter(({ version }) => !byVersion.has(version)).map(({ version }) => `V${version}`)
  const changed = applied.filter(({ version, checksum }) => checksum !== null && byVersion.has(version) && byVersion.get(version)!.checksum !== checksum).map(({ version }) => byVersion.get(version)!.file)
  if (missing.length || changed.length) {
    throw new Error([
      'No se ha aplicado ningún cambio en la base de datos.',
      changed.length ? `Estos ficheros han cambiado después de ejecutarse aquí: ${changed.join(', ')}. Devuélvelos a como estaban y pon el cambio en una migración nueva.` : '',
      missing.length ? `Aquí se ejecutaron migraciones que ya no tienen fichero: ${missing.join(', ')}. Recupera el fichero.` : '',
      'Si es una base de desarrollo con datos inventados, también puedes borrarla y crearla de nuevo.',
    ].filter(Boolean).join(' '))
  }
  for (const { version } of applied.filter(({ checksum }) => checksum === null)) {
    await client.query('UPDATE node_schema_history SET checksum = $2 WHERE version = $1 AND checksum IS NULL', [version, byVersion.get(version)!.checksum])
  }
}

async function createMigrationTable(client: PoolClient) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS node_schema_history (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      checksum TEXT
    )
  `)
  await client.query('ALTER TABLE node_schema_history ADD COLUMN IF NOT EXISTS checksum TEXT')
}

async function baselineFromFlyway(client: PoolClient, migrations: MigrationFile[]) {
  const existing = await client.query<{ history: string | null }>(
    `SELECT to_regclass('public.flyway_schema_history')::text AS history`,
  )
  if (!existing.rows[0]?.history) return

  const result = await client.query<{ version: string }>(`
    SELECT version
    FROM flyway_schema_history
    WHERE success = TRUE AND version ~ '^[0-9]+$'
    ORDER BY version::integer DESC
    LIMIT 1
  `)
  const flywayVersion = Number(result.rows[0]?.version ?? 0)
  if (!flywayVersion) return

  for (const migration of migrations.filter(({ version }) => version <= flywayVersion)) {
    await client.query(
      'INSERT INTO node_schema_history (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
      [migration.version, `Flyway baseline: ${migration.name}`],
    )
  }
}

export async function migrateDatabase(pool: Pool) {
  const client = await pool.connect()
  let lockAcquired = false

  try {
    await client.query('SELECT pg_advisory_lock($1)', [advisoryLock])
    lockAcquired = true
    await createMigrationTable(client)
    const migrations = await discoverMigrations()
    await baselineFromFlyway(client, migrations)

    const applied = await client.query<{ version: number; checksum: string | null }>('SELECT version, checksum FROM node_schema_history ORDER BY version')
    await verifyApplied(client, migrations, applied.rows)
    const appliedVersions = new Set(applied.rows.map(({ version }) => Number(version)))
    const newlyApplied: number[] = []

    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue

      await client.query('BEGIN')
      try {
        await client.query(migration.sql)
        await client.query(
          'INSERT INTO node_schema_history (version, name, checksum) VALUES ($1, $2, $3)',
          [migration.version, migration.name, migration.checksum],
        )
        await client.query('COMMIT')
        newlyApplied.push(migration.version)
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      }
    }

    return {
      migrationsExecuted: newlyApplied.length,
      appliedVersions: migrations.map(({ version }) => version).filter((version) => appliedVersions.has(version) || newlyApplied.includes(version)),
    }
  } finally {
    if (lockAcquired) await client.query('SELECT pg_advisory_unlock($1)', [advisoryLock]).catch(() => undefined)
    client.release()
  }
}
