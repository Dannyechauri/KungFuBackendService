import type { FastifyPluginAsync } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'

import { mayManageSchedule, mayManageSchoolData, requireRole, requireUser, Roles, type SessionUser } from '../domain/auth.js'
import { assertSeesClassFully } from '../domain/class-visibility.js'
import { ApiError } from '../errors.js'
import { joinEvent, leaveEvent, listEventParticipants } from '../agenda/participation-service.js'
import {
  acknowledgeCancellationNotice,
  acknowledgeEventResponse,
  calendarActor,
  cancelCalendarEvent,
  cancelRecurringRule,
  createCalendarCourse,
  createCalendarEvent,
  createCalendarRoom,
  createRecurringRules,
  deleteCancelledEvent,
  listCalendarCourses,
  listCalendarEvents,
  listCalendarRooms,
  listEventRequestNotifications,
  listPendingCancellationNotices,
  listRecurringRules,
  respondToEventRequest,
  restoreCalendarEvent,
  updateCalendarCourse,
  updateCalendarEvent,
  updateCalendarRoom,
  updateRecurringRule,
} from '../agenda/calendar-service.js'

type CalendarRoutesOptions = { pool: Pool }

const identifier = z.coerce.number().int().positive()
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)
const localTime = z.string().regex(/^\d{2}:\d{2}(?::\d{2})?$/u)
const localDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/u)

const participantLimit = z.number().int().positive().max(10_000).nullable().optional()
const showAttendeeCount = z.boolean().optional()
const eventDescription = z.string().trim().max(2000).nullable().optional()

const eventInput = z.object({
  courseId: identifier,
  instructorId: identifier,
  roomId: identifier,
  startAt: localDateTime,
  endAt: localDateTime,
  description: eventDescription,
  participantLimit,
  showAttendeeCount,
}).strict()

const eventPatch = z.object({
  courseId: identifier.optional(),
  instructorId: identifier.optional(),
  roomId: identifier.nullable().optional(),
  startAt: localDateTime.optional(),
  endAt: localDateTime.optional(),
  description: eventDescription,
  participantLimit,
  showAttendeeCount,
}).strict().refine((value) => Object.keys(value).length > 0)
const courseInput = z.object({
  nombre: z.string().trim().min(1).max(100),
  tema: z.string().trim().min(1).max(120),
  descripcion: z.string().trim().max(255).nullable().optional(),
  tipo_curso: z.enum(['HABITUAL', 'CURSO_ESPECIAL']),
  visibilidad: z.enum(['TODOS', 'WUSHU', 'NO_WUSHU', 'NADIE']).optional(),
}).strict()
const coursePatch = courseInput.partial().strict().refine((value) => Object.keys(value).length > 0)

const recurrenceInput = z.object({
  courseId: identifier,
  instructorId: identifier,
  roomId: identifier,
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  startTime: localTime,
  endTime: localTime,
  startsOn: localDate,
  endsOn: localDate.nullable().optional(),
  participantLimit,
  showAttendeeCount,
}).strict()

const recurrencePatch = z.object({
  courseId: identifier.optional(),
  instructorId: identifier.optional(),
  roomId: identifier.nullable().optional(),
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(1).optional(),
  startTime: localTime.optional(),
  endTime: localTime.optional(),
  startsOn: localDate.optional(),
  endsOn: localDate.nullable().optional(),
  participantLimit,
  showAttendeeCount,
}).strict().refine((value) => Object.keys(value).length > 0)
const participationInput = z.object({
  scope: z.enum(['occurrence', 'series']).default('occurrence'),
  role: z.enum(['ALUMNO', 'INSTRUCTOR']).default('ALUMNO'),
}).strict()
const participationScope = z.enum(['occurrence', 'series']).default('occurrence')
const eventRequestResponse = z.object({ decision: z.enum(['ACEPTADO', 'RECHAZADO']) }).strict()
const roomInput = z.object({ nombre: z.string().trim().min(1).max(100) }).strict()
const roomPatch = z.object({
  nombre: z.string().trim().min(1).max(100).optional(),
  activo: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0)

function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new ApiError(400, result.error.issues[0]?.message ?? 'Los datos enviados no son válidos.')
  return result.data
}

function parseId(value: string) {
  const parsed = identifier.safeParse(value)
  if (!parsed.success) throw new ApiError(400, 'Identificador inválido.')
  return parsed.data
}

function assertSettingsAllowed(user: SessionUser, input: { participantLimit?: unknown; showAttendeeCount?: unknown }) {
  if (user.role !== Roles.ADMIN && (input.participantLimit !== undefined || input.showAttendeeCount !== undefined)) {
    throw new ApiError(403, 'Solo el administrador puede cambiar el límite de participantes y la visibilidad de asistentes.')
  }
}

const readLimit = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }
const writeLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }
// Apuntarse y «No puedo ir»: de sobra para uso normal (apuntarse a una serie es una sola petición),
// pero corta el apuntarse y desapuntarse sin fin.
const participationLimit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }

function viewerOf(user: SessionUser) {
  return { role: user.role, studentId: user.studentId ?? null, userId: user.userId, instructorId: user.instructorId ?? null }
}

export const calendarRoutes: FastifyPluginAsync<CalendarRoutesOptions> = async (app, { pool }) => {
  app.get('/instructors', readLimit, async (request) => {
    requireRole(request, [Roles.ADMIN, Roles.INSTRUCTOR])
    const result = await pool.query<{ id_instructor: number; nombre: string; activo: boolean | null }>(`
      SELECT id_instructor, nombre, activo
      FROM instructores
      WHERE activo IS NULL OR activo = TRUE
      ORDER BY nombre, id_instructor
    `)
    return result.rows
  })

  app.get('/rooms', readLimit, async (request) => {
    requireUser(request)
    return listCalendarRooms(pool)
  })

  app.post<{ Body: unknown }>('/rooms', writeLimit, async (request, reply) => {
    const user = requireUser(request)
    if (!mayManageSchoolData(user.role)) throw new ApiError(403, 'Solo el administrador puede gestionar las salas.')
    const room = await createCalendarRoom(pool, parseBody(roomInput, request.body))
    return reply.code(201).send(room)
  })

  app.patch<{ Params: { id: string }; Body: unknown }>('/rooms/:id', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchoolData(user.role)) throw new ApiError(403, 'Solo el administrador puede gestionar las salas.')
    return updateCalendarRoom(pool, parseId(request.params.id), parseBody(roomPatch, request.body))
  })

  app.get('/courses', readLimit, async (request) => {
    const user = requireUser(request)
    return listCalendarCourses(pool, viewerOf(user))
  })

  app.post<{ Body: unknown }>('/courses', writeLimit, async (request, reply) => {
    const user = requireUser(request)
    if (!mayManageSchoolData(user.role)) throw new ApiError(403, 'Solo el administrador puede gestionar los cursos.')
    const input = parseBody(courseInput, request.body)
    const course = await createCalendarCourse(pool, { ...input, descripcion: input.descripcion ?? null })
    return reply.code(201).send(course)
  })

  app.patch<{ Params: { id: string }; Body: unknown }>('/courses/:id', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchoolData(user.role)) throw new ApiError(403, 'Solo el administrador puede gestionar los cursos.')
    return updateCalendarCourse(pool, parseId(request.params.id), parseBody(coursePatch, request.body))
  })

  app.get<{ Querystring: { from?: string; to?: string; roomId?: string } }>('/events', readLimit, async (request) => {
    const user = requireUser(request)
    if (!request.query.from || !request.query.to) {
      throw new ApiError(400, 'Indica el inicio y el final del intervalo con from y to.')
    }
    const roomId = request.query.roomId === undefined ? undefined : parseId(request.query.roomId)
    return listCalendarEvents(pool, request.query.from, request.query.to, roomId, viewerOf(user))
  })

  app.get('/event-notifications', readLimit, async (request) => {
    const user = requireUser(request)
    return listEventRequestNotifications(pool, { role: user.role, userId: user.userId, instructorId: user.instructorId ?? null })
  })

  app.post<{ Params: { id: string }; Body: unknown }>('/event-requests/:id/respond', writeLimit, async (request) => {
    const user = requireUser(request)
    const input = parseBody(eventRequestResponse, request.body)
    return respondToEventRequest(pool, parseId(request.params.id), user.instructorId ?? null, input.decision)
  })

  app.post<{ Params: { id: string } }>('/event-notifications/:id/acknowledge', writeLimit, async (request) => {
    const user = requireUser(request)
    return acknowledgeEventResponse(pool, parseId(request.params.id), calendarActor(user))
  })

  app.get('/cancellation-notifications', readLimit, async (request) => {
    const user = requireUser(request)
    return listPendingCancellationNotices(pool, user.studentId)
  })

  app.post<{ Params: { id: string } }>('/cancellation-notifications/:id/acknowledge', writeLimit, async (request) => {
    const user = requireUser(request)
    if (user.studentId === null) throw new ApiError(403, 'Solo los participantes pueden confirmar este aviso.')
    return acknowledgeCancellationNotice(pool, parseId(request.params.id), user.studentId)
  })

  app.post<{ Body: unknown }>('/events', writeLimit, async (request, reply) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar la agenda.')
    const input = parseBody(eventInput, request.body)
    assertSettingsAllowed(user, input)
    const event = await createCalendarEvent(pool, input, calendarActor(user))
    return reply.code(201).send(event)
  })

  app.patch<{ Params: { id: string }; Body: unknown }>('/events/:id', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar la agenda.')
    const input = parseBody(eventPatch, request.body)
    assertSettingsAllowed(user, input)
    return updateCalendarEvent(pool, parseId(request.params.id), input, calendarActor(user))
  })

  app.get<{ Params: { id: string } }>('/events/:id/participants', readLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden ver la lista de participantes.')
    const eventId = parseId(request.params.id)
    await assertSeesClassFully(pool, eventId, viewerOf(user))
    return listEventParticipants(pool, eventId)
  })

  app.post<{ Params: { id: string }; Body: unknown }>('/events/:id/participation', participationLimit, async (request) => {
    const user = requireUser(request)
    const input = parseBody(participationInput, request.body ?? {})
    // Quien no puede ver la clase completa tampoco se puede apuntar.
    await assertSeesClassFully(pool, parseId(request.params.id), viewerOf(user))
    return joinEvent(pool, {
      studentId: user.studentId ?? null,
      instructorId: user.instructorId ?? null,
    }, parseId(request.params.id), input.scope, input.role)
  })

  app.delete<{ Params: { id: string }; Querystring: { scope?: string } }>('/events/:id/participation', participationLimit, async (request) => {
    const user = requireUser(request)
    const scope = parseBody(participationScope, request.query.scope)
    return leaveEvent(pool, {
      studentId: user.studentId ?? null,
      instructorId: user.instructorId ?? null,
    }, parseId(request.params.id), scope)
  })

  app.post<{ Params: { id: string } }>('/events/:id/cancel', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar la agenda.')
    return cancelCalendarEvent(pool, parseId(request.params.id), calendarActor(user))
  })

  app.post<{ Params: { id: string } }>('/events/:id/restore', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar la agenda.')
    return restoreCalendarEvent(pool, parseId(request.params.id), calendarActor(user))
  })

  app.delete<{ Params: { id: string } }>('/events/:id', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchoolData(user.role)) throw new ApiError(403, 'Solo el administrador puede eliminar actividades.')
    return deleteCancelledEvent(pool, parseId(request.params.id))
  })

  app.get('/recurring-rules', readLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar horarios habituales.')
    return listRecurringRules(pool, viewerOf(user))
  })

  app.post<{ Body: unknown }>('/recurring-rules', writeLimit, async (request, reply) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar horarios habituales.')
    const input = parseBody(recurrenceInput, request.body)
    assertSettingsAllowed(user, input)
    const result = await createRecurringRules(pool, { ...input, endsOn: input.endsOn ?? null }, calendarActor(user))
    return reply.code(201).send(result)
  })

  app.patch<{ Params: { id: string }; Body: unknown }>('/recurring-rules/:id', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar horarios habituales.')
    const input = parseBody(recurrencePatch, request.body)
    assertSettingsAllowed(user, input)
    return updateRecurringRule(pool, parseId(request.params.id), input, calendarActor(user))
  })

  app.post<{ Params: { id: string } }>('/recurring-rules/:id/cancel', writeLimit, async (request) => {
    const user = requireUser(request)
    if (!mayManageSchedule(user.role)) throw new ApiError(403, 'Solo administradores e instructores pueden gestionar horarios habituales.')
    return cancelRecurringRule(pool, parseId(request.params.id), calendarActor(user))
  })
}
