import type { FastifyPluginAsync } from 'fastify'

import { authenticate, hashSessionToken, newSessionToken } from '../auth/auth-service.js'
import { clientIp } from '../client-ip.js'
import { requireUser } from '../domain/auth.js'

type AuthRoutesOptions = { pool: import('pg').Pool }

/** Cuánto dura la sesión: en la app instalada no se vuelve a pedir el login en 3 meses. */
export const SESSION_SECONDS = {
  browser: 30 * 24 * 60 * 60,
  installedApp: 90 * 24 * 60 * 60,
}

export const authRoutes: FastifyPluginAsync<AuthRoutesOptions> = async (app, { pool }) => {

  app.post<{ Body: { email?: unknown; password?: unknown; installedApp?: unknown } }>(
    '/login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '15 minutes',
          hook: 'preValidation',
          keyGenerator: (request) => {
            const body = request.body as { email?: unknown } | undefined
            const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '<missing-email>'
            return `${clientIp(request)}:${email}`
          },
        },
      },
    },
    async (request, reply) => {
      const { accountRole, user } = await authenticate(pool, request.body?.email, request.body?.password)
      const sessionId = newSessionToken()
      const seconds = request.body?.installedApp === true ? SESSION_SECONDS.installedApp : SESSION_SECONDS.browser
      const expiresAt = new Date(Date.now() + seconds * 1000)
      await pool.query(`
        INSERT INTO api_sessions (session_hash, role, user_id, display_name, expires_at)
        VALUES ($1, $2, $3, $4, $5)
      `, [hashSessionToken(sessionId), accountRole, user.userId, user.displayName, expiresAt])
      request.session.set('sessionId', sessionId)
      request.session.options({ maxAge: seconds })
      return reply.send(user)
    },
  )

  app.get('/me', async (request) => {
    const user = requireUser(request)
    return user
  })

  app.delete('/logout', async (request, reply) => {
    const sessionId = request.session.get('sessionId')
    if (sessionId) {
      await pool.query('DELETE FROM api_sessions WHERE session_hash = $1', [hashSessionToken(sessionId)])
    }
    request.session.delete()
    return reply.send({ authenticated: false })
  })
}
