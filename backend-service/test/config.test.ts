import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('createDatabaseUrl', () => {
  it('rejects a loopback database host in production when DATABASE_URL is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('DATABASE_URL', '')
    vi.stubEnv('DB_HOST', '127.0.0.1')

    const { createDatabaseUrl } = await import('../src/config.js')

    expect(() => createDatabaseUrl()).toThrow('no se puede conectar a localhost')
  })

  it('uses DATABASE_URL when configured in production', async () => {
    const databaseUrl = 'postgresql://user:password@postgres.railway.internal:5432/kungfu'
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('DATABASE_URL', databaseUrl)
    vi.stubEnv('DB_HOST', '127.0.0.1')

    const { createDatabaseUrl } = await import('../src/config.js')

    expect(createDatabaseUrl()).toBe(databaseUrl)
  })
})
