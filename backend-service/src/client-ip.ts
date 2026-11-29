import { isIP } from 'node:net'

import type { FastifyRequest } from 'fastify'

import { config } from './config.js'

/**
 * IP del visitante para los límites de peticiones. Si el despliegue define una
 * cabecera de IP de confianza (en Railway, X-Real-IP), se usa cuando contiene
 * una IP válida; si no, la que calcula Fastify según trustProxy.
 */
export function clientIp(request: FastifyRequest, header = config.clientIpHeader): string {
  if (header) {
    const raw = request.headers[header]
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim()
    if (value && isIP(value)) return value
  }
  return request.ip ?? 'unknown'
}
