import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import rateLimit from '@fastify/rate-limit'
import secureSession from '@fastify/secure-session'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Pool } from 'pg'

import { hashSessionToken, resolveSessionUser } from './auth/auth-service.js'
import { clientIp } from './client-ip.js'
import { config, getSessionKey } from './config.js'
import { ApiError } from './errors.js'
import { migrateDatabase } from './db/migrate.js'
import { Roles, type AccountRole } from './domain/auth.js'
import { authRoutes, SESSION_SECONDS } from './routes/auth.js'
import { databaseRoutes } from './routes/database.js'
import { calendarRoutes } from './routes/calendar.js'
import { meRoutes } from './routes/me.js'
import { performanceRoutes } from './routes/performance.js'

// schoolToday permite fijar la fecha de la escuela en las pruebas.
type AppOptions = { pool: Pool; runMigrations?: boolean; logger?: boolean; schoolToday?: () => string }

function trustProxySetting(): boolean | string | string[] {
  if (config.nodeEnv !== 'production') return true
  return config.trustedProxies ?? false
}

export async function createApp({ pool, runMigrations = config.nodeEnv !== 'production', logger = false, schoolToday }: AppOptions): Promise<FastifyInstance> {
  if (runMigrations) await migrateDatabase(pool)
  await pool.query('DELETE FROM api_sessions WHERE expires_at <= NOW()')

  const app = Fastify({
    logger,
    trustProxy: trustProxySetting(),
    bodyLimit: 1_048_576,
  })

  // Cupo por persona: con sesión cuenta el usuario (aunque cambie de dispositivo
  // o comparta red con otros); sin sesión, la IP. Va en preHandler para que la
  // sesión ya esté resuelta (los hooks de ruta corren tras los de la app).
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    hook: 'preHandler',
    keyGenerator: (request) => {
      const user = request.currentUser
      if (user) return `${user.role === Roles.ADMIN ? 'admin' : 'alumno'}:${user.userId}`
      return `ip:${clientIp(request)}`
    },
  })

  await app.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })
  await app.register(cookie)
  await app.register(secureSession, {
    key: getSessionKey(),
    cookieName: 'wushu_session',
    // Tope del cifrado de la cookie; la duración real de cada sesión la marca
    // api_sessions.expires_at (1 mes en el navegador, 3 meses en la app instalada).
    expiry: SESSION_SECONDS.installedApp,
    cookie: {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.secureCookies,
      maxAge: SESSION_SECONDS.browser,
    },
  })

  app.decorateRequest('currentUser', null)
  app.addHook('preHandler', async (request) => {
    const sessionId = request.session.get('sessionId')
    if (!sessionId) {
      request.currentUser = null
      return
    }

    const result = await pool.query<{
      role: AccountRole | typeof Roles.INSTRUCTOR
      user_id: string
    }>(`
      SELECT role, user_id::text
      FROM api_sessions
      WHERE session_hash = $1 AND expires_at > NOW()
    `, [hashSessionToken(sessionId)])
    const session = result.rows[0]
    // Las sesiones con rol INSTRUCTOR son anteriores a V16 y ya no son válidas.
    const user = session && session.role !== Roles.INSTRUCTOR
      ? await resolveSessionUser(pool, session.role, Number(session.user_id))
      : null
    if (!user) {
      if (session) await pool.query('DELETE FROM api_sessions WHERE session_hash = $1', [hashSessionToken(sessionId)])
      request.session.delete()
      request.currentUser = null
      return
    }
    request.currentUser = user
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({ message: error.message })
    }
    if ((error as { statusCode?: unknown }).statusCode === 429) {
      return reply.code(429).send({ message: 'Demasiados intentos. Espera antes de volver a probar.' })
    }
    if ((error as { validation?: unknown }).validation) {
      return reply.code(400).send({ message: 'Los datos enviados no son válidos.' })
    }

    const pgCode = (error as { code?: string }).code
    if (pgCode === '23505') return reply.code(409).send({ message: 'Ya existe un registro con esos datos.' })
    if (pgCode === '23001') return reply.code(409).send({ message: 'No se pueden borrar asistencias de fechas pasadas.' })
    // 22007/22008: fecha u hora imposible (por ejemplo, 30 de febrero); 22003: número fuera de rango.
    if (['23502', '23503', '23514', '22P02', '22007', '22008', '22003', '22001'].includes(pgCode ?? '')) {
      return reply.code(400).send({ message: 'Los datos enviados no son válidos.' })
    }

    request.log.error(error)
    return reply.code(500).send({ message: 'No se pudo completar la solicitud.' })
  })

  app.addHook('onClose', async () => pool.end())

  app.get('/api/database/health', async () => {
    const result = await pool.query<{ database_time: string }>('SELECT NOW()::text AS database_time')
    return {
      status: 'UP',
      databaseTime: result.rows[0]?.database_time ?? null,
      checkedAt: new Date().toISOString(),
    }
  })

  await app.register(authRoutes, { prefix: '/api/auth', pool })
  await app.register(databaseRoutes, { prefix: '/api/database', pool })
  await app.register(calendarRoutes, { prefix: '/api/calendar', pool })
  await app.register(meRoutes, { prefix: '/api/me', pool })
  await app.register(performanceRoutes, { prefix: '/api/performance', pool, ...(schoolToday ? { schoolToday } : {}) })

  return app
}
