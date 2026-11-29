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

describe('client IP header', () => {
  it('uses X-Real-IP on Railway and nothing elsewhere unless configured', async () => {
    vi.stubEnv('RAILWAY_ENVIRONMENT', 'production')
    vi.stubEnv('CLIENT_IP_HEADER', '')
    expect((await import('../src/config.js')).config.clientIpHeader).toBe('x-real-ip')

    vi.resetModules()
    vi.stubEnv('RAILWAY_ENVIRONMENT', '')
    expect((await import('../src/config.js')).config.clientIpHeader).toBeUndefined()

    vi.resetModules()
    vi.stubEnv('CLIENT_IP_HEADER', 'CF-Connecting-IP')
    expect((await import('../src/config.js')).config.clientIpHeader).toBe('cf-connecting-ip')
  })

  it('reads a valid IP from the configured header and falls back to the socket IP', async () => {
    const { clientIp } = await import('../src/client-ip.js')
    const request = (headers: Record<string, string>) => ({ headers, ip: '10.213.187.175' }) as never
    expect(clientIp(request({ 'x-real-ip': '203.0.113.7' }), 'x-real-ip')).toBe('203.0.113.7')
    expect(clientIp(request({ 'x-real-ip': 'not-an-ip' }), 'x-real-ip')).toBe('10.213.187.175')
    expect(clientIp(request({ 'x-real-ip': '203.0.113.7' }), undefined)).toBe('10.213.187.175')
  })
})

describe('database pool', () => {
  it('survives an error on an idle connection instead of crashing the process', async () => {
    const { createPool } = await import('../src/db/pool.js')
    const pool = createPool('postgresql://user@127.0.0.1:1/none')
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(pool.listenerCount('error')).toBeGreaterThan(0)
    expect(() => pool.emit('error', new Error('terminating connection'))).not.toThrow()
    expect(log).toHaveBeenCalled()
    log.mockRestore()
    await pool.end()
  })
})
