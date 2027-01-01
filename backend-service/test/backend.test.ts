import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import bcrypt from 'bcryptjs'
import pg from 'pg'

import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { createPool } from '../src/db/pool.js'
import { schoolToday } from '../src/routes/performance.js'
import { migrateDatabase } from '../src/db/migrate.js'

const { Client } = pg
const testDatabaseMarker = 'kungfu-node-backend-test:v1'
const testDatabaseName = `kungfu_node_test_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 8)}`
const localHosts = new Set(['localhost', '127.0.0.1', '::1'])

let adminUrl!: URL
let pool!: ReturnType<typeof createPool>
let app!: Awaited<ReturnType<typeof createApp>>
let ids: { admin: number; instructor: number; instructorStudent: number; student: number; grade: number; habitualCourse: number; specialCourse: number; secondInstructor: number; secondInstructorStudent: number; primaryRoom: number; secondRoom: number; style: number }

function quoteDatabaseName(name: string) {
  if (!/^kungfu_node_test_\d+_[a-f0-9]+$/u.test(name)) throw new Error('Refusing to touch a database outside the backend test naming scheme.')
  return `"${name}"`
}

function makeAdminUrl() {
  const explicit = process.env.TEST_DATABASE_ADMIN_URL ?? process.env.DATABASE_URL
  if (explicit) {
    const url = new URL(explicit)
    if (!localHosts.has(url.hostname)) throw new Error('Backend integration tests only run against a local PostgreSQL server.')
    url.pathname = '/postgres'
    return url
  }
  if (!localHosts.has(config.databaseHost)) throw new Error('Backend integration tests only run against a local PostgreSQL server.')
  const password = config.databasePassword ? `:${encodeURIComponent(config.databasePassword)}` : ''
  return new URL(`postgresql://${encodeURIComponent(config.databaseUser)}${password}@${config.databaseHost}:${config.databasePort}/postgres`)
}

async function withAdminClient<T>(callback: (client: InstanceType<typeof Client>) => Promise<T>) {
  if (!adminUrl) throw new Error('Test PostgreSQL admin URL has not been initialized.')
  const client = new Client({ connectionString: adminUrl.toString() })
  await client.connect()
  try {
    return await callback(client)
  } finally {
    await client.end()
  }
}

async function seedAccountsAndCourses() {
  if (!pool) throw new Error('Test database pool has not been initialized.')
  const style = await pool.query<{ id_estilo: number }>(`
    INSERT INTO estilos (nombre, descripcion)
    VALUES ('Estilo test', 'Estilo para validar claves foráneas')
    RETURNING id_estilo
  `)
  const grade = await pool.query<{ id_grado: number }>(`
    INSERT INTO grados (nombre, orden_grado, color_cinturon, formas_requeridas, id_estilo)
    VALUES ('Test cintura', 101, 'Negro', 0, $1)
    RETURNING id_grado
  `, [style.rows[0]!.id_estilo])
  const passwordHash = await bcrypt.hash('test-password-123', 4)
  const admin = await pool.query<{ id_administrador: number }>(`
    INSERT INTO administradores (nombre, fecha_inicio, correo_electronico, password_hash)
    VALUES ('Admin test', CURRENT_DATE, 'admin@test.invalid', $1)
    RETURNING id_administrador
  `, [passwordHash])
  const instructorAccount = async (email: string, nombre: string) => {
    const account = await pool.query<{ id_alumno: number }>(`
      INSERT INTO alumnos (fecha_ingreso, activo, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre, es_instructor)
      VALUES (CURRENT_DATE, TRUE, $1, $2, $3, $4, $5, TRUE)
      RETURNING id_alumno
    `, [grade.rows[0]!.id_grado, style.rows[0]!.id_estilo, email, passwordHash, nombre])
    const linked = await pool.query<{ id_instructor: number }>(
      `UPDATE instructores SET id_estilo_especialidad = $2 WHERE id_alumno = $1 RETURNING id_instructor`,
      [account.rows[0]!.id_alumno, style.rows[0]!.id_estilo],
    )
    return { studentId: Number(account.rows[0]!.id_alumno), instructorId: Number(linked.rows[0]!.id_instructor) }
  }
  const instructor = await instructorAccount('instructor@test.invalid', 'Instructor test')
  const secondInstructor = await instructorAccount('instructor2@test.invalid', 'Instructor dos')
  const primaryRoom = await pool.query<{ id_sala: number }>(`
    INSERT INTO salas (nombre) VALUES ('Sala Principal') RETURNING id_sala
  `)
  const secondRoom = await pool.query<{ id_sala: number }>(`
    INSERT INTO salas (nombre) VALUES ('Sala Tatami') RETURNING id_sala
  `)
  const student = await pool.query<{ id_alumno: number }>(`
    INSERT INTO alumnos (fecha_ingreso, activo, fecha_nacimiento, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
    VALUES (CURRENT_DATE, TRUE, DATE '2000-01-01', $1, $3, 'student@test.invalid', $2, 'Alumno test')
    RETURNING id_alumno
  `, [grade.rows[0]!.id_grado, passwordHash, style.rows[0]!.id_estilo])
  const habitual = await pool.query<{ id_curso: number }>(`
    INSERT INTO cursos (nombre, tema, descripcion, tipo_curso)
    VALUES ('Clase habitual test', 'Técnica', 'Sesión recurrente', 'HABITUAL')
    RETURNING id_curso
  `)
  const special = await pool.query<{ id_curso: number }>(`
    INSERT INTO cursos (nombre, tema, descripcion, tipo_curso)
    VALUES ('Curso especial test', 'Especial', 'Curso de fin de semana', 'CURSO_ESPECIAL')
    RETURNING id_curso
  `)

  return {
    admin: Number(admin.rows[0]!.id_administrador),
    instructor: instructor.instructorId,
    instructorStudent: instructor.studentId,
    secondInstructor: secondInstructor.instructorId,
    grade: Number(grade.rows[0]!.id_grado),
    student: Number(student.rows[0]!.id_alumno),
    habitualCourse: Number(habitual.rows[0]!.id_curso),
    specialCourse: Number(special.rows[0]!.id_curso),
    secondInstructorStudent: secondInstructor.studentId,
    primaryRoom: Number(primaryRoom.rows[0]!.id_sala),
    secondRoom: Number(secondRoom.rows[0]!.id_sala),
    style: Number(style.rows[0]!.id_estilo),
  }
}

let latestAdminCookie: string | undefined
// Fecha de la escuela que ve el backend; las pruebas de desempeño la fijan en el mes de sus datos.
let testSchoolToday: string | undefined
let loginCounter = 0
const sessionCookies = new Map<string, string>()

async function login(email: string, password = 'test-password-123') {
  if (!app) throw new Error('Test server has not been initialized.')
  // El límite de intentos es por IP y cuenta; cada login usa una IP distinta para no agotarlo.
  const n = ++loginCounter
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'x-forwarded-for': `10.0.${(n >> 8) & 255}.${n & 255}` },
    payload: { email, password },
  })
  const cookie = response.headers['set-cookie']?.toString().split(';')[0]
  if (cookie && response.statusCode === 200) sessionCookies.set(email, cookie)
  if (email === 'admin@test.invalid' && response.statusCode === 200) latestAdminCookie = cookie
  return { response, cookie }
}

// El límite de intentos de login es por cuenta; se reutiliza la sesión ya abierta.
async function sessionCookie(email: string) {
  const existing = sessionCookies.get(email)
  if (existing) return existing
  const { cookie } = await login(email)
  if (!cookie) throw new Error(`No se pudo iniciar sesión con ${email}.`)
  return cookie
}

function authHeaders(cookie: string | undefined) {
  return cookie ? { cookie } : {}
}

// Borra clases y horarios de prueba (también sus asistencias pasadas, que la base de datos protege
// salvo en el borrado controlado de un instructor).
async function removeTestClasses(eventIds: (string | number)[], ruleIds: (string | number)[]) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('kungfu.delete_instructor', 'true', true)")
    await client.query('DELETE FROM participaciones_serie WHERE id_horario_recurrente = ANY($1::bigint[])', [ruleIds])
    await client.query('DELETE FROM inscripciones WHERE id_curso_agendado = ANY($1::bigint[])', [eventIds])
    await client.query('DELETE FROM cursos_agendados WHERE id_curso_agendado = ANY($1::bigint[]) OR id_horario_recurrente = ANY($2::bigint[])', [eventIds, ruleIds])
    await client.query('DELETE FROM horarios_recurrentes WHERE id_horario_recurrente = ANY($1::bigint[])', [ruleIds])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function listExamReadyFor(cookie: string) {
  return (await app.inject({ url: '/api/database/students/exam-ready', headers: authHeaders(cookie) })).json()
}

beforeAll(async () => {
  // Las pruebas de agenda usan fechas de los años 2090 para no chocar entre sí;
  // la prueba del horizonte del calendario lo vuelve a fijar en un año.
  config.calendarHorizonDays = 100 * 366
  adminUrl = makeAdminUrl()
  await withAdminClient(async (client) => {
    await client.query(`CREATE DATABASE ${quoteDatabaseName(testDatabaseName)}`)
    await client.query(`COMMENT ON DATABASE ${quoteDatabaseName(testDatabaseName)} IS '${testDatabaseMarker}'`)
  })

  const databaseUrl = new URL(adminUrl)
  databaseUrl.pathname = `/${testDatabaseName}`
  pool = createPool(databaseUrl.toString())
  await migrateDatabase(pool)
  ids = await seedAccountsAndCourses()
  app = await createApp({ pool, runMigrations: false, schoolToday: () => testSchoolToday ?? schoolToday() })
  await app.ready()
}, 30_000)

afterAll(async () => {
  if (app) await app.close()
  else if (pool) await pool.end()
  if (adminUrl) {
    await withAdminClient(async (client) => {
      const marker = await client.query<{ description: string | null }>(`
        SELECT shobj_description(oid, 'pg_database') AS description
        FROM pg_database WHERE datname = $1
      `, [testDatabaseName])
      if (marker.rows[0]?.description !== testDatabaseMarker) return
      await client.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [testDatabaseName])
      await client.query(`DROP DATABASE ${quoteDatabaseName(testDatabaseName)}`)
    })
  }
}, 30_000)

describe('auth and backwards-compatible database API', () => {
  it('keeps the login, session and logout contract', async () => {
    const { response, cookie } = await login('admin@test.invalid')
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ authenticated: true, role: 'ADMIN', userId: ids.admin })
    expect(cookie).toBeTruthy()

    const me = await app.inject({ url: '/api/auth/me', headers: authHeaders(cookie) })
    expect(me.statusCode).toBe(200)
    expect(me.json()).toMatchObject({ role: 'ADMIN', displayName: 'Admin test' })

    const logout = await app.inject({ method: 'DELETE', url: '/api/auth/logout', headers: authHeaders(cookie) })
    expect(logout.statusCode).toBe(200)
    expect(logout.json()).toEqual({ authenticated: false })
    const afterLogout = await app.inject({ url: '/api/auth/me', headers: authHeaders(cookie) })
    expect(afterLogout.statusCode).toBe(401)
  })

  it('keeps the session one month in the browser and three months in the installed app', async () => {
    const day = 24 * 60 * 60
    const sessionFor = async (installedApp: boolean, ip: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: ip,
        payload: { email: 'student@test.invalid', password: 'test-password-123', installedApp },
      })
      expect(response.statusCode).toBe(200)
      const cookie = response.headers['set-cookie']?.toString() ?? ''
      const days = Number(/Max-Age=(\d+)/u.exec(cookie)?.[1]) / day
      const me = await app.inject({ url: '/api/auth/me', headers: { cookie: cookie.split(';')[0]! } })
      expect(me.statusCode).toBe(200)
      return days
    }
    expect(await sessionFor(false, '198.51.100.31')).toBe(30)
    expect(await sessionFor(true, '198.51.100.32')).toBe(90)
    const stored = await pool.query<{ days: number }>(`
      SELECT round(EXTRACT(EPOCH FROM (max(expires_at) - NOW())) / 86400)::int AS days
      FROM api_sessions WHERE role = 'USER'
    `)
    expect(stored.rows[0]!.days).toBe(90)
  })

  it('distinguishes instructor and student roles at login', async () => {
    const teacher = await login('instructor@test.invalid')
    const student = await login('student@test.invalid')
    expect(teacher.response.json()).toMatchObject({
      role: 'INSTRUCTOR',
      userId: ids.instructorStudent,
      studentId: ids.instructorStudent,
      instructorId: ids.instructor,
    })
    expect(student.response.json()).toMatchObject({ role: 'USER', userId: ids.student, studentId: ids.student, instructorId: null })
  })

  it('derives instructor permissions from the student flag on every request', async () => {
    const { cookie: adminCookie } = await login('admin@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(adminCookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: 'Toggle Ñandú', id_grado: ids.grade, id_estilo_principal: ids.style, correo_electronico: 'toggle@test.invalid' },
    })
    expect(created.statusCode).toBe(200)
    expect(created.json()).not.toHaveProperty('password_hash')
    const studentId = Number(created.json().id_alumno)

    const { response, cookie } = await login('toggle@test.invalid', 'test-password-123')
    expect(response.json()).toMatchObject({ role: 'USER', instructorId: null })

    const promoted = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(adminCookie),
      payload: { es_instructor: true, password_hash: '' },
    })
    expect(promoted.statusCode).toBe(200)
    const me = await app.inject({ url: '/api/auth/me', headers: authHeaders(cookie) })
    expect(me.json()).toMatchObject({ role: 'INSTRUCTOR', studentId })
    const linked = await pool.query('SELECT id_instructor, nombre, activo FROM instructores WHERE id_alumno = $1', [studentId])
    expect(linked.rows[0]).toMatchObject({ nombre: 'Toggle Ñandú', activo: true })
    expect(Number(me.json().instructorId)).toBe(Number(linked.rows[0].id_instructor))
    expect((await login('toggle@test.invalid', 'test-password-123')).response.statusCode).toBe(200)

    const demoted = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(adminCookie),
      payload: { es_instructor: false },
    })
    expect(demoted.statusCode).toBe(200)
    expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(cookie) })).json()).toMatchObject({ role: 'USER', instructorId: null })
    const deactivated = await pool.query('SELECT activo FROM instructores WHERE id_alumno = $1', [studentId])
    expect(deactivated.rows[0].activo).toBe(false)

    await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(adminCookie),
      payload: { activo: false },
    })
    expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(cookie) })).statusCode).toBe(401)
    expect((await login('toggle@test.invalid', 'test-password-123')).response.statusCode).toBe(401)
  })

  it('lets only the admin change student passwords', async () => {
    const { cookie: adminCookie } = await login('admin@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(adminCookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: 'José Pérez', id_grado: ids.grade, id_estilo_principal: ids.style, correo_electronico: 'pwd@test.invalid' },
    })
    const studentId = created.json().id_alumno
    // La contraseña ya no es el nombre: es la que se indica al dar de alta, y sin ella no hay alta.
    expect((await login('pwd@test.invalid', 'joseperez')).response.statusCode).toBe(401)
    expect((await login('pwd@test.invalid', 'test-password-123')).response.statusCode).toBe(200)
    const withoutPassword = await app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(adminCookie),
      payload: { fecha_ingreso: '2092-01-01', nombre: 'Sin Clave', correo_electronico: 'sinclave@test.invalid' },
    })
    expect(withoutPassword.statusCode).toBe(400)
    expect(withoutPassword.json().message).toBe('Indica una contraseña inicial para el alumno.')

    const tooShort = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(adminCookie),
      payload: { password_hash: 'corta' },
    })
    expect(tooShort.statusCode).toBe(400)

    const changed = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(adminCookie),
      payload: { password_hash: 'nueva-clave-1' },
    })
    expect(changed.statusCode).toBe(200)
    expect((await login('pwd@test.invalid', 'test-password-123')).response.statusCode).toBe(401)
    expect((await login('pwd@test.invalid', 'nueva-clave-1')).response.statusCode).toBe(200)

    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const byInstructor = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(instructorCookie),
      payload: { password_hash: 'instructor-clave' },
    })
    expect(byInstructor.statusCode).toBe(403)
    const updatedByInstructor = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(instructorCookie),
      payload: { nombre: 'Alumno actualizado por instructor' },
    })
    expect(updatedByInstructor.statusCode).toBe(403)
    expect((await pool.query('SELECT nombre FROM alumnos WHERE id_alumno = $1', [studentId])).rows[0].nombre).toBe('José Pérez')
    const createdByInstructor = await app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(instructorCookie),
      payload: { fecha_ingreso: '2092-01-01', nombre: 'No permitido', id_grado: ids.grade },
    })
    expect(createdByInstructor.statusCode).toBe(403)
  })

  it('lets admins and instructors add and read student comments, but not students', async () => {
    const { cookie: adminCookie } = await login('admin@test.invalid')
    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const { cookie: studentCookie } = await login('student@test.invalid')
    const addComment = (cookie: string | undefined, comment: string) => app.inject({
      method: 'POST',
      url: `/api/database/students/${ids.student}/comments`,
      headers: authHeaders(cookie),
      payload: { comment },
    })

    const instructorComment = await addComment(instructorCookie, 'Revisar postura en la próxima clase.')
    expect(instructorComment.statusCode).toBe(200)
    expect(instructorComment.json()).toMatchObject({
      author: 'Instructor test', role: 'INSTRUCTOR', comment: 'Revisar postura en la próxima clase.',
    })
    expect(instructorComment.json().createdAt).toBeTruthy()

    const adminComment = await addComment(adminCookie, 'La familia confirmó el cambio de horario.')
    expect(adminComment.statusCode).toBe(200)
    const adminCommentId = adminComment.json().id
    const visibleToInstructor = await app.inject({
      url: `/api/database/students/${ids.student}/comments`, headers: authHeaders(instructorCookie),
    })
    expect(visibleToInstructor.statusCode).toBe(200)
    expect(visibleToInstructor.json()).toHaveLength(2)
    expect(visibleToInstructor.json()).toContainEqual(expect.objectContaining({ author: 'Admin test', role: 'ADMIN' }))
    expect((await app.inject({
      url: `/api/database/students/${ids.student}/comments`, headers: authHeaders(studentCookie),
    })).statusCode).toBe(403)
    expect((await addComment(studentCookie, 'No autorizado')).statusCode).toBe(403)
    expect((await addComment(instructorCookie, '   ')).statusCode).toBe(400)
    const instructorCannotDeleteAdminComment = await app.inject({
      method: 'DELETE',
      url: `/api/database/students/${ids.student}/comments/${adminCommentId}`,
      headers: authHeaders(instructorCookie),
    })
    expect(instructorCannotDeleteAdminComment.statusCode).toBe(403)
    const adminDeletesInstructorComment = await app.inject({
      method: 'DELETE',
      url: `/api/database/students/${ids.student}/comments/${instructorComment.json().id}`,
      headers: authHeaders(adminCookie),
    })
    expect(adminDeletesInstructorComment.statusCode).toBe(200)
    const instructorOwnComment = await addComment(instructorCookie, 'Comentario propio para borrar.')
    const instructorDeletesOwnComment = await app.inject({
      method: 'DELETE',
      url: `/api/database/students/${ids.student}/comments/${instructorOwnComment.json().id}`,
      headers: authHeaders(instructorCookie),
    })
    expect(instructorDeletesOwnComment.statusCode).toBe(200)
    expect((await app.inject({
      method: 'DELETE',
      url: `/api/database/students/${ids.student}/comments/${adminCommentId}`,
      headers: authHeaders(studentCookie),
    })).statusCode).toBe(403)
    expect((await app.inject({ url: `/api/database/students/${ids.student}/comments` })).statusCode).toBe(401)
    const ownComments = await app.inject({
      url: `/api/database/students/${ids.instructorStudent}/comments`, headers: authHeaders(instructorCookie),
    })
    expect(ownComments.statusCode).toBe(403)
    expect((await app.inject({
      url: `/api/database/students/${ids.instructorStudent}/comments`, headers: authHeaders(adminCookie),
    })).statusCode).toBe(200)
  })

  it('limits repeated login attempts per IP and account', async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '198.51.100.10',
        payload: { email: 'limited@test.invalid', password: 'wrong-password' },
      })
      expect(response.statusCode).toBe(401)
    }

    const limited = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.10',
      payload: { email: 'limited@test.invalid', password: 'wrong-password' },
    })
    expect(limited.statusCode).toBe(429)
  })

  it('keeps login limits per visitor when every request arrives from the same proxy', async () => {
    const previous = config.clientIpHeader
    config.clientIpHeader = 'x-real-ip'
    try {
      const attempt = (visitor: string) => app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.213.187.175',
        headers: { 'x-real-ip': visitor },
        payload: { email: 'proxied@test.invalid', password: 'wrong-password' },
      })
      for (let i = 0; i < 10; i += 1) expect((await attempt('203.0.113.50')).statusCode).toBe(401)
      expect((await attempt('203.0.113.50')).statusCode).toBe(429)
      expect((await attempt('203.0.113.51')).statusCode).toBe(401)
    } finally {
      config.clientIpHeader = previous
    }
  })

  it('counts requests per signed-in person, not per shared network', async () => {
    // Cuentas propias: agotar el cupo de las compartidas afectaría a las pruebas siguientes.
    const hash = await bcrypt.hash('test-password-123', 4)
    for (const email of ['cupo.uno@test.invalid', 'cupo.dos@test.invalid']) {
      await pool.query(`
        INSERT INTO alumnos (fecha_ingreso, activo, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
        SELECT CURRENT_DATE, TRUE, id_grado, id_estilo_principal, $1, $2, 'Cupo test'
        FROM alumnos WHERE correo_electronico = 'student@test.invalid'
      `, [email, hash])
    }
    const { cookie: student } = await login('cupo.uno@test.invalid')
    const { cookie: neighbour } = await login('cupo.dos@test.invalid')
    // Todos desde la misma IP, como una familia detrás del mismo router.
    const sameNetwork = '203.0.113.77'
    const participation = (cookie: string | undefined, method: 'POST' | 'DELETE') => app.inject({
      method,
      url: '/api/calendar/events/999999999/participation',
      remoteAddress: sameNetwork,
      headers: authHeaders(cookie),
      ...(method === 'POST' ? { payload: {} } : {}),
    })

    // Apuntarse (y, aparte, «No puedo ir») tiene un cupo de 30 por minuto y persona.
    for (let i = 0; i < 30; i += 1) expect((await participation(student, 'POST')).statusCode).not.toBe(429)
    expect((await participation(student, 'POST')).statusCode).toBe(429)
    // La otra persona de la misma red sigue con su cupo entero.
    expect((await participation(neighbour, 'POST')).statusCode).not.toBe(429)
    // Y quien entra sin sesión desde esa red tampoco queda bloqueado.
    expect((await app.inject({ url: '/api/auth/me', remoteAddress: sameNetwork })).statusCode).not.toBe(429)
  })

  it('accepts a password typed with surrounding spaces, as it was stored trimmed', async () => {
    const { response } = await login('student@test.invalid', '  test-password-123 ')
    expect(response.statusCode).toBe(200)
  })

  it('limits unauthenticated access and retains table metadata/CRUD for admins', async () => {
    expect((await app.inject({ url: '/api/database/tables' })).statusCode).toBe(401)
    const { cookie } = await login('admin@test.invalid')
    const tables = await app.inject({ url: '/api/database/tables', headers: authHeaders(cookie) })
    expect(tables.statusCode).toBe(200)
    expect(tables.json()).toContain('cursos')
    expect(tables.json()).toContain('salas')
    expect(tables.json()).toContain('horarios_recurrentes')
    expect(tables.json()).not.toContain('asistencias_curso')
    expect(tables.json()).not.toContain('node_schema_history')
    expect((await app.inject({ method: 'POST', url: '/api/database/migrate', headers: authHeaders(cookie) })).statusCode).toBe(404)

    const metadata = await app.inject({ url: '/api/database/tables/cursos/columns', headers: authHeaders(cookie) })
    expect(metadata.statusCode).toBe(200)
    expect(metadata.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'tipo_curso' }),
    ]))

    const scheduleMetadata = await app.inject({ url: '/api/database/tables/cursos_agendados/columns', headers: authHeaders(cookie) })
    expect(scheduleMetadata.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'id_curso', foreignKey: { tableName: 'cursos', columnName: 'id_curso' } }),
      expect.objectContaining({ name: 'id_sala', foreignKey: { tableName: 'salas', columnName: 'id_sala' } }),
    ]))

    // La clave compuesta alumno → (grado, estilo) no debe alterar los selectores de estilo y grado.
    const studentMetadata = await app.inject({ url: '/api/database/tables/alumnos/columns', headers: authHeaders(cookie) })
    expect(studentMetadata.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'id_estilo_principal', foreignKey: { tableName: 'estilos', columnName: 'id_estilo' } }),
      expect.objectContaining({ name: 'id_grado', foreignKey: { tableName: 'grados', columnName: 'id_grado' } }),
    ]))

    const inserted = await app.inject({
      method: 'POST',
      url: '/api/database/tables/cursos/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'Curso CRUD', tema: 'Técnica', descripcion: 'Compatibilidad' },
    })
    expect(inserted.statusCode).toBe(200)
    expect(inserted.json()).toMatchObject({ nombre: 'Curso CRUD', tipo_curso: 'HABITUAL' })
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/cursos/rows/${inserted.json().id_curso}`,
      headers: authHeaders(cookie),
      payload: { nombre: 'Curso CRUD editado' },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().nombre).toBe('Curso CRUD editado')

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/database/tables/cursos/rows/${inserted.json().id_curso}`,
      headers: authHeaders(cookie),
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ deleted: true })

    const composite = await app.inject({
      method: 'POST',
      url: '/api/database/tables/instructor_estilo/rows',
      headers: authHeaders(cookie),
      payload: { id_instructor: ids.instructor, id_estilo: ids.style },
    })
    expect(composite.statusCode).toBe(200)
    expect(Number(composite.json().id_instructor)).toBe(ids.instructor)
    const compositeDelete = await app.inject({
      method: 'DELETE',
      url: `/api/database/tables/instructor_estilo/rows/${ids.instructor},${ids.style}`,
      headers: authHeaders(cookie),
    })
    expect(compositeDelete.statusCode).toBe(200)
    expect(compositeDelete.json()).toEqual({ deleted: true })

    const genericRule = await app.inject({
      method: 'POST',
      url: '/api/database/tables/horarios_recurrentes/rows',
      headers: authHeaders(cookie),
      payload: {
        id_curso: ids.habitualCourse,
        id_instructor: ids.instructor,
        id_sala: ids.primaryRoom,
        dia_semana: 2,
        hora_inicio: '12:00',
        hora_fin: '13:00',
        fecha_inicio: '2092-12-01',
      },
    })
    expect(genericRule.statusCode).toBe(200)
    expect(Number(genericRule.json().id_sala)).toBe(ids.primaryRoom)
    const genericRuleId = genericRule.json().id_horario_recurrente
    const updatedRule = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/horarios_recurrentes/rows/${genericRuleId}`,
      headers: authHeaders(cookie),
      payload: { hora_inicio: '13:30', hora_fin: '14:30' },
    })
    expect(updatedRule.statusCode).toBe(200)
    expect(updatedRule.json().hora_inicio).toMatch(/^13:30/u)
    const cancelledRule = await app.inject({
      method: 'DELETE',
      url: `/api/database/tables/horarios_recurrentes/rows/${genericRuleId}`,
      headers: authHeaders(cookie),
    })
    expect(cancelledRule.statusCode).toBe(200)
    expect(cancelledRule.json()).toEqual({ deleted: true })
    const persistedRule = await pool.query('SELECT activo FROM horarios_recurrentes WHERE id_horario_recurrente = $1', [genericRuleId])
    expect(persistedRule.rows[0].activo).toBe(false)

    const special = await app.inject({
      method: 'POST',
      url: '/api/database/tables/cursos/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'Taller de verano', tema: 'Especialización', descripcion: 'Curso puntual' },
    })
    expect(special.statusCode).toBe(200)
    expect(special.json().tipo_curso).toBe('CURSO_ESPECIAL')

    const legacySchedule = await app.inject({
      method: 'POST',
      url: '/api/database/tables/cursos_agendados/rows',
      headers: authHeaders(cookie),
      payload: {
        id_curso: ids.habitualCourse,
        id_instructor: ids.instructor,
        fecha_hora: '2092-10-01T10:00:00',
        activo: true,
      },
    })
    expect(legacySchedule.statusCode).toBe(200)
    expect(legacySchedule.json().fecha_hora_fin).toBe('2092-10-01T11:30:00')
    expect(Number(legacySchedule.json().id_sala)).toBe(ids.primaryRoom)
  })

  it('allows multiple administrator accounts and keeps at least one', async () => {
    const { cookie } = await login('admin@test.invalid')
    const secondAdmin = await app.inject({
      method: 'POST',
      url: '/api/database/tables/administradores/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'Segundo admin', fecha_inicio: '2092-10-01', correo_electronico: 'admin2@test.invalid', password_hash: 'another-test-password' },
    })
    expect(secondAdmin.statusCode).toBe(200)
    expect(secondAdmin.json()).not.toHaveProperty('password_hash')
    expect((await login('admin2@test.invalid', 'another-test-password')).response.json()).toMatchObject({ role: 'ADMIN' })

    const duplicateEmail = await app.inject({
      method: 'POST',
      url: '/api/database/tables/administradores/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'Admin duplicado', correo_electronico: 'admin@test.invalid', password_hash: 'another-test-password' },
    })
    expect(duplicateEmail.statusCode).toBe(409)

    const deleteSecondAdmin = await app.inject({
      method: 'DELETE',
      url: `/api/database/tables/administradores/rows/${secondAdmin.json().id_administrador}`,
      headers: authHeaders(cookie),
    })
    expect(deleteSecondAdmin.statusCode).toBe(200)

    const deleteLastAdmin = await app.inject({
      method: 'DELETE', url: `/api/database/tables/administradores/rows/${ids.admin}`, headers: authHeaders(cookie),
    })
    expect(deleteLastAdmin.statusCode).toBe(409)
  })

  it('never leaves the school without an administrator when two are deleted at once', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const extra = await app.inject({
      method: 'POST',
      url: '/api/database/tables/administradores/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'Admin temporal', fecha_inicio: '2092-10-01', correo_electronico: 'admin3@test.invalid', password_hash: 'another-test-password' },
    })
    expect(extra.statusCode).toBe(200)
    // Otra transacción borra al admin extra con la tabla bloqueada; mientras, llega
    // el borrado del admin principal. Al confirmar, ese borrado debe ver que ya solo
    // queda uno y negarse.
    const other = await pool.connect()
    try {
      await other.query('BEGIN')
      await other.query('LOCK TABLE administradores IN SHARE ROW EXCLUSIVE MODE')
      await other.query('DELETE FROM administradores WHERE id_administrador = $1', [extra.json().id_administrador])
      const pending = app.inject({ method: 'DELETE', url: `/api/database/tables/administradores/rows/${ids.admin}`, headers: authHeaders(cookie) })
      await new Promise((resolve) => setTimeout(resolve, 150))
      await other.query('COMMIT')
      expect((await pending).statusCode).toBe(409)
    } finally {
      other.release()
    }
    const remaining = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM administradores')
    expect(remaining.rows[0]!.n).toBe(1)
  })

  it('closes the student sessions when the administrator changes their password', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(adminCookie),
      payload: { fecha_ingreso: '2092-01-01', activo: true, nombre: 'Alumna reset', correo_electronico: 'reset@test.invalid', password_hash: 'clave-inicial-1', id_grado: ids.grade, id_estilo_principal: ids.style },
    })
    expect(created.statusCode).toBe(200)
    const { cookie: studentCookie } = await login('reset@test.invalid', 'clave-inicial-1')
    expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(studentCookie) })).statusCode).toBe(200)
    const reset = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${created.json().id_alumno}`,
      headers: authHeaders(adminCookie),
      payload: { password_hash: 'clave-nueva-22' },
    })
    expect(reset.statusCode).toBe(200)
    expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(studentCookie) })).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(adminCookie) })).statusCode).toBe(200)
  })

  it('answers 400, not 500, to impossible dates', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const events = await app.inject({ url: '/api/calendar/events?from=2093-02-30T00:00&to=2093-03-05T00:00', headers: authHeaders(cookie) })
    expect(events.statusCode).toBe(400)
    const course = await app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(cookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2093-02-30', activo: true, nombre: 'Fecha imposible', id_grado: ids.grade, id_estilo_principal: ids.style },
    })
    expect(course.statusCode).toBe(400)
  })

  it('keeps a student grade inside their main style and requires a style for grades', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const otherStyle = Number((await pool.query<{ id_estilo: number }>(
      `INSERT INTO estilos (nombre) VALUES ('Estilo alumno test') RETURNING id_estilo`,
    )).rows[0]!.id_estilo)
    const createStudent = (code: string, extra: Record<string, unknown>) => app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(cookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: code, ...extra },
    })
    // Estilo y grado son opcionales al crear el alumno.
    const bare = await createStudent('TEST-BARE', {})
    expect(bare.statusCode).toBe(200)
    expect(bare.json()).toMatchObject({ id_grado: null, id_estilo_principal: null })
    expect((await createStudent('TEST-OK', { id_estilo_principal: ids.style, id_grado: ids.grade })).statusCode).toBe(200)
    // Un grado exige estilo y debe ser del estilo del alumno.
    expect((await createStudent('TEST-NO-STYLE', { id_grado: ids.grade })).statusCode).toBe(400)
    expect((await createStudent('TEST-OTHER', { id_estilo_principal: otherStyle, id_grado: ids.grade })).statusCode).toBe(400)

    const studentId = bare.json().id_alumno
    const update = (payload: Record<string, unknown>) => app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(cookie),
      payload,
    })
    expect((await update({ id_grado: ids.grade })).statusCode).toBe(400)
    expect((await update({ id_estilo_principal: ids.style, id_grado: ids.grade })).statusCode).toBe(200)
    expect((await update({ id_estilo_principal: otherStyle })).statusCode).toBe(400)
    expect((await update({ id_estilo_principal: otherStyle, id_grado: '' })).statusCode).toBe(200)
    expect((await update({ id_estilo_principal: null })).statusCode).toBe(200)

    const grade = await app.inject({
      method: 'POST',
      url: '/api/database/tables/grados/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'Grado sin estilo', orden_grado: 9001, color_cinturon: 'Rojo', formas_requeridas: 0 },
    })
    expect(grade.statusCode).toBe(400)
  })

  it('allows the same grade order in different styles but not within one style', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const otherStyle = Number((await pool.query<{ id_estilo: number }>(
      `INSERT INTO estilos (nombre) VALUES ('Estilo orden test') RETURNING id_estilo`,
    )).rows[0]!.id_estilo)
    const create = (style: number, name: string) => app.inject({
      method: 'POST',
      url: '/api/database/tables/grados/rows',
      headers: authHeaders(cookie),
      payload: { nombre: name, orden_grado: 9100, color_cinturon: 'Rojo', formas_requeridas: 0, id_estilo: style },
    })
    expect((await create(ids.style, 'Orden estilo A')).statusCode).toBe(200)
    expect((await create(otherStyle, 'Orden estilo B')).statusCode).toBe(200)
    expect((await create(ids.style, 'Orden repetido')).statusCode).toBe(409)
  })

  it('requires a style as the instructor specialty', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const update = (payload: Record<string, unknown>) => app.inject({
      method: 'PUT',
      url: `/api/database/tables/instructores/rows/${ids.instructor}`,
      headers: authHeaders(cookie),
      payload,
    })
    expect((await update({ id_estilo_especialidad: '' })).statusCode).toBe(400)
    expect((await update({ id_estilo_especialidad: null })).statusCode).toBe(400)
    const saved = await update({ id_estilo_especialidad: ids.style })
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toMatchObject({ id_estilo_especialidad: String(ids.style) })
    const created = await app.inject({
      method: 'POST',
      url: '/api/database/tables/instructores/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'Instructor sin estilo', fecha_contratacion: '2092-01-01' },
    })
    expect(created.statusCode).toBe(400)
  })

  it('creates instructor accounts through students and retains the student when removing the instructor', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const create = () => app.inject({
      method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(cookie),
      payload: { fecha_ingreso: '2092-01-01', nombre: 'Nuevo Instructor', es_instructor: true, password_hash: 'test-password-123' },
    })
    const first = await create()
    const second = await create()
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.json().correo_electronico).toBe('nuevoinstructor@wushu.com')
    expect(second.json().correo_electronico).toBe('nuevoinstructor2@wushu.com')
    const firstId = first.json().id_alumno
    const instructor = await pool.query<{ id_instructor: string }>('SELECT id_instructor::text FROM instructores WHERE id_alumno = $1', [firstId])
    expect(instructor.rows).toHaveLength(1)
    const impact = await app.inject({
      url: `/api/database/instructors/${instructor.rows[0]!.id_instructor}/deletion-impact`, headers: authHeaders(cookie),
    })
    expect(impact.json()).toEqual({ hasAssignments: false, hasClassHistory: false })
    expect((await login('nuevoinstructor@wushu.com')).response.json()).toMatchObject({ role: 'INSTRUCTOR', studentId: Number(firstId) })
    const direct = await app.inject({
      method: 'POST', url: '/api/database/tables/instructores/rows', headers: authHeaders(cookie),
      payload: { nombre: 'Sin alumno', id_estilo_especialidad: ids.style },
    })
    expect(direct.statusCode).toBe(400)
    expect((await app.inject({
      method: 'DELETE', url: `/api/database/tables/instructores/rows/${instructor.rows[0]!.id_instructor}`, headers: authHeaders(cookie),
    })).json()).toEqual({ deleted: true })
    const student = await pool.query('SELECT es_instructor FROM alumnos WHERE id_alumno = $1', [firstId])
    expect(student.rows[0].es_instructor).toBe(false)
    await pool.query("UPDATE alumnos SET nombre = 'Nuevo nombre' WHERE id_alumno = $1", [firstId])
    expect((await pool.query('SELECT 1 FROM instructores WHERE id_alumno = $1', [firstId])).rowCount).toBe(0)
  })

  it('requires confirmation before deleting an instructor and assigned history', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const created = await app.inject({
      method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(cookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: 'Instructor asignado', es_instructor: true, id_estilo_principal: ids.style },
    })
    expect(created.statusCode).toBe(200)
    const studentId = created.json().id_alumno
    const instructorId = (await pool.query<{ id_instructor: string }>(
      'SELECT id_instructor::text FROM instructores WHERE id_alumno = $1', [studentId],
    )).rows[0]!.id_instructor
    const impactUrl = `/api/database/instructors/${instructorId}/deletion-impact`
    expect((await app.inject({ url: impactUrl, headers: authHeaders(cookie) })).json()).toEqual({ hasAssignments: false, hasClassHistory: false })
    await pool.query('INSERT INTO instructor_estilo (id_instructor, id_estilo) VALUES ($1, $2)', [instructorId, ids.style])
    const rule = await pool.query<{ id_horario_recurrente: string }>(`
      INSERT INTO horarios_recurrentes (id_curso, id_instructor, dia_semana, hora_inicio, hora_fin, fecha_inicio)
      VALUES ($1, $2, 1, '10:00', '11:00', DATE '2020-01-01') RETURNING id_horario_recurrente::text
    `, [ids.habitualCourse, instructorId])
    const ruleId = rule.rows[0]!.id_horario_recurrente
    const event = await pool.query<{ id_curso_agendado: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, id_horario_recurrente, fecha_recurrencia)
      VALUES ($1, $2, $3, TIMESTAMP '2020-01-06 10:00', TIMESTAMP '2020-01-06 11:00', $4, DATE '2020-01-06')
      RETURNING id_curso_agendado::text
    `, [ids.habitualCourse, instructorId, ids.primaryRoom, ruleId])
    const eventId = event.rows[0]!.id_curso_agendado
    await pool.query("INSERT INTO participaciones_evento (id_alumno, id_curso_agendado, rol) VALUES ($1, $2, 'ALUMNO')", [ids.student, eventId])
    await pool.query('INSERT INTO inscripciones (id_alumno, id_curso_agendado) VALUES ($1, $2)', [ids.student, eventId])
    const otherRule = await pool.query<{ id_horario_recurrente: string }>(`
      INSERT INTO horarios_recurrentes (id_curso, id_instructor, dia_semana, hora_inicio, hora_fin, fecha_inicio)
      VALUES ($1, $2, 1, '10:00', '11:00', DATE '2090-01-01') RETURNING id_horario_recurrente::text
    `, [ids.habitualCourse, ids.secondInstructor])
    const otherRuleId = otherRule.rows[0]!.id_horario_recurrente
    const otherEvent = await pool.query<{ id_curso_agendado: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, id_horario_recurrente, fecha_recurrencia)
      VALUES ($1, $2, $3, TIMESTAMP '2090-01-01 10:00', TIMESTAMP '2090-01-01 11:00', $4, DATE '2090-01-01')
      RETURNING id_curso_agendado::text
    `, [ids.habitualCourse, ids.secondInstructor, ids.secondRoom, otherRuleId])
    const otherEventId = otherEvent.rows[0]!.id_curso_agendado
    await pool.query("INSERT INTO participaciones_evento (id_alumno, id_curso_agendado, rol) VALUES ($1, $2, 'INSTRUCTOR')", [studentId, otherEventId])
    await pool.query("INSERT INTO participaciones_serie (id_alumno, id_horario_recurrente, rol, fecha_desde) VALUES ($1, $2, 'INSTRUCTOR', DATE '2090-01-01')", [studentId, otherRuleId])
    await pool.query("INSERT INTO invitaciones_evento (id_alumno, id_curso_agendado, rol, invitado_por_rol, invitado_por_id) VALUES ($1, $2, 'INSTRUCTOR', 'ADMIN', $3)", [studentId, otherEventId, ids.admin])
    expect((await app.inject({ url: impactUrl, headers: authHeaders(cookie) })).json()).toEqual({ hasAssignments: true, hasClassHistory: true })
    // Sin confirmar no se borra; al confirmar, sus clases (también las pasadas) se quedan sin instructor
    // y conservan su historial, con las asistencias de otras personas.
    const deleteUrl = `/api/database/tables/instructores/rows/${instructorId}`
    expect((await app.inject({ method: 'DELETE', url: deleteUrl, headers: authHeaders(cookie) })).statusCode).toBe(409)
    expect((await pool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [eventId])).rowCount).toBe(1)
    const removed = await app.inject({ method: 'DELETE', url: `${deleteUrl}?confirmAssignments=true`, headers: authHeaders(cookie) })
    expect(removed.statusCode).toBe(200)
    expect(removed.json()).toEqual({ deleted: true })
    expect((await pool.query('SELECT 1 FROM instructores WHERE id_instructor = $1', [instructorId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM instructor_estilo WHERE id_instructor = $1', [instructorId])).rowCount).toBe(0)
    expect((await pool.query('SELECT id_instructor FROM horarios_recurrentes WHERE id_horario_recurrente = $1', [ruleId])).rows[0]).toEqual({ id_instructor: null })
    expect((await pool.query('SELECT id_instructor FROM cursos_agendados WHERE id_curso_agendado = $1', [eventId])).rows[0]).toEqual({ id_instructor: null })
    expect((await pool.query('SELECT 1 FROM participaciones_evento WHERE id_curso_agendado = $1', [eventId])).rowCount).toBe(1)
    expect((await pool.query('SELECT 1 FROM inscripciones WHERE id_curso_agendado = $1', [eventId])).rowCount).toBe(1)
    expect((await pool.query('SELECT es_instructor FROM alumnos WHERE id_alumno = $1', [studentId])).rows[0]).toEqual({ es_instructor: false })
    expect((await pool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [otherEventId])).rowCount).toBe(1)
    expect((await pool.query('SELECT 1 FROM participaciones_evento WHERE id_curso_agendado = $1 AND id_alumno = $2', [otherEventId, studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM participaciones_serie WHERE id_horario_recurrente = $1 AND id_alumno = $2', [otherRuleId, studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM invitaciones_evento WHERE id_curso_agendado = $1 AND id_alumno = $2', [otherEventId, studentId])).rowCount).toBe(0)
    await removeTestClasses([eventId, otherEventId], [ruleId, otherRuleId])
  })

  it('requires confirmation when the instructor only participates in another course', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const created = await app.inject({
      method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(cookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: 'Instructor participante', es_instructor: true },
    })
    expect(created.statusCode).toBe(200)
    const studentId = created.json().id_alumno
    const instructorId = (await pool.query<{ id_instructor: string }>(
      'SELECT id_instructor::text FROM instructores WHERE id_alumno = $1', [studentId],
    )).rows[0]!.id_instructor
    const event = await pool.query<{ id_curso_agendado: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, fecha_hora, fecha_hora_fin)
      VALUES ($1, $2, TIMESTAMP '2090-01-02 10:00', TIMESTAMP '2090-01-02 11:00')
      RETURNING id_curso_agendado::text
    `, [ids.specialCourse, ids.secondInstructor])
    const eventId = event.rows[0]!.id_curso_agendado
    await pool.query("INSERT INTO participaciones_evento (id_alumno, id_curso_agendado, rol) VALUES ($1, $2, 'INSTRUCTOR')", [studentId, eventId])
    expect((await app.inject({ url: `/api/database/instructors/${instructorId}/deletion-impact`, headers: authHeaders(cookie) })).json()).toEqual({ hasAssignments: true, hasClassHistory: false })
    const deleteUrl = `/api/database/tables/instructores/rows/${instructorId}`
    expect((await app.inject({ method: 'DELETE', url: deleteUrl, headers: authHeaders(cookie) })).statusCode).toBe(409)
    expect((await app.inject({ method: 'DELETE', url: `${deleteUrl}?confirmAssignments=true`, headers: authHeaders(cookie) })).statusCode).toBe(200)
    expect((await pool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [eventId])).rowCount).toBe(1)
    await pool.query('DELETE FROM cursos_agendados WHERE id_curso_agendado = $1', [eventId])
  })

  it('deleting an instructor account leaves their classes without instructor, keeping history', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const created = await app.inject({
      method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(cookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: 'Instructor para borrar', es_instructor: true, id_estilo_principal: ids.style },
    })
    expect(created.statusCode).toBe(200)
    const studentId = created.json().id_alumno
    const instructorId = (await pool.query<{ id_instructor: string }>(
      'SELECT id_instructor::text FROM instructores WHERE id_alumno = $1', [studentId],
    )).rows[0]!.id_instructor
    await pool.query('INSERT INTO instructor_estilo (id_instructor, id_estilo) VALUES ($1, $2)', [instructorId, ids.style])
    const rule = await pool.query<{ id_horario_recurrente: string }>(`
      INSERT INTO horarios_recurrentes (id_curso, id_instructor, dia_semana, hora_inicio, hora_fin, fecha_inicio)
      VALUES ($1, $2, 1, '10:00', '11:00', DATE '2020-01-01')
      RETURNING id_horario_recurrente::text
    `, [ids.habitualCourse, instructorId])
    const ruleId = rule.rows[0]!.id_horario_recurrente
    const event = await pool.query<{ id_curso_agendado: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, id_horario_recurrente, fecha_recurrencia)
      VALUES ($1, $2, $3, TIMESTAMP '2020-01-06 10:00', TIMESTAMP '2020-01-06 11:00', $4, DATE '2020-01-06')
      RETURNING id_curso_agendado::text
    `, [ids.habitualCourse, instructorId, ids.primaryRoom, ruleId])
    const eventId = event.rows[0]!.id_curso_agendado
    await pool.query("INSERT INTO participaciones_evento (id_alumno, id_curso_agendado, rol) VALUES ($1, $2, 'ALUMNO')", [ids.student, eventId])
    await pool.query('INSERT INTO inscripciones (id_alumno, id_curso_agendado) VALUES ($1, $2)', [ids.student, eventId])
    await pool.query("INSERT INTO participaciones_serie (id_alumno, id_horario_recurrente, rol, fecha_desde) VALUES ($1, $2, 'ALUMNO', DATE '2020-01-01')", [ids.student, ruleId])
    const otherRule = await pool.query<{ id_horario_recurrente: string }>(`
      INSERT INTO horarios_recurrentes (id_curso, id_instructor, dia_semana, hora_inicio, hora_fin, fecha_inicio, fecha_fin)
      VALUES ($1, $2, EXTRACT(DOW FROM DATE '2095-01-03'), '14:00', '15:00', DATE '2095-01-03', DATE '2095-01-03')
      RETURNING id_horario_recurrente::text
    `, [ids.habitualCourse, ids.secondInstructor])
    const otherRuleId = otherRule.rows[0]!.id_horario_recurrente
    const reassigned = await pool.query<{ id_curso_agendado: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, id_horario_recurrente, fecha_recurrencia)
      VALUES ($1, $2, $3, TIMESTAMP '2095-01-03 14:00', TIMESTAMP '2095-01-03 15:00', $4, DATE '2095-01-03')
      RETURNING id_curso_agendado::text
    `, [ids.habitualCourse, instructorId, ids.secondRoom, otherRuleId])

    const deleted = await app.inject({
      method: 'DELETE', url: `/api/database/tables/alumnos/rows/${studentId}`, headers: authHeaders(cookie),
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ deleted: true })
    expect((await pool.query('SELECT 1 FROM alumnos WHERE id_alumno = $1', [studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM instructores WHERE id_instructor = $1', [instructorId])).rowCount).toBe(0)
    for (const id of [eventId, reassigned.rows[0]!.id_curso_agendado]) {
      expect((await pool.query('SELECT id_instructor FROM cursos_agendados WHERE id_curso_agendado = $1', [id])).rows[0]).toEqual({ id_instructor: null })
    }
    expect((await pool.query('SELECT id_instructor FROM horarios_recurrentes WHERE id_horario_recurrente = $1', [ruleId])).rows[0]).toEqual({ id_instructor: null })
    expect((await pool.query('SELECT 1 FROM participaciones_evento WHERE id_curso_agendado = $1', [eventId])).rowCount).toBe(1)
    // En el calendario sale «sin instructor» y el admin la ve en la lista para asignar a otro.
    const calendar = (await app.inject({ url: '/api/calendar/events?from=2095-01-03T00:00&to=2095-01-03T23:59', headers: authHeaders(cookie) })).json()
    expect(calendar.find((item: { id_curso_agendado: string }) => item.id_curso_agendado === reassigned.rows[0]!.id_curso_agendado)).toMatchObject({ sin_instructor: true, instructor_nombre: null, id_instructor: null })
    const pending = (await app.inject({ url: '/api/database/classes/without-instructor', headers: authHeaders(cookie) })).json()
    expect(pending.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ id_curso_agendado: reassigned.rows[0]!.id_curso_agendado, instructor_anterior: null })]))
    await removeTestClasses([eventId, reassigned.rows[0]!.id_curso_agendado], [ruleId, otherRuleId])
  })

  it('removes a student witness and updates affected performance decisions', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    const created = await app.inject({
      method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(cookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: 'Testigo para borrar', id_estilo_principal: ids.style },
    })
    expect(created.statusCode).toBe(200)
    const witnessId = created.json().id_alumno
    const records = await pool.query<{ id_desempeno: string; fecha: string }>(`
      INSERT INTO desempenos_diarios (id_alumno, fecha, trabajo_fisico, aprobado_en, resuelto_por_administrador)
      VALUES ($1, DATE '2001-01-01', TRUE, NULL, FALSE),
             ($1, DATE '2001-01-02', TRUE, NULL, FALSE),
             ($1, DATE '2001-01-03', TRUE, CURRENT_TIMESTAMP, FALSE),
             ($1, DATE '2001-01-04', TRUE, CURRENT_TIMESTAMP, TRUE)
      RETURNING id_desempeno::text, fecha::text
    `, [ids.student])
    const [unreachable, stillPossible, approved, adminApproved] = records.rows.map((row) => row.id_desempeno)
    await pool.query(`
      INSERT INTO desempeno_confirmaciones (id_desempeno, id_alumno_confirmante, estado)
      VALUES ($1, $5, 'PENDING'), ($1, $6, 'PENDING'),
             ($2, $5, 'PENDING'), ($2, $6, 'CONFIRMED'), ($2, $7, 'PENDING'),
             ($3, $5, 'CONFIRMED'), ($3, $6, 'CONFIRMED'),
             ($4, $5, 'CONFIRMED'), ($4, $6, 'CONFIRMED')
    `, [unreachable, stillPossible, approved, adminApproved, witnessId, ids.instructorStudent, ids.secondInstructorStudent])
    const deleted = await app.inject({
      method: 'DELETE', url: `/api/database/tables/alumnos/rows/${witnessId}`, headers: authHeaders(cookie),
    })
    expect(deleted.statusCode).toBe(200)
    const states = await pool.query(`
      SELECT id_desempeno::text, aprobado_en IS NOT NULL AS approved, rechazado_en IS NOT NULL AS rejected
      FROM desempenos_diarios WHERE id_desempeno = ANY($1::bigint[]) ORDER BY id_desempeno
    `, [[unreachable, stillPossible, approved, adminApproved]])
    expect(states.rows).toEqual([
      { id_desempeno: unreachable, approved: false, rejected: true },
      { id_desempeno: stillPossible, approved: false, rejected: false },
      { id_desempeno: approved, approved: true, rejected: false },
      { id_desempeno: adminApproved, approved: true, rejected: false },
    ])
    expect((await pool.query('SELECT estado FROM desempeno_confirmaciones WHERE id_desempeno = $1', [unreachable])).rows).toEqual([{ estado: 'NOT_REQUIRED' }])
    expect((await pool.query('SELECT 1 FROM desempeno_confirmaciones WHERE id_alumno_confirmante = $1', [witnessId])).rowCount).toBe(0)
    await pool.query('DELETE FROM desempenos_diarios WHERE id_desempeno = ANY($1::bigint[])', [[unreachable, stillPossible, approved, adminApproved]])
  })

  it('blocks student writes to generic tables and their access to admin data', async () => {
    const { cookie } = await login('student@test.invalid')
    const admins = await app.inject({ url: '/api/database/tables/administradores/rows', headers: authHeaders(cookie) })
    const students = await app.inject({ url: '/api/database/tables/alumnos/rows', headers: authHeaders(cookie) })
    const insert = await app.inject({
      method: 'POST',
      url: '/api/database/tables/cursos/rows',
      headers: authHeaders(cookie),
      payload: { nombre: 'No autorizado', tema: 'X' },
    })
    expect(admins.statusCode).toBe(403)
    expect(students.statusCode).toBe(403)
    expect(insert.statusCode).toBe(403)
    expect((await app.inject({
      url: '/api/calendar/events?from=2092-10-01T00:00&to=2092-10-02T00:00',
      headers: authHeaders(cookie),
    })).statusCode).toBe(200)
  })

  it('limits instructor data access to school records and keeps sensitive data private', async () => {
    const { cookie } = await login('instructor@test.invalid')
    const tables = await app.inject({ url: '/api/database/tables', headers: authHeaders(cookie) })
    expect(tables.statusCode).toBe(200)
    expect(tables.json()).toEqual(expect.arrayContaining([
      'alumnos', 'cursos', 'formas', 'estilos', 'cursos_agendados', 'horarios_recurrentes',
    ]))
    expect(tables.json()).not.toContain('administradores')
    const students = await app.inject({
      url: '/api/database/tables/alumnos/rows?limit=1',
      headers: authHeaders(cookie),
    })
    expect(students.statusCode).toBe(200)
    expect(students.json()[0]).not.toHaveProperty('password_hash')
    expect(students.json()[0]).toHaveProperty('nombre')
    expect(students.json()[0]).not.toHaveProperty('correo_electronico')
    expect(students.json()[0]).not.toHaveProperty('fecha_nacimiento')
    const studentColumns = await app.inject({ url: '/api/database/tables/alumnos/columns', headers: authHeaders(cookie) })
    expect(studentColumns.json().map((column: { name: string }) => column.name)).not.toEqual(
      expect.arrayContaining(['correo_electronico']),
    )
    const adminCookie = await sessionCookie('admin@test.invalid')
    const adminStudents = await app.inject({ url: '/api/database/tables/alumnos/rows?limit=1', headers: authHeaders(adminCookie) })
    expect(adminStudents.json()[0]).toHaveProperty('correo_electronico')
    expect((await app.inject({ url: '/api/database/tables/administradores/rows', headers: authHeaders(cookie) })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/database/tables/alumno_forma_progreso/rows', headers: authHeaders(cookie) })).statusCode).toBe(403)
    expect((await app.inject({ method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(cookie), payload: {} })).statusCode).toBe(403)
    expect((await app.inject({ method: 'PUT', url: `/api/database/tables/cursos/rows/${ids.habitualCourse}`, headers: authHeaders(cookie), payload: { nombre: 'No permitido' } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'DELETE', url: `/api/database/tables/alumnos/rows/${ids.student}`, headers: authHeaders(cookie) })).statusCode).toBe(403)
    const instructors = await app.inject({ url: '/api/calendar/instructors', headers: authHeaders(cookie) })
    expect(instructors.statusCode).toBe(200)
    expect(instructors.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id_instructor: String(ids.instructor), nombre: 'Instructor test', activo: true }),
    ]))
    expect(instructors.json()[0]).not.toHaveProperty('correo_electronico')
    expect(instructors.json()[0]).not.toHaveProperty('password_hash')
  })

  it('returns today\'s active student birthdays to admins, students and instructors', async () => {
    await pool.query(`
      UPDATE alumnos
      SET fecha_nacimiento = make_date(
        2000,
        EXTRACT(MONTH FROM CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::int,
        EXTRACT(DAY FROM CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::int
      )
      WHERE id_alumno = $1
    `, [ids.student])
    const admin = await login('admin@test.invalid')
    const student = await login('student@test.invalid')
    const instructor = await login('instructor@test.invalid')

    for (const cookie of [admin.cookie, student.cookie, instructor.cookie]) {
      const response = await app.inject({ url: '/api/me/birthdays/today', headers: authHeaders(cookie) })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toContainEqual({ id: ids.student, name: 'Alumno test' })
    }

    expect((await app.inject({ url: '/api/me/birthdays/today' })).statusCode).toBe(401)
    await pool.query("UPDATE alumnos SET fecha_nacimiento = DATE '2000-01-01' WHERE id_alumno = $1", [ids.student])
  })

  it('shows students and instructors only their own profile and known forms', async () => {
    const forms = await pool.query<{ id_forma: number }>(`
      INSERT INTO formas (id_estilo, nombre, descripcion)
      VALUES ($1, 'Forma perfil sabida', 'Primera forma'), ($1, 'Forma perfil pendiente', NULL)
      RETURNING id_forma
    `, [ids.style])
    const [knownForm, pendingForm] = forms.rows.map((row) => Number(row.id_forma))
    await pool.query(`INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, DATE '2091-03-04')`, [ids.student, knownForm])
    await pool.query(`INSERT INTO grado_forma (id_grado, id_forma, es_opcional) VALUES ($1, $2, FALSE), ($1, $3, FALSE)`, [ids.grade, knownForm, pendingForm])

    expect((await app.inject({ url: '/api/me/profile' })).statusCode).toBe(401)

    const { cookie: adminCookie } = await login('admin@test.invalid')
    const adminKnownForms = await app.inject({
      url: `/api/database/students/${ids.student}/known-forms`,
      headers: authHeaders(adminCookie),
    })
    expect(adminKnownForms.statusCode).toBe(200)

    const { cookie: studentCookie } = await login('student@test.invalid')
    const studentProfile = await app.inject({ url: '/api/me/profile?id=1', headers: authHeaders(studentCookie) })
    expect(studentProfile.statusCode).toBe(200)
    const body = studentProfile.json()
    expect(body.student).toMatchObject({ id: ids.student, name: 'Alumno test', birthDate: '2000-01-01', isInstructor: false })
    expect(body.student).not.toHaveProperty('password_hash')
    expect(body.grade).toMatchObject({ id: ids.grade, name: 'Test cintura', style: { id: ids.style, name: 'Estilo test' } })
    expect(body.student.mainStyle).toEqual({ id: ids.style, name: 'Estilo test' })
    // Cada forma sabida lleva el cinturón al que pertenece (currículum marcial).
    expect(body.knownForms).toEqual([      { id: knownForm, name: 'Forma perfil sabida', description: 'Primera forma', style: 'Estilo test', learnedOn: '2091-03-04', belt: { id: ids.grade, name: 'Test cintura', order: 101, beltColor: 'Negro', kind: 'obligatoria' } },
    ])
    expect(adminKnownForms.json()).toHaveLength(body.knownForms.length)
    expect(adminKnownForms.json()[0]).toMatchObject({ cinturon_nombre: 'Test cintura', cinturon_tipo: 'obligatoria' })
    expect(adminKnownForms.json().map((form: { id_forma: string }) => Number(form.id_forma)))
      .toEqual(body.knownForms.map((form: { id: number }) => form.id))
    expect(body.gradeForms).toEqual([
      expect.objectContaining({ id: pendingForm, optional: false, known: false }),
      expect.objectContaining({ id: knownForm, optional: false, known: true }),
    ])
    expect(body.instructor).toBeNull()

    const { cookie: instructorCookie } = await login('instructor2@test.invalid')
    const instructorProfile = await app.inject({ url: '/api/me/profile', headers: authHeaders(instructorCookie) })
    expect(instructorProfile.statusCode).toBe(200)
    expect(instructorProfile.json().student.name).toBe('Instructor dos')
    expect(instructorProfile.json().knownForms).toEqual([])
    expect(instructorProfile.json().instructor).toMatchObject({ id: ids.secondInstructor, specialty: 'Estilo test', active: true })
    expect((await app.inject({
      url: `/api/database/students/${ids.student}/known-forms`,
      headers: authHeaders(instructorCookie),
    })).statusCode).toBe(200)

    // El alumno marca las formas de su grado que está aprendiendo y su avance.
    const otherForm = Number((await pool.query<{ id_forma: number }>(`
      INSERT INTO formas (id_estilo, nombre) VALUES ($1, 'Forma de otro grado') RETURNING id_forma
    `, [ids.style])).rows[0]!.id_forma)
    const progress = (id: number | undefined, payload: unknown) => app.inject({
      method: 'PUT', url: `/api/me/forms/${id}/progress`, headers: authHeaders(studentCookie), payload: payload as object,
    })
    expect((await app.inject({ method: 'PUT', url: `/api/me/forms/${pendingForm}/progress`, payload: { percent: 40 } })).statusCode).toBe(401)
    expect((await progress(pendingForm, { percent: 140 })).statusCode).toBe(400)
    expect((await progress(otherForm, { percent: 10 })).statusCode).toBe(404)
    expect((await progress(knownForm, { percent: 10 })).statusCode).toBe(409)
    const saved = await progress(pendingForm, { percent: 40 })
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toMatchObject({ formId: pendingForm, percent: 40 })
    expect((await progress(pendingForm, { percent: 75 })).json().percent).toBe(75)
    const withProgress = (await app.inject({ url: '/api/me/profile', headers: authHeaders(studentCookie) })).json()
    expect(withProgress.gradeForms).toEqual([
      expect.objectContaining({ id: pendingForm, known: false, learning: expect.objectContaining({ percent: 75 }) }),
      expect.objectContaining({ id: knownForm, known: true, learning: null }),
    ])
    const adminLearningForms = await app.inject({
      url: `/api/database/students/${ids.student}/learning-forms`,
      headers: authHeaders(adminCookie),
    })
    expect(adminLearningForms.statusCode).toBe(200)
    expect(adminLearningForms.json()).toEqual([
      expect.objectContaining({
        id_alumno: String(ids.student), id_forma: String(pendingForm), nombre: 'Forma perfil pendiente', porcentaje: 75,
      }),
    ])
    const instructorMarkedProgress = await app.inject({
      method: 'PUT',
      url: `/api/database/students/${ids.student}/forms/${pendingForm}/progress`,
      headers: authHeaders(instructorCookie),
      payload: { percent: 65 },
    })
    expect(instructorMarkedProgress.statusCode).toBe(200)
    expect(instructorMarkedProgress.json()).toMatchObject({ studentId: ids.student, formId: pendingForm, percent: 65 })
    // Cada cuenta solo ve su propio avance.
    expect((await app.inject({ url: '/api/me/profile', headers: authHeaders(instructorCookie) })).json().gradeForms
      .every((form: { learning: unknown }) => form.learning === null)).toBe(true)
    const instructorLearningForms = await app.inject({
      url: `/api/database/students/${ids.student}/learning-forms`,
      headers: authHeaders(instructorCookie),
    })
    expect(instructorLearningForms.statusCode).toBe(200)
    expect(instructorLearningForms.json()).toEqual([
      expect.objectContaining({ id_forma: String(pendingForm), porcentaje: 65 }),
    ])

    const stopped = await app.inject({ method: 'DELETE', url: `/api/me/forms/${pendingForm}/progress`, headers: authHeaders(studentCookie) })
    expect(stopped.statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url: `/api/me/forms/${pendingForm}/progress`, headers: authHeaders(studentCookie) })).statusCode).toBe(404)

    // Al registrarse como sabida, el avance desaparece.
    await progress(pendingForm, { percent: 90 })
    await pool.query(`INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE)`, [ids.student, pendingForm])
    expect((await pool.query('SELECT count(*) FROM alumno_forma_progreso WHERE id_alumno = $1', [ids.student])).rows[0].count).toBe('0')
    await pool.query('DELETE FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [ids.student, pendingForm])
    await pool.query('DELETE FROM grado_forma WHERE id_grado = $1 AND id_forma = $2', [ids.grade, pendingForm])
  })

  it('lists students ready for exam (admin, instructors and the student) and lets only the admin register known forms in bulk', async () => {
    const forms = await pool.query<{ id_forma: number }>(`
      INSERT INTO formas (id_estilo, nombre) VALUES ($1, 'Forma de examen'), ($1, 'Forma extra uno'), ($1, 'Forma extra dos')
      RETURNING id_forma
    `, [ids.style])
    const [examForm, extraOne, extraTwo] = forms.rows.map((row) => String(row.id_forma)) as [string, string, string]
    const nextGrade = await pool.query<{ id_grado: number }>(`
      INSERT INTO grados (nombre, orden_grado, color_cinturon, id_estilo) VALUES ('Test siguiente', 102, 'Negro', $1) RETURNING id_grado
    `, [ids.style])
    await pool.query(`INSERT INTO grado_forma (id_grado, id_forma, es_opcional) VALUES ($1, $2, FALSE)`, [ids.grade, examForm])

    const { cookie: adminCookie } = await login('admin@test.invalid')
    const { cookie: instructorCookie } = await login('instructor2@test.invalid')
    const { cookie: studentCookie } = await login('student@test.invalid')
    const ready = (cookie?: string) => app.inject({ url: '/api/database/students/exam-ready', headers: cookie ? authHeaders(cookie) : {} })
    const mine = () => app.inject({ url: '/api/me/exam', headers: authHeaders(studentCookie) })
    const isListed = async (cookie?: string) => (await ready(cookie)).json().some((row: { id_alumno: string }) => row.id_alumno === String(ids.student))
    const register = (cookie: string | undefined, payload: unknown) => app.inject({
      method: 'POST', url: `/api/database/students/${ids.student}/known-forms`, headers: authHeaders(cookie), payload: payload as object,
    })

    expect((await ready()).statusCode).toBe(401)
    expect((await ready(studentCookie)).statusCode).toBe(403)
    // Con la forma obligatoria a medias, todavía no está listo.
    await pool.query(`INSERT INTO alumno_forma_progreso (id_alumno, id_forma, porcentaje) VALUES ($1, $2, 75)`, [ids.student, examForm])
    expect(await isListed(adminCookie)).toBe(false)
    expect((await mine()).json()).toEqual({ nextGrade: null })

    await pool.query(`UPDATE alumno_forma_progreso SET porcentaje = 100 WHERE id_alumno = $1 AND id_forma = $2`, [ids.student, examForm])
    expect(await isListed(instructorCookie)).toBe(true)
    expect((await ready(adminCookie)).json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id_alumno: String(ids.student), grado: 'Test cintura', id_grado_siguiente: String(nextGrade.rows[0]!.id_grado), grado_siguiente: 'Test siguiente' }),
    ]))
    expect((await mine()).json()).toEqual({ nextGrade: 'Test siguiente' })

    expect((await register(instructorCookie, { formIds: [examForm], learnedOn: '2091-05-01' })).statusCode).toBe(403)
    expect((await register(studentCookie, { formIds: [examForm], learnedOn: '2091-05-01' })).statusCode).toBe(403)
    expect((await register(adminCookie, { formIds: [], learnedOn: '2091-05-01' })).statusCode).toBe(400)
    expect((await register(adminCookie, { formIds: [examForm], learnedOn: '2091-02-31' })).statusCode).toBe(400)
    expect((await register(adminCookie, { formIds: ['999999999'], learnedOn: '2091-05-01' })).statusCode).toBe(404)

    // Sabida también cuenta: sigue listo, y su avance desaparece.
    const added = await register(adminCookie, { formIds: [examForm], learnedOn: '2091-05-01' })
    expect(added.json()).toEqual({ added: [examForm], alreadyKnown: [] })
    expect(await isListed(adminCookie)).toBe(true)
    expect((await pool.query('SELECT count(*) FROM alumno_forma_progreso WHERE id_alumno = $1 AND id_forma = $2', [ids.student, examForm])).rows[0].count).toBe('0')

    // Varias de una vez; las que ya sabía no se duplican.
    const bulk = await register(adminCookie, { formIds: [extraOne, extraTwo, examForm], learnedOn: '2091-05-02' })
    expect(bulk.json()).toEqual({ added: expect.arrayContaining([extraOne, extraTwo]), alreadyKnown: [examForm] })

    await pool.query('DELETE FROM alumno_forma WHERE id_alumno = $1 AND id_forma = ANY($2::bigint[])', [ids.student, [examForm, extraOne, extraTwo]])
    await pool.query('DELETE FROM grado_forma WHERE id_grado = $1 AND id_forma = $2', [ids.grade, examForm])
    await pool.query('DELETE FROM grados WHERE id_grado = $1', [nextGrade.rows[0]!.id_grado])
  })

  it('changes only the authenticated account password after checking the current password', async () => {
    const { cookie: studentCookie } = await login('student@test.invalid')
    const { cookie: secondStudentCookie } = await login('student@test.invalid')
    const { cookie: adminCookie } = await login('admin@test.invalid')
    const originalStudentHash = (await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM alumnos WHERE id_alumno = $1', [ids.student],
    )).rows[0]!.password_hash
    const changePassword = (cookie: string | undefined, payload: unknown) => app.inject({
      method: 'PUT',
      url: '/api/me/password',
      headers: authHeaders(cookie),
      payload: payload as object,
    })

    try {
      expect((await changePassword(undefined, { currentPassword: 'test-password-123', newPassword: 'new-test-password' })).statusCode).toBe(401)
      expect((await changePassword(studentCookie, { currentPassword: 'incorrect-password', newPassword: 'new-test-password' })).statusCode).toBe(403)
      expect((await changePassword(studentCookie, { currentPassword: 'test-password-123', newPassword: 'short' })).statusCode).toBe(400)

      const studentChange = await changePassword(studentCookie, {
        currentPassword: 'test-password-123', newPassword: 'new-test-password-123',
      })
      expect(studentChange.statusCode).toBe(200)
      expect(studentChange.json()).toEqual({ updated: true })
      const studentHash = (await pool.query<{ password_hash: string }>(
        'SELECT password_hash FROM alumnos WHERE id_alumno = $1', [ids.student],
      )).rows[0]!.password_hash
      expect(await bcrypt.compare('new-test-password-123', studentHash)).toBe(true)
      expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(studentCookie) })).statusCode).toBe(401)
      expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(secondStudentCookie) })).statusCode).toBe(401)
      expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    } finally {
      await pool.query('UPDATE alumnos SET password_hash = $1 WHERE id_alumno = $2', [originalStudentHash, ids.student])
    }
  })

  it('restricts self-service attendance rows to the authenticated student', async () => {
    const { cookie: adminCookie } = await login('admin@test.invalid')
    const event = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.habitualCourse,
        instructorId: ids.instructor,
        roomId: ids.primaryRoom,
        startAt: '2092-11-01T10:00',
        endAt: '2092-11-01T11:30',
      },
    })
    const { cookie } = await login('student@test.invalid')
    const attendance = await app.inject({
      method: 'POST',
      url: '/api/database/tables/asistencias_curso/rows',
      headers: authHeaders(cookie),
      payload: { id_curso_agendado: event.json().id_curso_agendado, id_alumno: ids.student },
    })
    expect(attendance.statusCode).toBe(200)

    const impersonation = await app.inject({
      method: 'POST',
      url: '/api/database/tables/asistencias_curso/rows',
      headers: authHeaders(cookie),
      payload: { id_curso_agendado: event.json().id_curso_agendado, id_alumno: ids.student + 1 },
    })
    expect(impersonation.statusCode).toBe(403)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/database/tables/asistencias_curso/rows/${attendance.json().id_asistencia}`,
      headers: authHeaders(cookie),
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ deleted: true })

    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const asStudent = await app.inject({
      method: 'POST',
      url: '/api/database/tables/asistencias_curso/rows',
      headers: authHeaders(instructorCookie),
      payload: { id_curso_agendado: event.json().id_curso_agendado, id_alumno: ids.instructorStudent },
    })
    expect(asStudent.statusCode).toBe(200)
    const asOtherInstructor = await app.inject({
      method: 'POST',
      url: '/api/database/tables/asistencias_curso/rows',
      headers: authHeaders(instructorCookie),
      payload: { id_curso_agendado: event.json().id_curso_agendado, id_instructor: ids.secondInstructor },
    })
    expect(asOtherInstructor.statusCode).toBe(403)
  })
})

describe('daily performance API', () => {
  beforeAll(() => { testSchoolToday = '2001-02-28' })
  afterAll(() => { testSchoolToday = undefined })

  it('creates a daily record, requires the selected witnesses, and enforces private history', async () => {
    const form = await pool.query<{ id_forma: number }>(`
      INSERT INTO formas (id_estilo, nombre) VALUES ($1, 'Forma desempeño test') RETURNING id_forma
    `, [ids.style])
    const formId = Number(form.rows[0]!.id_forma)
    const gradeForm = Number((await pool.query<{ id_forma: number }>(`
      INSERT INTO formas (id_estilo, nombre) VALUES ($1, 'Forma grado desempeño test') RETURNING id_forma
    `, [ids.style])).rows[0]!.id_forma)
    const knownForm = Number((await pool.query<{ id_forma: number }>(`
      INSERT INTO formas (id_estilo, nombre) VALUES ($1, 'Forma sabida desempeño test') RETURNING id_forma
    `, [ids.style])).rows[0]!.id_forma)
    await pool.query('INSERT INTO grado_forma (id_grado, id_forma) VALUES ($1, $2)', [ids.grade, gradeForm])
    await pool.query('INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE)', [ids.student, knownForm])
    const extraWitness = await pool.query<{ id_alumno: number }>(`
      INSERT INTO alumnos (fecha_ingreso, activo, fecha_nacimiento, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
      VALUES (CURRENT_DATE, TRUE, DATE '2000-01-03', $1, $3, 'witness3@test.invalid', $2, 'Testigo extra')
      RETURNING id_alumno
    `, [ids.grade, await bcrypt.hash('test-password-123', 4), ids.style])
    const extraWitnessId = Number(extraWitness.rows[0]!.id_alumno)
    const { cookie: studentCookie } = await login('student@test.invalid')
    const suggestedForms = await app.inject({ url: '/api/performance/forms', headers: authHeaders(studentCookie) })
    expect(suggestedForms.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: gradeForm, inCurrentGrade: true, known: false }),
      expect.objectContaining({ id: knownForm, inCurrentGrade: false, known: true }),
      expect.objectContaining({ id: formId, inCurrentGrade: false, known: false }),
    ]))
    expect((await app.inject({ url: '/api/performance/confirmers', headers: authHeaders(studentCookie) })).json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ids.instructorStudent, name: 'Instructor test' }),
      expect.objectContaining({ id: ids.secondInstructorStudent, name: 'Instructor dos' }),
    ]))

    const payload = {
      date: '2001-02-14',
      physicalWork: true,
      cardioWork: true,
      stretching: true,
      attendedClass: true,
      formIds: [formId],
      confirmerIds: [ids.instructorStudent, ids.secondInstructorStudent, extraWitnessId],
    }

    expect((await app.inject({ method: 'POST', url: '/api/performance/records', payload })).statusCode).toBe(401)
    expect((await app.inject({
      method: 'POST', url: '/api/performance/records', headers: authHeaders(studentCookie), payload: { ...payload, date: '2999-01-01' },
    })).statusCode).toBe(400)
    const created = await app.inject({
      method: 'POST', url: '/api/performance/records', headers: authHeaders(studentCookie), payload,
    })
    expect(created.statusCode).toBe(201)
    const recordId = created.json().id

    const replacement = await app.inject({
      method: 'POST',
      url: '/api/performance/records',
      headers: authHeaders(studentCookie),
      payload: {
        ...payload,
        physicalWork: false,
        cardioWork: false,
        stretching: false,
        attendedClass: false,
        formIds: [gradeForm],
      },
    })
    expect(replacement.statusCode).toBe(201)
    expect(replacement.json()).toEqual({ id: recordId })

    const studentRecords = await app.inject({ url: '/api/performance/records?studentId=999999', headers: authHeaders(studentCookie) })
    expect(studentRecords.statusCode).toBe(200)
    expect(studentRecords.json()).toEqual([
      expect.objectContaining({
        id: recordId,
        studentName: 'Alumno test',
        date: payload.date,
        physicalWork: false,
        cardioWork: false,
        stretching: false,
        attendedClass: false,
        forms: [expect.objectContaining({ id: gradeForm, name: 'Forma grado desempeño test' })],
        confirmations: expect.arrayContaining([
          expect.objectContaining({ studentId: ids.instructorStudent, status: 'PENDING' }),
          expect.objectContaining({ studentId: ids.secondInstructorStudent, status: 'PENDING' }),
        ]),
      }),
    ])

    const forbiddenResponse = await app.inject({
      method: 'POST',
      url: `/api/performance/confirmations/${recordId}/respond`,
      headers: authHeaders(studentCookie),
      payload: { decision: 'CONFIRMED' },
    })
    expect(forbiddenResponse.statusCode).toBe(404)

    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const inbox = await app.inject({ url: '/api/performance/confirmations/pending', headers: authHeaders(instructorCookie) })
    expect(inbox.json()).toEqual([expect.objectContaining({ id: recordId, studentName: 'Alumno test', forms: ['Forma grado desempeño test'] })])
    const instructorRecords = await app.inject({ url: '/api/performance/records', headers: authHeaders(instructorCookie) })
    expect(instructorRecords.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: recordId, studentName: 'Alumno test' })]))
    const confirmed = await app.inject({
      method: 'POST',
      url: `/api/performance/confirmations/${recordId}/respond`,
      headers: authHeaders(instructorCookie),
      payload: { decision: 'CONFIRMED' },
    })
    expect(confirmed.statusCode).toBe(200)
    expect(confirmed.json()).toMatchObject({ approved: false, confirmedCount: 1 })
    const { cookie: extraWitnessCookie } = await login('witness3@test.invalid')
    const extraInboxBeforeApproval = await app.inject({ url: '/api/performance/confirmations/pending', headers: authHeaders(extraWitnessCookie) })
    expect(extraInboxBeforeApproval.json()).toHaveLength(1)

    const { cookie: secondInstructorCookie } = await login('instructor2@test.invalid')
    const secondConfirmed = await app.inject({
      method: 'POST',
      url: `/api/performance/confirmations/${recordId}/respond`,
      headers: authHeaders(secondInstructorCookie),
      payload: { decision: 'CONFIRMED' },
    })
    expect(secondConfirmed.statusCode).toBe(200)
    expect(secondConfirmed.json()).toMatchObject({ approved: true, confirmedCount: 2 })
    expect((await app.inject({ url: '/api/performance/confirmations/pending', headers: authHeaders(extraWitnessCookie) })).json()).toEqual([])
    const noLongerRequired = await app.inject({
      method: 'POST',
      url: `/api/performance/confirmations/${recordId}/respond`,
      headers: authHeaders(extraWitnessCookie),
      payload: { decision: 'CONFIRMED' },
    })
    expect(noLongerRequired.statusCode).toBe(404)

    const { cookie: adminCookie } = await login('admin@test.invalid')
    const adminRecords = await app.inject({ url: '/api/performance/records', headers: authHeaders(adminCookie) })
    expect(adminRecords.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: recordId, approvedAt: expect.any(String), confirmations: expect.arrayContaining([
        expect.objectContaining({ status: 'CONFIRMED' }),
        expect.objectContaining({ studentId: extraWitnessId, status: 'NOT_REQUIRED' }),
      ]) }),
    ]))
    expect((await app.inject({
      method: 'POST', url: '/api/performance/records', headers: authHeaders(adminCookie), payload,
    })).statusCode).toBe(403)
  })

  it('requires at least two distinct active confirmers', async () => {
    const { cookie } = await login('student@test.invalid')
    const onlyOne = await app.inject({
      method: 'POST',
      url: '/api/performance/records',
      headers: authHeaders(cookie),
      payload: {
        date: '2001-02-16',
        physicalWork: true,
        cardioWork: false,
        stretching: false,
        attendedClass: false,
        formIds: [],
        confirmerIds: [ids.instructorStudent],
      },
    })
    expect(onlyOne.statusCode).toBe(400)
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/performance/records',
      headers: authHeaders(cookie),
      payload: {
        date: '2001-02-15',
        physicalWork: true,
        cardioWork: false,
        stretching: false,
        attendedClass: false,
        formIds: [],
        confirmerIds: [ids.student, ids.student],
      },
    })
    expect(invalid.statusCode).toBe(400)
  })

  it('ranks approved activity by category and appends the current student after third place', async () => {
    const rankingMembers: number[] = []
    const passwordHash = await bcrypt.hash('test-password-123', 4)
    for (const rankNumber of [1, 2, 3]) {
      const student = await pool.query<{ id_alumno: number }>(`
        INSERT INTO alumnos (fecha_ingreso, activo, fecha_nacimiento, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
        VALUES (CURRENT_DATE, TRUE, DATE '2000-02-01', $1, $5, $2, $3, $4)
        RETURNING id_alumno
      `, [
        ids.grade,
        `rank${rankNumber}@test.invalid`,
        passwordHash,
        `Ranking miembro ${rankNumber}`,
        ids.style,
      ])
      const studentId = Number(student.rows[0]!.id_alumno)
      rankingMembers.push(studentId)
      const record = await pool.query<{ id_desempeno: number }>(`
        INSERT INTO desempenos_diarios (
          id_alumno, fecha, trabajo_fisico, trabajo_cardiovascular, estiramiento, asistio_clase, aprobado_en
        )
        VALUES ($1, date_trunc('month', CURRENT_DATE)::date + ($2::int - 1), TRUE, TRUE, TRUE, TRUE, CURRENT_TIMESTAMP)
        RETURNING id_desempeno
      `, [studentId, rankNumber])
      if (rankNumber === 1) {
        const previousMonthRecord = await pool.query<{ id_desempeno: number }>(`
          INSERT INTO desempenos_diarios (
            id_alumno, fecha, trabajo_fisico, trabajo_cardiovascular, estiramiento, asistio_clase, aprobado_en
          )
          VALUES ($1, date_trunc('month', CURRENT_DATE)::date - 1, TRUE, TRUE, TRUE, TRUE, CURRENT_TIMESTAMP)
          RETURNING id_desempeno
        `, [studentId])
        const forms = await pool.query<{ id_forma: number }>(`
          INSERT INTO formas (id_estilo, nombre)
          VALUES ($1, 'Ranking forma uno'), ($1, 'Ranking forma dos')
          RETURNING id_forma
        `, [ids.style])
        await pool.query(`
          INSERT INTO desempeno_formas (id_desempeno, id_forma)
          SELECT record_ids.id_desempeno, form_ids.id_forma
          FROM unnest($1::bigint[]) AS record_ids(id_desempeno)
          CROSS JOIN unnest($2::bigint[]) AS form_ids(id_forma)
        `, [
          [record.rows[0]!.id_desempeno, previousMonthRecord.rows[0]!.id_desempeno],
          forms.rows.map(({ id_forma }) => id_forma),
        ])
      }
    }

    expect((await app.inject({ url: '/api/performance/rankings' })).statusCode).toBe(401)
    const { cookie } = await login('student@test.invalid')
    const response = await app.inject({ url: '/api/performance/rankings', headers: authHeaders(cookie) })
    expect(response.statusCode).toBe(200)
    const currentScore = await pool.query<{ points: number }>(`
      SELECT (
          (SELECT COUNT(*) FROM desempenos_diarios d WHERE d.id_alumno = $1 AND d.aprobado_en IS NOT NULL AND d.rechazado_en IS NULL AND d.fecha >= date_trunc('month', CURRENT_DATE)::date AND d.fecha < (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date AND d.asistio_clase)
          + (SELECT COUNT(*) FROM desempenos_diarios d WHERE d.id_alumno = $1 AND d.aprobado_en IS NOT NULL AND d.rechazado_en IS NULL AND d.fecha >= date_trunc('month', CURRENT_DATE)::date AND d.fecha < (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date AND d.estiramiento)
          + (SELECT COUNT(*) FROM desempenos_diarios d WHERE d.id_alumno = $1 AND d.aprobado_en IS NOT NULL AND d.rechazado_en IS NULL AND d.fecha >= date_trunc('month', CURRENT_DATE)::date AND d.fecha < (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date AND d.trabajo_fisico)
          + (SELECT COUNT(*) FROM desempenos_diarios d WHERE d.id_alumno = $1 AND d.aprobado_en IS NOT NULL AND d.rechazado_en IS NULL AND d.fecha >= date_trunc('month', CURRENT_DATE)::date AND d.fecha < (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date AND d.trabajo_cardiovascular)
        + (SELECT COUNT(*) FROM desempeno_formas df JOIN desempenos_diarios d USING (id_desempeno)
            WHERE d.id_alumno = $1 AND d.aprobado_en IS NOT NULL AND d.rechazado_en IS NULL AND d.fecha >= date_trunc('month', CURRENT_DATE)::date AND d.fecha < (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date)
      )::int AS points
    `, [ids.student])
    const rankings = response.json()
    expect(Object.keys(rankings)).toEqual(expect.arrayContaining([
      'attendance', 'stretching', 'strength', 'cardio', 'forms', 'overall',
    ]))
    expect(rankings.attendance.slice(0, 3).map((entry: { studentId: number; points: number }) => entry.studentId))
      .toEqual(expect.arrayContaining(rankingMembers))
    expect(rankings.attendance).toHaveLength(4)
    expect(rankings.attendance[3]).toMatchObject({ studentId: ids.student, points: 0 })
    expect(rankings.strength[0]).toMatchObject({ studentId: rankingMembers[0], points: 1 })
    expect(rankings.cardio[0]).toMatchObject({ studentId: rankingMembers[0], points: 1 })
    expect(rankings.stretching[0]).toMatchObject({ studentId: rankingMembers[0], points: 1 })
    expect(rankings.forms[0]).toMatchObject({ studentId: rankingMembers[0], points: 2 })
    expect(rankings.overall[0]).toMatchObject({ studentId: rankingMembers[0], points: 6 })
    expect(rankings.overall[3]).toMatchObject({ studentId: ids.student, points: currentScore.rows[0]!.points })
    const adminRankings = await app.inject({ url: '/api/performance/rankings', headers: authHeaders(latestAdminCookie) })
    expect(adminRankings.statusCode).toBe(200)
    const activeStudents = await pool.query<{ id_alumno: number }>('SELECT id_alumno FROM alumnos WHERE activo = TRUE')
    for (const category of ['attendance', 'stretching', 'strength', 'cardio', 'forms', 'overall']) {
      const entries = adminRankings.json()[category] as { rank: number; studentId: number }[]
      expect(entries).toHaveLength(activeStudents.rowCount!)
      expect(entries.map(({ studentId }) => studentId).sort((left, right) => left - right))
        .toEqual(activeStudents.rows.map(({ id_alumno }) => Number(id_alumno)).sort((left, right) => left - right))
      expect(entries.map(({ rank }) => rank)).toEqual(entries.map((_, index) => index + 1))
    }

    expect((await app.inject({ url: '/api/me/achievements' })).statusCode).toBe(401)
    const { cookie: winnerCookie } = await login('rank1@test.invalid')
    const achievements = await app.inject({ url: '/api/me/achievements', headers: authHeaders(winnerCookie) })
    expect(achievements.statusCode).toBe(200)
    const previousMonth = await pool.query<{ month: string }>(`SELECT to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '1 month', 'YYYY-MM') AS month`)
    expect(achievements.json()).toEqual(expect.arrayContaining([
      { month: previousMonth.rows[0]!.month, category: 'overall', medal: 'GOLD', points: 6 },
      { month: previousMonth.rows[0]!.month, category: 'forms', medal: 'GOLD', points: 2 },
    ]))
    const { cookie: secondCookie } = await login('rank2@test.invalid')
    expect((await app.inject({ url: '/api/me/achievements', headers: authHeaders(secondCookie) })).json()).toEqual([])
  })

  it('rejects the record when two confirmations can no longer be reached', async () => {
    const extraWitness = await pool.query<{ id_alumno: number }>(`
      INSERT INTO alumnos (fecha_ingreso, activo, fecha_nacimiento, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
      VALUES (CURRENT_DATE, TRUE, DATE '2000-01-04', $1, $3, 'witness4@test.invalid', $2, 'Otro testigo')
      RETURNING id_alumno
    `, [ids.grade, await bcrypt.hash('test-password-123', 4), ids.style])
    const extraWitnessId = Number(extraWitness.rows[0]!.id_alumno)
    const { cookie: studentCookie } = await login('student@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/performance/records',
      headers: authHeaders(studentCookie),
      payload: {
        date: '2001-02-17',
        physicalWork: true,
        cardioWork: false,
        stretching: false,
        attendedClass: false,
        formIds: [],
        confirmerIds: [ids.instructorStudent, ids.secondInstructorStudent, extraWitnessId],
      },
    })
    expect(created.statusCode).toBe(201)
    const recordId = created.json().id
    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const firstReject = await app.inject({
      method: 'POST',
      url: `/api/performance/confirmations/${recordId}/respond`,
      headers: authHeaders(instructorCookie),
      payload: { decision: 'REJECTED' },
    })
    expect(firstReject.json()).toMatchObject({ approved: false, rejected: false })

    const { cookie: secondInstructorCookie } = await login('instructor2@test.invalid')
    const quorumLost = await app.inject({
      method: 'POST',
      url: `/api/performance/confirmations/${recordId}/respond`,
      headers: authHeaders(secondInstructorCookie),
      payload: { decision: 'REJECTED' },
    })
    expect(quorumLost.json()).toMatchObject({ approved: false, rejected: true, confirmedCount: 0 })

    const { cookie: extraWitnessCookie } = await login('witness4@test.invalid')
    expect((await app.inject({ url: '/api/performance/confirmations/pending', headers: authHeaders(extraWitnessCookie) })).json()).toEqual([])
    const records = await app.inject({ url: '/api/performance/records', headers: authHeaders(studentCookie) })
    expect(records.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: recordId, approvedAt: null, rejectedAt: expect.any(String) }),
    ]))
  })
})

describe('administrative performance resolution', () => {
  let studentCookie: string | undefined
  let instructorCookie: string | undefined
  let secondInstructorCookie: string | undefined
  afterAll(() => { testSchoolToday = undefined })
  beforeAll(async () => {
    testSchoolToday = '2001-03-20'
    studentCookie = (await login('student@test.invalid')).cookie
    instructorCookie = (await login('instructor@test.invalid')).cookie
    secondInstructorCookie = (await login('instructor2@test.invalid')).cookie
  })

  it.each(['CONFIRMED', 'REJECTED'] as const)('resolves an open request as %s without waiting for witnesses', async (decision) => {
    const adminCookie = latestAdminCookie ?? (await login('admin@test.invalid')).cookie
    const payload = {
      date: decision === 'CONFIRMED' ? '2001-03-01' : '2001-03-02',
      physicalWork: true, cardioWork: false, stretching: false, attendedClass: false,
      formIds: [], confirmerIds: [ids.instructorStudent, ids.secondInstructorStudent],
    }
    const created = await app.inject({ method: 'POST', url: '/api/performance/records', headers: authHeaders(studentCookie), payload })
    expect(created.statusCode).toBe(201)
    const recordId = created.json().id
    const url = `/api/performance/confirmations/${recordId}/respond`
    expect((await app.inject({ method: 'POST', url, payload: { decision } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url, headers: authHeaders(studentCookie), payload: { decision } })).statusCode).toBe(404)
    const pending = await app.inject({ url: '/api/performance/confirmations/pending', headers: authHeaders(adminCookie) })
    expect(pending.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: recordId })]))
    if (decision === 'REJECTED') {
      const witness = await app.inject({ method: 'POST', url, headers: authHeaders(instructorCookie), payload: { decision: 'CONFIRMED' } })
      expect(witness.json()).toMatchObject({ approved: false, confirmedCount: 1 })
    }
    const resolved = await app.inject({ method: 'POST', url, headers: authHeaders(adminCookie), payload: { decision } })
    expect(resolved.statusCode).toBe(200)
    expect(resolved.json()).toMatchObject({ approved: decision === 'CONFIRMED', rejected: decision === 'REJECTED', resolvedByAdmin: true })
    for (const cookie of [studentCookie, instructorCookie, adminCookie]) {
      const records = await app.inject({ url: '/api/performance/records', headers: authHeaders(cookie) })
      expect(records.json()).toEqual(expect.arrayContaining([expect.objectContaining({
        id: recordId, resolvedByAdmin: true,
        approvedAt: decision === 'CONFIRMED' ? expect.any(String) : null,
        rejectedAt: decision === 'REJECTED' ? expect.any(String) : null,
      })]))
    }
    for (const cookie of [adminCookie, instructorCookie, secondInstructorCookie]) {
      const inbox = await app.inject({ url: '/api/performance/confirmations/pending', headers: authHeaders(cookie) })
      expect(inbox.json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: recordId })]))
      expect((await app.inject({ method: 'POST', url, headers: authHeaders(cookie), payload: { decision: 'CONFIRMED' } })).statusCode).toBe(404)
    }
    // Un registro resuelto no se puede reescribir enviando otro para el mismo día.
    const replacement = await app.inject({ method: 'POST', url: '/api/performance/records', headers: authHeaders(studentCookie), payload })
    expect(replacement.statusCode).toBe(409)
    const keptRecords = await app.inject({ url: '/api/performance/records', headers: authHeaders(studentCookie) })
    expect(keptRecords.json()).toEqual(expect.arrayContaining([expect.objectContaining({
      id: recordId, resolvedByAdmin: true,
      approvedAt: decision === 'CONFIRMED' ? expect.any(String) : null,
      rejectedAt: decision === 'REJECTED' ? expect.any(String) : null,
    })]))
  })

  it('only accepts days of the current month', async () => {
    const payload = {
      date: '2001-02-28',
      physicalWork: true, cardioWork: false, stretching: false, attendedClass: false,
      formIds: [], confirmerIds: [ids.instructorStudent, ids.secondInstructorStudent],
    }
    const lastMonth = await app.inject({ method: 'POST', url: '/api/performance/records', headers: authHeaders(studentCookie), payload })
    expect(lastMonth.statusCode).toBe(400)
    expect(lastMonth.json().message ?? lastMonth.body).toContain('mes en curso')
    const firstOfMonth = await app.inject({
      method: 'POST', url: '/api/performance/records', headers: authHeaders(studentCookie), payload: { ...payload, date: '2001-03-03' },
    })
    expect(firstOfMonth.statusCode).toBe(201)
  })
})

describe('agenda API', () => {
  it('lets the teaching team manage rooms used by the calendar', async () => {
    expect((await app.inject({ url: '/api/calendar/rooms' })).statusCode).toBe(401)

    const { cookie: adminCookie } = await login('admin@test.invalid')
    const rooms = await app.inject({ url: '/api/calendar/rooms', headers: authHeaders(adminCookie) })
    expect(rooms.statusCode).toBe(200)
    expect(rooms.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id_sala: String(ids.primaryRoom), nombre: 'Sala Principal', activo: true }),
      expect.objectContaining({ id_sala: String(ids.secondRoom), nombre: 'Sala Tatami', activo: true }),
    ]))

    const created = await app.inject({
      method: 'POST',
      url: '/api/calendar/rooms',
      headers: authHeaders(adminCookie),
      payload: { nombre: 'Sala Auxiliar' },
    })
    expect(created.statusCode).toBe(201)
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/calendar/rooms',
      headers: authHeaders(adminCookie),
      payload: { nombre: ' sala auxiliar ' },
    })
    expect(duplicate.statusCode).toBe(409)

    const scheduled = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.instructor,
        roomId: created.json().id_sala,
        startAt: '2092-05-01T10:00',
        endAt: '2092-05-01T11:00',
      },
    })
    expect(scheduled.statusCode).toBe(201)

    const inUse = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/rooms/${created.json().id_sala}`,
      headers: authHeaders(adminCookie),
      payload: { activo: false },
    })
    expect(inUse.statusCode).toBe(409)

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/calendar/events/${scheduled.json().id_curso_agendado}/cancel`,
      headers: authHeaders(adminCookie),
    })
    expect(cancelled.statusCode).toBe(200)

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/rooms/${created.json().id_sala}`,
      headers: authHeaders(adminCookie),
      payload: { activo: false },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({ activo: false })

    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const instructorRoom = await app.inject({
      method: 'POST',
      url: '/api/calendar/rooms',
      headers: authHeaders(instructorCookie),
      payload: { nombre: 'Sala del instructor' },
    })
    expect(instructorRoom.statusCode).toBe(403)
    const renamedByInstructor = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/rooms/${created.json().id_sala}`,
      headers: authHeaders(instructorCookie),
      payload: { nombre: 'Sala compartida' },
    })
    expect(renamedByInstructor.statusCode).toBe(403)
  })

  it('keeps course definitions admin-only', async () => {
    const { cookie } = await login('admin@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/calendar/courses',
      headers: authHeaders(cookie),
      payload: { nombre: 'Seminario especial', tema: 'Especialización', descripcion: 'Finde de prueba', tipo_curso: 'CURSO_ESPECIAL' },
    })
    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject({ tipo_curso: 'CURSO_ESPECIAL', nombre: 'Seminario especial' })

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/courses/${created.json().id_curso}`,
      headers: authHeaders(cookie),
      payload: { nombre: 'Seminario especial actualizado' },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().nombre).toBe('Seminario especial actualizado')

    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const byInstructor = await app.inject({
      method: 'POST',
      url: '/api/calendar/courses',
      headers: authHeaders(instructorCookie),
      payload: { nombre: 'Curso del instructor', tema: 'X', tipo_curso: 'HABITUAL' },
    })
    expect(byInstructor.statusCode).toBe(403)
    const editedByInstructor = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/courses/${created.json().id_curso}`,
      headers: authHeaders(instructorCookie),
      payload: { nombre: 'Cambio no permitido' },
    })
    expect(editedByInstructor.statusCode).toBe(403)

    const { cookie: studentCookie } = await login('student@test.invalid')
    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/calendar/courses',
      headers: authHeaders(studentCookie),
      payload: { nombre: 'No autorizado', tema: 'Especial', tipo_curso: 'CURSO_ESPECIAL' },
    })
    expect(forbidden.statusCode).toBe(403)
  })

  it('creates a multi-day special course with start and end instants', async () => {
    const { cookie } = await login('admin@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.instructor,
        roomId: ids.primaryRoom,
        startAt: '2092-06-14T10:00',
        endAt: '2092-06-15T17:00',
        description: 'Sesión de prueba en dos jornadas.',
      },
    })
    expect(created.statusCode).toBe(201)

    const list = await app.inject({
      url: '/api/calendar/events?from=2092-06-14T00:00&to=2092-06-16T00:00',
      headers: authHeaders(cookie),
    })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id_curso_agendado: created.json().id_curso_agendado,
        id_sala: String(ids.primaryRoom),
        sala_nombre: 'Sala Principal',
        tipo_curso: 'CURSO_ESPECIAL',
        fecha_hora: '2092-06-14T10:00:00',
        fecha_hora_fin: '2092-06-15T17:00:00',
        descripcion: 'Sesión de prueba en dos jornadas.',
        activo: true,
      }),
    ]))

    const eventId = created.json().id_curso_agendado
    const updateDescription = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/events/${eventId}`,
      headers: authHeaders(cookie),
      payload: { description: 'Sesión de repaso.' },
    })
    expect(updateDescription.statusCode).toBe(200)
    const updatedList = await app.inject({
      url: '/api/calendar/events?from=2092-06-14T00:00&to=2092-06-16T00:00',
      headers: authHeaders(cookie),
    })
    expect(updatedList.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id_curso_agendado: eventId, descripcion: 'Sesión de repaso.' }),
    ]))

    const clearDescription = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/events/${eventId}`,
      headers: authHeaders(cookie),
      payload: { description: null },
    })
    expect(clearDescription.statusCode).toBe(200)
    const clearedList = await app.inject({
      url: '/api/calendar/events?from=2092-06-14T00:00&to=2092-06-16T00:00',
      headers: authHeaders(cookie),
    })
    expect(clearedList.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id_curso_agendado: eventId, descripcion: null }),
    ]))
  })

  it('asks the assigned instructor to accept an event and tells the creator the answer', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const titularCookie = await sessionCookie('instructor@test.invalid')
    const otherInstructorCookie = await sessionCookie('instructor2@test.invalid')
    const studentCookie = await sessionCookie('student@test.invalid')
    const day = '2097-03-01'
    const create = (cookie: string, instructorId: number, from: string, to: string) => app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: { courseId: ids.specialCourse, instructorId, roomId: ids.primaryRoom, startAt: `${day}T${from}`, endAt: `${day}T${to}` },
    })
    const list = async (cookie: string) => (await app.inject({
      url: `/api/calendar/events?from=${day}T00:00&to=2097-03-02T00:00`,
      headers: authHeaders(cookie),
    })).json() as Array<{ id_curso_agendado: string; estado_instructor: string; puede_modificar: boolean }>
    const notices = async (cookie: string) => (await app.inject({
      url: '/api/calendar/event-notifications',
      headers: authHeaders(cookie),
    })).json() as { requests: Array<{ id_curso_agendado: string }>; responses: Array<{ id_aviso: string; decision: string; curso_nombre: string }> }
    const respond = (cookie: string, eventId: number, decision: string) => app.inject({
      method: 'POST',
      url: `/api/calendar/event-requests/${eventId}/respond`,
      headers: authHeaders(cookie),
      payload: { decision },
    })
    const has = (events: Array<{ id_curso_agendado: string }>, eventId: number) => events.some((event) => Number(event.id_curso_agendado) === eventId)

    const created = await create(adminCookie, ids.instructor, '10:00', '11:00')
    expect(created.statusCode).toBe(201)
    const eventId = Number(created.json().id_curso_agendado)

    // Pendiente: solo lo ven el administrador creador y el instructor asignado.
    expect(has(await list(studentCookie), eventId)).toBe(false)
    expect(has(await list(otherInstructorCookie), eventId)).toBe(false)
    expect(has(await list(titularCookie), eventId)).toBe(true)
    expect((await list(adminCookie)).find((event) => Number(event.id_curso_agendado) === eventId))
      .toMatchObject({ estado_instructor: 'PENDIENTE', puede_modificar: true })
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/events/${eventId}/participation`, headers: authHeaders(studentCookie), payload: {},
    })).statusCode).toBe(404)
    expect(has((await notices(titularCookie)).requests, eventId)).toBe(true)
    expect(has((await notices(otherInstructorCookie)).requests, eventId)).toBe(false)
    expect((await respond(otherInstructorCookie, eventId, 'ACEPTADO')).statusCode).toBe(404)
    expect((await respond(studentCookie, eventId, 'ACEPTADO')).statusCode).toBe(403)

    expect((await respond(titularCookie, eventId, 'ACEPTADO')).statusCode).toBe(200)
    expect(has((await notices(titularCookie)).requests, eventId)).toBe(false)
    expect((await list(studentCookie)).find((event) => Number(event.id_curso_agendado) === eventId))
      .toMatchObject({ estado_instructor: 'ACEPTADO', puede_modificar: false })
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/events/${eventId}/participation`, headers: authHeaders(studentCookie), payload: {},
    })).statusCode).toBe(200)

    // El organizador recibe un aviso con la respuesta hasta que lo confirma.
    const accepted = (await notices(adminCookie)).responses.filter((notice) => notice.decision === 'ACEPTADO')
    expect(accepted).toEqual([expect.objectContaining({ curso_nombre: 'Curso especial test' })])
    expect((await notices(titularCookie)).responses).toEqual([])
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/event-notifications/${accepted[0]!.id_aviso}/acknowledge`, headers: authHeaders(titularCookie),
    })).statusCode).toBe(404)
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/event-notifications/${accepted[0]!.id_aviso}/acknowledge`, headers: authHeaders(adminCookie),
    })).statusCode).toBe(200)
    expect((await notices(adminCookie)).responses).toEqual([])

    // Solo el administrador y el creador modifican el evento.
    const edit = (cookie: string) => app.inject({
      method: 'PATCH', url: `/api/calendar/events/${eventId}`, headers: authHeaders(cookie), payload: { description: 'Cambio' },
    })
    expect((await edit(titularCookie)).statusCode).toBe(403)
    expect((await edit(otherInstructorCookie)).statusCode).toBe(403)
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/events/${eventId}/cancel`, headers: authHeaders(titularCookie),
    })).statusCode).toBe(403)
    expect((await edit(adminCookie)).statusCode).toBe(200)
    // Con alumnos apuntados no se puede cambiar de instructor: la nueva solicitud ocultaría la actividad.
    expect((await app.inject({
      method: 'PATCH', url: `/api/calendar/events/${eventId}`, headers: authHeaders(adminCookie), payload: { instructorId: ids.secondInstructor },
    })).statusCode).toBe(409)

    // Rechazo: el creador (un instructor) recibe el aviso y el evento desaparece.
    const rejectedEvent = await create(otherInstructorCookie, ids.instructor, '12:00', '13:00')
    expect(rejectedEvent.statusCode).toBe(201)
    const rejectedId = Number(rejectedEvent.json().id_curso_agendado)
    expect(has(await list(otherInstructorCookie), rejectedId)).toBe(true)
    expect((await respond(titularCookie, rejectedId, 'RECHAZADO')).statusCode).toBe(200)
    expect((await pool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [rejectedId])).rows).toHaveLength(0)
    expect(has(await list(otherInstructorCookie), rejectedId)).toBe(false)
    const creatorNotices = (await notices(otherInstructorCookie)).responses
    expect(creatorNotices).toEqual([expect.objectContaining({ decision: 'RECHAZADO', curso_nombre: 'Curso especial test' })])
    expect((await notices(adminCookie)).responses).toEqual([])
    expect((await respond(titularCookie, rejectedId, 'ACEPTADO')).statusCode).toBe(404)
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/event-notifications/${creatorNotices[0]!.id_aviso}/acknowledge`, headers: authHeaders(otherInstructorCookie),
    })).statusCode).toBe(200)

    // Un instructor que se asigna a sí mismo no necesita confirmar.
    const selfAssigned = await create(titularCookie, ids.instructor, '14:00', '15:00')
    expect(selfAssigned.statusCode).toBe(201)
    expect((await list(studentCookie)).find((event) => Number(event.id_curso_agendado) === Number(selfAssigned.json().id_curso_agendado)))
      .toMatchObject({ estado_instructor: 'ACEPTADO', puede_modificar: false })
    expect(has((await notices(titularCookie)).requests, Number(selfAssigned.json().id_curso_agendado))).toBe(false)

    // Cambiar el instructor de una actividad sin alumnos abre una solicitud nueva.
    const pending = await create(adminCookie, ids.instructor, '16:00', '17:00')
    const pendingId = Number(pending.json().id_curso_agendado)
    expect((await app.inject({
      method: 'PATCH', url: `/api/calendar/events/${pendingId}`, headers: authHeaders(adminCookie), payload: { instructorId: ids.secondInstructor },
    })).statusCode).toBe(200)
    expect(has((await notices(otherInstructorCookie)).requests, pendingId)).toBe(true)
    expect(has((await notices(titularCookie)).requests, pendingId)).toBe(false)

    // Los horarios habituales siguen la misma regla de creador.
    const rule = await app.inject({
      method: 'POST', url: '/api/calendar/recurring-rules', headers: authHeaders(titularCookie),
      payload: {
        courseId: ids.habitualCourse, instructorId: ids.instructor, roomId: ids.secondRoom,
        weekdays: [2], startTime: '08:00', endTime: '09:00', startsOn: '2097-05-01', endsOn: '2097-05-31',
      },
    })
    expect(rule.statusCode).toBe(201)
    const ruleId = Number(rule.json().rules[0].id_horario_recurrente)
    expect((await app.inject({
      method: 'PATCH', url: `/api/calendar/recurring-rules/${ruleId}`, headers: authHeaders(otherInstructorCookie), payload: { startTime: '08:30' },
    })).statusCode).toBe(403)
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/recurring-rules/${ruleId}/cancel`, headers: authHeaders(otherInstructorCookie),
    })).statusCode).toBe(403)
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/recurring-rules/${ruleId}/cancel`, headers: authHeaders(titularCookie),
    })).statusCode).toBe(200)
  })

  it('lets only the administrator delete cancelled events', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const instructorCookie = await sessionCookie('instructor@test.invalid')
    const remove = (cookie: string, id: number) => app.inject({
      method: 'DELETE', url: `/api/calendar/events/${id}`, headers: authHeaders(cookie),
    })
    const cancel = (id: number) => app.inject({
      method: 'POST', url: `/api/calendar/events/${id}/cancel`, headers: authHeaders(adminCookie),
    })
    const exists = async (id: number) => (await pool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [id])).rows.length === 1

    const created = await app.inject({
      method: 'POST', url: '/api/calendar/events', headers: authHeaders(adminCookie),
      payload: { courseId: ids.specialCourse, instructorId: ids.instructor, roomId: ids.primaryRoom, startAt: '2097-08-01T10:00', endAt: '2097-08-01T11:00' },
    })
    const eventId = Number(created.json().id_curso_agendado)
    expect((await remove(adminCookie, eventId)).statusCode).toBe(409)
    expect((await cancel(eventId)).statusCode).toBe(200)
    await pool.query('INSERT INTO inscripciones (id_alumno, id_curso_agendado) VALUES ($1, $2)', [ids.student, eventId])
    await pool.query("INSERT INTO participaciones_evento (id_alumno, id_curso_agendado, rol) VALUES ($1, $2, 'ALUMNO')", [ids.student, eventId])
    expect((await remove(instructorCookie, eventId)).statusCode).toBe(403)
    expect(await exists(eventId)).toBe(true)
    expect((await remove(adminCookie, eventId)).statusCode).toBe(200)
    expect(await exists(eventId)).toBe(false)
    expect((await remove(adminCookie, eventId)).statusCode).toBe(404)
    for (const table of ['inscripciones', 'participaciones_evento', 'avisos_cancelacion_evento']) {
      expect((await pool.query(`SELECT 1 FROM ${table} WHERE id_curso_agendado = $1`, [eventId])).rowCount).toBe(0)
    }
    expect((await app.inject({ method: 'POST', url: `/api/calendar/events/${eventId}/restore`, headers: authHeaders(adminCookie) })).statusCode).toBe(404)

    const rule = await app.inject({
      method: 'POST', url: '/api/calendar/recurring-rules', headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.habitualCourse, instructorId: ids.instructor, roomId: ids.secondRoom,
        weekdays: [3], startTime: '08:00', endTime: '09:00', startsOn: '2097-09-01', endsOn: '2097-09-30',
      },
    })
    const ruleId = Number(rule.json().rules[0].id_horario_recurrente)
    const occurrences = (await app.inject({
      url: '/api/calendar/events?from=2097-09-01T00:00&to=2097-09-30T23:59', headers: authHeaders(adminCookie),
    })).json().filter((event: { id_horario_recurrente: string | null }) => Number(event.id_horario_recurrente) === ruleId)
    const occurrenceId = Number(occurrences[0].id_curso_agendado)
    expect((await cancel(occurrenceId)).statusCode).toBe(200)
    expect((await remove(adminCookie, occurrenceId)).statusCode).toBe(200)
    expect(await exists(occurrenceId)).toBe(false)
    const refreshed = (await app.inject({
      url: '/api/calendar/events?from=2097-09-01T00:00&to=2097-09-30T23:59', headers: authHeaders(adminCookie),
    })).json().filter((event: { id_horario_recurrente: string | null }) => Number(event.id_horario_recurrente) === ruleId)
    expect(refreshed).toHaveLength(occurrences.length - 1)
    expect((await pool.query('SELECT activo FROM horarios_recurrentes WHERE id_horario_recurrente = $1', [ruleId])).rows[0].activo).toBe(true)
  })

  it('deletes past cancelled events and their attendance without allowing direct deletion of past attendance', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const event = await pool.query<{ id_curso_agendado: number }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, activo)
      VALUES ($1, $2, $3, TIMESTAMP '2020-01-01 10:00', TIMESTAMP '2020-01-01 11:00', FALSE)
      RETURNING id_curso_agendado
    `, [ids.specialCourse, ids.instructor, ids.primaryRoom])
    const id = event.rows[0]!.id_curso_agendado
    await pool.query("INSERT INTO participaciones_evento (id_alumno, id_curso_agendado, rol) VALUES ($1, $2, 'ALUMNO')", [ids.student, id])
    await expect(pool.query('DELETE FROM participaciones_evento WHERE id_curso_agendado = $1', [id])).rejects.toMatchObject({ code: '23001' })
    expect((await app.inject({ method: 'DELETE', url: `/api/calendar/events/${id}`, headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    expect((await pool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [id])).rowCount).toBe(0)
  })

  it('edits and restores cancelled sessions only when their room is available', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const instructorCookie = await sessionCookie('instructor@test.invalid')
    const created = await app.inject({
      method: 'POST', url: '/api/calendar/events', headers: authHeaders(adminCookie),
      payload: { courseId: ids.specialCourse, instructorId: ids.instructor, roomId: ids.primaryRoom, startAt: '2098-08-01T10:00', endAt: '2098-08-01T11:00' },
    })
    expect(created.statusCode).toBe(201)
    const eventId = Number(created.json().id_curso_agendado)
    const restore = (cookie: string) => app.inject({ method: 'POST', url: `/api/calendar/events/${eventId}/restore`, headers: authHeaders(cookie) })
    expect((await app.inject({ method: 'POST', url: `/api/calendar/events/${eventId}/cancel`, headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    expect((await restore(instructorCookie)).statusCode).toBe(403)
    await pool.query('UPDATE instructores SET activo = FALSE WHERE id_instructor = $1', [ids.instructor])
    try {
      expect((await app.inject({
        method: 'PATCH', url: `/api/calendar/events/${eventId}`, headers: authHeaders(adminCookie),
        payload: { description: 'Sesión pendiente de revisión' },
      })).statusCode).toBe(200)
      // Aunque su instructor ya no esté: vuelve «sin instructor», para ponerle otro desde Gestión.
      expect((await restore(adminCookie)).statusCode).toBe(200)
      expect((await app.inject({ method: 'POST', url: `/api/calendar/events/${eventId}/cancel`, headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    } finally {
      await pool.query('UPDATE instructores SET activo = TRUE WHERE id_instructor = $1', [ids.instructor])
    }
    const edit = await app.inject({
      method: 'PATCH', url: `/api/calendar/events/${eventId}`, headers: authHeaders(adminCookie),
      payload: { startAt: '2098-08-01T12:00', endAt: '2098-08-01T13:00' },
    })
    expect(edit.statusCode).toBe(200)
    const other = await app.inject({
      method: 'POST', url: '/api/calendar/events', headers: authHeaders(adminCookie),
      payload: { courseId: ids.specialCourse, instructorId: ids.secondInstructor, roomId: ids.primaryRoom, startAt: '2098-08-01T12:00', endAt: '2098-08-01T13:00' },
    })
    expect(other.statusCode).toBe(201)
    expect((await restore(adminCookie)).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: `/api/calendar/events/${other.json().id_curso_agendado}/cancel`, headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    expect((await restore(adminCookie)).statusCode).toBe(200)
    expect((await pool.query('SELECT activo FROM cursos_agendados WHERE id_curso_agendado = $1', [eventId])).rows[0].activo).toBe(true)
    expect((await pool.query('SELECT 1 FROM avisos_cancelacion_evento WHERE id_curso_agendado = $1', [eventId])).rowCount).toBe(0)
    expect((await restore(adminCookie)).statusCode).toBe(409)
  })

  it('prevents overlapping events, allows adjacent events, and cancels without deleting', async () => {
    const { cookie } = await login('instructor@test.invalid')
    const first = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.habitualCourse,
        instructorId: ids.instructor,
        roomId: ids.primaryRoom,
        startAt: '2092-07-01T10:00',
        endAt: '2092-07-01T11:30',
      },
    })
    expect(first.statusCode).toBe(201)

    const overlap = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.secondInstructor,
        roomId: ids.primaryRoom,
        startAt: '2092-07-01T11:00',
        endAt: '2092-07-01T12:00',
      },
    })
    expect(overlap.statusCode).toBe(409)

    const parallel = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.secondInstructor,
        roomId: ids.secondRoom,
        startAt: '2092-07-01T10:00',
        endAt: '2092-07-01T11:30',
      },
    })
    expect(parallel.statusCode).toBe(201)

    const adjacent = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.secondInstructor,
        roomId: ids.primaryRoom,
        startAt: '2092-07-01T11:30',
        endAt: '2092-07-01T12:30',
      },
    })
    expect(adjacent.statusCode).toBe(201)

    const roomFiltered = await app.inject({
      url: `/api/calendar/events?from=2092-07-01T00:00&to=2092-07-02T00:00&roomId=${ids.secondRoom}`,
      headers: authHeaders(cookie),
    })
    expect(roomFiltered.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id_curso_agendado: parallel.json().id_curso_agendado, id_sala: String(ids.secondRoom) }),
    ]))
    expect(roomFiltered.json()).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id_curso_agendado: first.json().id_curso_agendado }),
    ]))

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/calendar/events/${first.json().id_curso_agendado}/cancel`,
      headers: authHeaders(cookie),
    })
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json()).toMatchObject({ activo: false })
    const saved = await pool.query('SELECT activo FROM cursos_agendados WHERE id_curso_agendado = $1', [first.json().id_curso_agendado])
    expect(saved.rows[0].activo).toBe(false)
    const calendar = await app.inject({
      url: '/api/calendar/events?from=2092-07-01T00:00&to=2092-07-02T00:00',
      headers: authHeaders(cookie),
    })
    expect(calendar.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id_curso_agendado: first.json().id_curso_agendado, activo: false }),
    ]))
  })

  it('notifies event participants and the assigned instructor until each account acknowledges the notice', async () => {
    const { cookie: adminCookie } = await login('admin@test.invalid')
    const { cookie: studentCookie } = await login('student@test.invalid')
    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.instructor,
        roomId: ids.primaryRoom,
        startAt: '2095-10-16T18:00',
        endAt: '2095-10-16T19:00',
      },
    })
    expect(created.statusCode).toBe(201)
    const eventId = Number(created.json().id_curso_agendado)
    await pool.query(
      "INSERT INTO participaciones_evento (id_curso_agendado, id_alumno, rol) VALUES ($1, $2, 'ALUMNO')",
      [eventId, ids.student],
    )

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/calendar/events/${eventId}/cancel`,
      headers: authHeaders(adminCookie),
    })
    expect(cancelled.statusCode).toBe(200)

    const studentNotices = await app.inject({ url: '/api/calendar/cancellation-notifications', headers: authHeaders(studentCookie) })
    expect(studentNotices.statusCode).toBe(200)
    expect(studentNotices.json()).toEqual([expect.objectContaining({ id_curso_agendado: String(eventId), curso_nombre: 'Curso especial test' })])
    const instructorNotices = await app.inject({ url: '/api/calendar/cancellation-notifications', headers: authHeaders(instructorCookie) })
    expect(instructorNotices.json().filter((notice: { id_curso_agendado: string }) => notice.id_curso_agendado === String(eventId))).toHaveLength(1)

    const noticeId = studentNotices.json()[0].id_aviso
    const acknowledged = await app.inject({
      method: 'POST',
      url: `/api/calendar/cancellation-notifications/${noticeId}/acknowledge`,
      headers: authHeaders(studentCookie),
    })
    expect(acknowledged.statusCode).toBe(200)
    expect(acknowledged.json()).toEqual({ acknowledged: true })
    const repeatedAcknowledgement = await app.inject({
      method: 'POST',
      url: `/api/calendar/cancellation-notifications/${noticeId}/acknowledge`,
      headers: authHeaders(studentCookie),
    })
    expect(repeatedAcknowledgement.statusCode).toBe(200)
    const noLongerPending = await app.inject({ url: '/api/calendar/cancellation-notifications', headers: authHeaders(studentCookie) })
    expect(noLongerPending.json()).toEqual([])

    const otherAccountAcknowledgement = await app.inject({
      method: 'POST',
      url: `/api/calendar/cancellation-notifications/${noticeId}/acknowledge`,
      headers: authHeaders(instructorCookie),
    })
    expect(otherAccountAcknowledgement.statusCode).toBe(404)
  })

  it('materializes habitual weekly rules, supports moving occurrences and cancelling a rule', async () => {
    const { cookie } = await login('instructor@test.invalid')
    const rule = await app.inject({
      method: 'POST',
      url: '/api/calendar/recurring-rules',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.habitualCourse,
        instructorId: ids.instructor,
        roomId: ids.primaryRoom,
        weekdays: [1, 3],
        startTime: '09:30',
        endTime: '11:00',
        startsOn: '2092-08-01',
        endsOn: '2092-08-31',
      },
    })
    expect(rule.statusCode).toBe(201)
    expect(rule.json().occurrencesCreated).toBeGreaterThan(0)

    const events = await app.inject({
      url: '/api/calendar/events?from=2092-08-01T00:00&to=2092-08-31T23:59',
      headers: authHeaders(cookie),
    })
    const generated = events.json().filter((event: { id_horario_recurrente: number }) =>
      event.id_horario_recurrente === rule.json().rules[0].id_horario_recurrente ||
      event.id_horario_recurrente === rule.json().rules[1].id_horario_recurrente)
    expect(generated.length).toBeGreaterThan(4)
    expect(generated.every((event: { fecha_hora_fin: string }) => event.fecha_hora_fin.endsWith('11:00:00'))).toBe(true)
    await pool.query(`
      INSERT INTO participaciones_serie (id_horario_recurrente, id_alumno, rol, fecha_desde)
      VALUES ($1, $2, 'ALUMNO', '2092-08-01')
    `, [rule.json().rules[0].id_horario_recurrente, ids.student])

    const target = generated[0]
    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/events/${target.id_curso_agendado}`,
      headers: authHeaders(cookie),
      payload: { startAt: '2092-08-02T12:00', endAt: '2092-08-02T13:30' },
    })
    expect(moved.statusCode).toBe(200)

    const adjustedRule = await app.inject({
      method: 'PATCH',
      url: `/api/calendar/recurring-rules/${rule.json().rules[1].id_horario_recurrente}`,
      headers: authHeaders(cookie),
      payload: { roomId: ids.secondRoom, startTime: '10:00', endTime: '11:30' },
    })
    expect(adjustedRule.statusCode).toBe(200)
    const adjustedEvents = await app.inject({
      url: '/api/calendar/events?from=2092-08-01T00:00&to=2092-08-31T23:59',
      headers: authHeaders(cookie),
    })
    const adjustedRuleEvents = adjustedEvents.json().filter((event: { id_horario_recurrente: number; modificado_manualmente: boolean; id_sala: number }) =>
      event.id_horario_recurrente === rule.json().rules[1].id_horario_recurrente && !event.modificado_manualmente)
    expect(adjustedRuleEvents.length).toBeGreaterThan(0)
    expect(adjustedRuleEvents.every((event: { fecha_hora: string; fecha_hora_fin: string }) =>
      event.fecha_hora.endsWith('10:00:00') && event.fecha_hora_fin.endsWith('11:30:00'))).toBe(true)
    expect(adjustedRuleEvents.every((event: { id_sala: string }) => Number(event.id_sala) === ids.secondRoom)).toBe(true)

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/calendar/recurring-rules/${rule.json().rules[0].id_horario_recurrente}/cancel`,
      headers: authHeaders(cookie),
    })
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json().activo).toBe(false)
    const { cookie: studentCookie } = await login('student@test.invalid')
    const seriesNotices = await app.inject({
      url: '/api/calendar/cancellation-notifications',
      headers: authHeaders(studentCookie),
    })
    expect(seriesNotices.json()).toHaveLength(cancelled.json().occurrencesCancelled)
  })

  it('skips a habitual session that clashes with another activity instead of blocking the week', async () => {
    const cookie = await sessionCookie('admin@test.invalid')
    // Actividad suelta creada antes que el horario, más allá de los 90 días que el horario genera al crearse.
    const manual = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.specialCourse, instructorId: ids.instructor, roomId: ids.primaryRoom,
        startAt: '2096-06-04T07:00', endAt: '2096-06-04T08:00',
      },
    })
    expect(manual.statusCode).toBe(201)
    const rule = await app.inject({
      method: 'POST',
      url: '/api/calendar/recurring-rules',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.habitualCourse, instructorId: ids.instructor, roomId: ids.primaryRoom,
        weekdays: [1, 3], startTime: '07:00', endTime: '08:00', startsOn: '2096-01-01', endsOn: '2096-12-31',
      },
    })
    expect(rule.statusCode).toBe(201)
    const ruleIds = rule.json().rules.map((r: { id_horario_recurrente: number }) => Number(r.id_horario_recurrente))
    try {
      const week = await app.inject({ url: '/api/calendar/events?from=2096-06-01T00:00&to=2096-06-10T23:59', headers: authHeaders(cookie) })
      expect(week.statusCode).toBe(200)
      const habitual = week.json().filter((event: { id_horario_recurrente: number | null }) =>
        ruleIds.includes(Number(event.id_horario_recurrente)))
      // 2096-06-04 (lunes) está ocupado; el miércoles 6 y el lunes 11 quedan fuera o se generan.
      expect(habitual.map((event: { fecha_hora: string }) => event.fecha_hora.slice(0, 10))).toEqual(['2096-06-06'])
      expect(week.json()).toEqual(expect.arrayContaining([expect.objectContaining({ fecha_hora: '2096-06-04T07:00:00' })]))
    } finally {
      for (const id of ruleIds) {
        await app.inject({ method: 'POST', url: `/api/calendar/recurring-rules/${id}/cancel`, headers: authHeaders(cookie) })
      }
    }
  })

  it('does not generate habitual sessions beyond one year when the calendar is browsed', async () => {
    const previousHorizon = config.calendarHorizonDays
    config.calendarHorizonDays = 366
    const cookie = await sessionCookie('admin@test.invalid')
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
    const rule = await app.inject({
      method: 'POST',
      url: '/api/calendar/recurring-rules',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.habitualCourse,
        instructorId: ids.instructor,
        roomId: ids.secondRoom,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startTime: '05:00',
        endTime: '05:30',
        startsOn: day(1),
      },
    })
    expect(rule.statusCode).toBe(201)
    const ruleIds = rule.json().rules.map((r: { id_horario_recurrente: number }) => Number(r.id_horario_recurrente))
    const countIn = async (from: string, to: string) => (await pool.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM cursos_agendados
      WHERE id_horario_recurrente = ANY($1::bigint[]) AND fecha_recurrencia BETWEEN $2::date AND $3::date
    `, [ruleIds, from, to])).rows[0]!.n
    try {
      const near = await app.inject({ url: `/api/calendar/events?from=${day(120)}T00:00&to=${day(150)}T23:59`, headers: authHeaders(cookie) })
      expect(near.statusCode).toBe(200)
      expect(await countIn(day(120), day(150))).toBeGreaterThan(20)

      const far = await app.inject({ url: `/api/calendar/events?from=${day(800)}T00:00&to=${day(830)}T23:59`, headers: authHeaders(cookie) })
      expect(far.statusCode).toBe(200)
      expect(await countIn(day(800), day(830))).toBe(0)
    } finally {
      for (const id of ruleIds) {
        await app.inject({ method: 'POST', url: `/api/calendar/recurring-rules/${id}/cancel`, headers: authHeaders(cookie) })
      }
      config.calendarHorizonDays = previousHorizon
    }
  })

  it('rejects student writes and invalid event intervals', async () => {
    const { cookie } = await login('student@test.invalid')
    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(cookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.instructor,
        roomId: ids.primaryRoom,
        startAt: '2092-09-01T11:00',
        endAt: '2092-09-01T10:00',
      },
    })
    expect(forbidden.statusCode).toBe(403)

    const { cookie: adminCookie } = await login('admin@test.invalid')
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/calendar/events',
      headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.specialCourse,
        instructorId: ids.instructor,
        roomId: ids.primaryRoom,
        startAt: '2092-09-01T11:00',
        endAt: '2092-09-01T10:00',
      },
    })
    expect(invalid.statusCode).toBe(400)
  })

  it('tells whether the viewer has ever joined a series, to ask about the whole series only the first time', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie('student@test.invalid')
    const rule = await app.inject({
      method: 'POST',
      url: '/api/calendar/recurring-rules',
      headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.habitualCourse, instructorId: ids.instructor, roomId: ids.secondRoom,
        weekdays: [2], startTime: '06:00', endTime: '06:30', startsOn: '2097-03-01', endsOn: '2097-03-31',
      },
    })
    expect(rule.statusCode).toBe(201)
    const ruleId = Number(rule.json().rules[0].id_horario_recurrente)
    const occurrences = async () => (await app.inject({
      url: '/api/calendar/events?from=2097-03-01T00:00&to=2097-03-31T23:59', headers: authHeaders(studentCookie),
    })).json().filter((event: { id_horario_recurrente: number | null }) => Number(event.id_horario_recurrente) === ruleId)
    try {
      const before = await occurrences()
      expect(before.length).toBeGreaterThan(2)
      expect(before.every((event: { serie_conocida: boolean }) => event.serie_conocida === false)).toBe(true)

      const joined = await app.inject({
        method: 'POST',
        url: `/api/calendar/events/${before[1].id_curso_agendado}/participation`,
        headers: authHeaders(studentCookie),
        payload: { scope: 'occurrence', role: 'ALUMNO' },
      })
      expect(joined.statusCode).toBe(200)

      const after = await occurrences()
      expect(after.every((event: { serie_conocida: boolean }) => event.serie_conocida === true)).toBe(true)
      // Solo se apuntó a esa fecha, no a la serie.
      expect(after.find((event: { id_curso_agendado: number }) => event.id_curso_agendado === before[1].id_curso_agendado).mi_participacion).toEqual({ rol: 'ALUMNO', serie: false })
    } finally {
      await app.inject({ method: 'POST', url: `/api/calendar/recurring-rules/${ruleId}/cancel`, headers: authHeaders(adminCookie) })
    }
  })

  it('manages event participants, capacity, series sign-ups and attendee visibility', async () => {
    // El administrador ya agotó sus intentos de login en esta ventana; se reutiliza su última sesión.
    const adminCookie = latestAdminCookie
    expect(adminCookie).toBeDefined()
    const passwordHash = await bcrypt.hash('test-password-123', 4)
    for (const [index, email] of ['part.a@test.invalid', 'part.b@test.invalid'].entries()) {
      await pool.query(`
        INSERT INTO alumnos (fecha_ingreso, activo, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
        VALUES (CURRENT_DATE, TRUE, $1, $5, $2, $3, $4)
      `, [ids.grade, email, passwordHash, `Participante ${index === 0 ? 'A' : 'B'}`, ids.style])
    }
    const { cookie: aCookie } = await login('part.a@test.invalid')
    const { cookie: bCookie } = await login('part.b@test.invalid')
    const { cookie: instructorCookie } = await login('instructor2@test.invalid')
    const join = (cookie: string | undefined, eventId: number, payload: object) => app.inject({
      method: 'POST', url: `/api/calendar/events/${eventId}/participation`, headers: authHeaders(cookie), payload,
    })
    const leave = (cookie: string | undefined, eventId: number, scope: string) => app.inject({
      method: 'DELETE', url: `/api/calendar/events/${eventId}/participation?scope=${scope}`, headers: authHeaders(cookie),
    })
    const eventsFor = async (cookie: string | undefined, from: string, to: string) => (await app.inject({
      url: `/api/calendar/events?from=${from}&to=${to}&roomId=${ids.secondRoom}`, headers: authHeaders(cookie),
    })).json()

    const instructorSettings = await app.inject({
      method: 'POST', url: '/api/calendar/events', headers: authHeaders(instructorCookie),
      payload: {
        courseId: ids.specialCourse, instructorId: ids.secondInstructor, roomId: ids.secondRoom,
        startAt: '2093-01-10T10:00', endAt: '2093-01-10T11:00', participantLimit: 3,
      },
    })
    expect(instructorSettings.statusCode).toBe(403)

    const created = await app.inject({
      method: 'POST', url: '/api/calendar/events', headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.specialCourse, instructorId: ids.secondInstructor, roomId: ids.secondRoom,
        startAt: '2093-01-10T10:00', endAt: '2093-01-10T11:00', participantLimit: 1, // Sin indicarlo, los alumnos no ven cuántos van.
      },
    })
    expect(created.statusCode).toBe(201)
    const eventId = Number(created.json().id_curso_agendado)
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/event-requests/${eventId}/respond`,
      headers: authHeaders(instructorCookie), payload: { decision: 'ACEPTADO' },
    })).statusCode).toBe(200)

    expect((await join(aCookie, eventId, { scope: 'occurrence' })).statusCode).toBe(200)
    expect((await join(bCookie, eventId, { scope: 'occurrence' })).statusCode).toBe(409)
    expect((await join(bCookie, eventId, { role: 'INSTRUCTOR' })).statusCode).toBe(403)
    expect((await join(bCookie, eventId, { scope: 'series' })).statusCode).toBe(400)
    expect((await join(instructorCookie, eventId, { role: 'INSTRUCTOR' })).statusCode).toBe(200)

    const studentView = (await eventsFor(bCookie, '2093-01-10T00:00', '2093-01-10T23:59'))[0]
    expect(studentView).toMatchObject({ asistentes: null, completo: true, limite_participantes: 1, mi_participacion: null })
    const ownView = (await eventsFor(aCookie, '2093-01-10T00:00', '2093-01-10T23:59'))[0]
    expect(ownView.mi_participacion).toEqual({ rol: 'ALUMNO', serie: false })
    const instructorView = (await eventsFor(instructorCookie, '2093-01-10T00:00', '2093-01-10T23:59'))[0]
    expect(instructorView.asistentes).toEqual({ alumnos: 1, instructores: 1 })
    expect(instructorView.mi_participacion).toEqual({ rol: 'INSTRUCTOR', serie: false })

    expect((await app.inject({ url: `/api/calendar/events/${eventId}/participants`, headers: authHeaders(bCookie) })).statusCode).toBe(403)
    const participants = await app.inject({ url: `/api/calendar/events/${eventId}/participants`, headers: authHeaders(instructorCookie) })
    expect(participants.json()).toEqual([
      expect.objectContaining({ nombre: 'Instructor dos', rol: 'INSTRUCTOR', serie: false }),
      expect.objectContaining({ nombre: 'Participante A', rol: 'ALUMNO', serie: false }),
    ])

    const unlimited = await app.inject({
      method: 'PATCH', url: `/api/calendar/events/${eventId}`, headers: authHeaders(adminCookie),
      payload: { participantLimit: null, showAttendeeCount: true },
    })
    expect(unlimited.statusCode).toBe(200)
    expect((await join(bCookie, eventId, {})).statusCode).toBe(200)
    expect((await eventsFor(bCookie, '2093-01-10T00:00', '2093-01-10T23:59'))[0]).toMatchObject({
      asistentes: { alumnos: 2, instructores: 1 }, completo: false, limite_participantes: null,
    })
    const tooLow = await app.inject({
      method: 'PATCH', url: `/api/calendar/events/${eventId}`, headers: authHeaders(adminCookie), payload: { participantLimit: 1 },
    })
    expect(tooLow.statusCode).toBe(409)
    expect((await leave(bCookie, eventId, 'occurrence')).statusCode).toBe(200)
    expect((await leave(bCookie, eventId, 'occurrence')).statusCode).toBe(404)

    const rule = await app.inject({
      method: 'POST', url: '/api/calendar/recurring-rules', headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.habitualCourse, instructorId: ids.secondInstructor, roomId: ids.secondRoom,
        weekdays: [2, 4], startTime: '18:00', endTime: '19:00', startsOn: '2093-03-01', endsOn: null, participantLimit: 1,
      },
    })
    expect(rule.statusCode).toBe(201)
    const ruleId = Number(rule.json().rules[0].id_horario_recurrente)
    const march = (await eventsFor(aCookie, '2093-03-01T00:00', '2093-03-31T23:59'))
      .filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId)
    expect(march.length).toBeGreaterThanOrEqual(4)
    expect(march[0].limite_participantes).toBe(1)

    // Guardar el formulario completo sin cambiar el horario no desvincula la sesión de su regla.
    const sameSchedule = await app.inject({
      method: 'PATCH', url: `/api/calendar/events/${march[3].id_curso_agendado}`, headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.habitualCourse, instructorId: ids.secondInstructor, roomId: ids.secondRoom,
        startAt: march[3].fecha_hora, endAt: march[3].fecha_hora_fin, participantLimit: 2, showAttendeeCount: true,
      },
    })
    expect(sameSchedule.statusCode).toBe(200)
    const sameScheduleRow = await pool.query('SELECT modificado_manualmente, limite_participantes FROM cursos_agendados WHERE id_curso_agendado = $1', [march[3].id_curso_agendado])
    expect(sameScheduleRow.rows[0]).toEqual({ modificado_manualmente: false, limite_participantes: 2 })
    await pool.query('UPDATE cursos_agendados SET limite_participantes = 1 WHERE id_curso_agendado = $1', [march[3].id_curso_agendado])

    expect((await join(bCookie, march[2].id_curso_agendado, { scope: 'occurrence' })).statusCode).toBe(200)
    const series = await join(aCookie, march[0].id_curso_agendado, { scope: 'series' })
    expect(series.statusCode).toBe(200)
    expect(series.json().joined.map(Number)).toContain(Number(march[1].id_curso_agendado))
    expect(series.json().skipped).toEqual([march[2].fecha_hora.slice(0, 10)])
    expect((await leave(aCookie, march[1].id_curso_agendado, 'occurrence')).statusCode).toBe(200)

    const marchAfter = (await eventsFor(aCookie, '2093-03-01T00:00', '2093-03-31T23:59'))
      .filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId)
    expect(marchAfter.map((event: { mi_participacion: unknown }) => event.mi_participacion)).toEqual(
      marchAfter.map((_: unknown, index: number) => (index === 1 || index === 2 ? null : { rol: 'ALUMNO', serie: true })),
    )

    // Las fechas generadas más tarde incluyen a quien está apuntado a la serie.
    const ruleIds = rule.json().rules.map((created: { id_horario_recurrente: string }) => Number(created.id_horario_recurrente))
    const july = (await eventsFor(aCookie, '2093-07-01T00:00', '2093-07-31T23:59'))
      .filter((event: { id_horario_recurrente: number }) => ruleIds.includes(Number(event.id_horario_recurrente)))
    expect(july.length).toBeGreaterThanOrEqual(8)
    expect(july.every((event: { mi_participacion: unknown }) => JSON.stringify(event.mi_participacion) === JSON.stringify({ rol: 'ALUMNO', serie: true }))).toBe(true)

    const lowered = await app.inject({
      method: 'PATCH', url: `/api/calendar/recurring-rules/${ruleId}`, headers: authHeaders(adminCookie),
      payload: { participantLimit: 5, showAttendeeCount: false },
    })
    expect(lowered.statusCode).toBe(200)
    expect((await eventsFor(bCookie, '2093-07-01T00:00', '2093-07-31T23:59'))
      .filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId)
      .every((event: { asistentes: unknown; limite_participantes: number }) => event.asistentes === null && event.limite_participantes === 5)).toBe(true)

    expect((await leave(aCookie, july[0].id_curso_agendado, 'series')).statusCode).toBe(200)
    const augustEvents = (await eventsFor(aCookie, '2093-08-01T00:00', '2093-08-31T23:59'))
      .filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId ||
        Number(event.id_horario_recurrente) === Number(march[1].id_horario_recurrente))
    expect(augustEvents.length).toBeGreaterThan(0)
    expect(augustEvents.every((event: { mi_participacion: unknown }) => event.mi_participacion === null)).toBe(true)
    const septemberEvents = (await eventsFor(aCookie, '2093-09-01T00:00', '2093-09-30T23:59'))
      .filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId)
    expect(septemberEvents.length).toBeGreaterThan(0)
    expect(septemberEvents.every((event: { mi_participacion: unknown }) => event.mi_participacion === null)).toBe(true)
    const marchKept = (await eventsFor(aCookie, '2093-03-01T00:00', '2093-03-31T23:59'))
      .filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId)
    expect(marchKept[0].mi_participacion).toEqual({ rol: 'ALUMNO', serie: false })
  })

  it('removes an inactive student from future events and keeps past attendance', async () => {
    const adminCookie = latestAdminCookie
    expect(adminCookie).toBeDefined()
    const passwordHash = await bcrypt.hash('test-password-123', 4)
    const student = await pool.query<{ id_alumno: string }>(`
      INSERT INTO alumnos (fecha_ingreso, activo, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
      VALUES (CURRENT_DATE, TRUE, $1, $3, 'baja@test.invalid', $2, 'Alumno baja')
      RETURNING id_alumno
    `, [ids.grade, passwordHash, ids.style])
    const studentId = student.rows[0]!.id_alumno
    const { cookie } = await login('baja@test.invalid')

    const rule = await app.inject({
      method: 'POST', url: '/api/calendar/recurring-rules', headers: authHeaders(adminCookie),
      payload: {
        courseId: ids.habitualCourse, instructorId: ids.secondInstructor, roomId: ids.secondRoom,
        weekdays: [4], startTime: '20:00', endTime: '21:00', startsOn: '2094-03-01', endsOn: null,
      },
    })
    expect(rule.statusCode).toBe(201)
    const ruleId = Number(rule.json().rules[0].id_horario_recurrente)
    const march = (await app.inject({
      url: `/api/calendar/events?from=2094-03-01T00:00&to=2094-03-31T23:59&roomId=${ids.secondRoom}`, headers: authHeaders(cookie),
    })).json().filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId)
    expect((await app.inject({
      method: 'POST', url: `/api/calendar/events/${march[0].id_curso_agendado}/participation`,
      headers: authHeaders(cookie), payload: { scope: 'series' },
    })).statusCode).toBe(200)

    // Una asistencia pasada (no se puede crear desde la API porque la actividad ya empezó).
    const past = await pool.query<{ id_curso_agendado: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, activo)
      VALUES ($1, $2, $3, TIMESTAMP '2001-05-10 10:00', TIMESTAMP '2001-05-10 11:00', TRUE)
      RETURNING id_curso_agendado
    `, [ids.specialCourse, ids.secondInstructor, ids.secondRoom])
    const pastEventId = past.rows[0]!.id_curso_agendado
    await pool.query(`INSERT INTO participaciones_evento (id_curso_agendado, id_alumno, rol) VALUES ($1, $2, 'ALUMNO')`, [pastEventId, studentId])
    await pool.query('INSERT INTO inscripciones (id_curso_agendado, id_alumno) VALUES ($1, $2)', [pastEventId, studentId])

    const countFuture = async () => Number((await pool.query(`
      SELECT count(*) FROM participaciones_evento pe JOIN cursos_agendados ca USING (id_curso_agendado)
      WHERE pe.id_alumno = $1 AND ca.fecha_hora > now()
    `, [studentId])).rows[0].count)
    expect(await countFuture()).toBeGreaterThan(0)

    const deactivated = await app.inject({
      method: 'PUT', url: `/api/database/tables/alumnos/rows/${studentId}`, headers: authHeaders(adminCookie),
      payload: { activo: false },
    })
    expect(deactivated.statusCode).toBe(200)
    expect(await countFuture()).toBe(0)
    expect((await pool.query('SELECT count(*) FROM participaciones_serie WHERE id_alumno = $1', [studentId])).rows[0].count).toBe('0')
    const kept = await pool.query('SELECT count(*) FROM participaciones_evento WHERE id_alumno = $1 AND id_curso_agendado = $2', [studentId, pastEventId])
    expect(kept.rows[0].count).toBe('1')

    // Las fechas que se generen después tampoco lo incluyen.
    const july = (await app.inject({
      url: `/api/calendar/events?from=2094-07-01T00:00&to=2094-07-31T23:59&roomId=${ids.secondRoom}`, headers: authHeaders(adminCookie),
    })).json().filter((event: { id_horario_recurrente: number }) => Number(event.id_horario_recurrente) === ruleId)
    expect(july.length).toBeGreaterThan(0)
    expect(july.every((event: { asistentes: { alumnos: number } }) => event.asistentes.alumnos === 0)).toBe(true)

    await expect(pool.query('DELETE FROM participaciones_evento WHERE id_curso_agendado = $1', [pastEventId]))
      .rejects.toMatchObject({ code: '23001' })
    const deleteRow = await app.inject({
      method: 'DELETE', url: `/api/database/tables/alumnos/rows/${studentId}`, headers: authHeaders(adminCookie),
    })
    expect(deleteRow.statusCode).toBe(200)
    expect(deleteRow.json()).toEqual({ deleted: true })
    expect((await pool.query('SELECT 1 FROM participaciones_evento WHERE id_alumno = $1', [studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM inscripciones WHERE id_alumno = $1', [studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [pastEventId])).rowCount).toBe(1)
    expect((await app.inject({ url: '/api/auth/me', headers: authHeaders(cookie) })).statusCode).toBe(401)
  })
})

describe('student forms on grade changes', () => {
  it('adds prior mandatory forms on assignment and preserves forms manually removed by the admin', async () => {
    const suffix = randomUUID().slice(0, 8)
    // Estilo propio: las formas obligatorias de los grados de otras pruebas no deben contar aquí.
    const ownStyle = await pool.query<{ id_estilo: number }>('INSERT INTO estilos (nombre) VALUES ($1) RETURNING id_estilo', [`Estilo formas ${suffix}`])
    const styleId = ownStyle.rows[0]!.id_estilo
    const maximumOrder = await pool.query<{ next_order: number }>(
      'SELECT COALESCE(MAX(orden_grado), 0) + 1 AS next_order FROM grados',
    )
    const firstOrder = Number(maximumOrder.rows[0]!.next_order)
    const grades = await pool.query<{ id_grado: number; orden_grado: number }>(`
      INSERT INTO grados (nombre, orden_grado, color_cinturon, id_estilo)
      VALUES ($1, $2, 'Verde', $9), ($3, $4, 'Azul', $9), ($5, $6, 'Negro', $9), ($7, $8, 'Negro', $9)
      RETURNING id_grado, orden_grado
    `, [
      `Auto inferior ${suffix}`, firstOrder,
      `Auto medio ${suffix}`, firstOrder + 1,
      `Auto superior ${suffix}`, firstOrder + 2,
      `Auto avanzado ${suffix}`, firstOrder + 3,
      styleId,
    ])
    const lowerGrade = grades.rows.find((grade) => grade.orden_grado === firstOrder)!
    const middleGrade = grades.rows.find((grade) => grade.orden_grado === firstOrder + 1)!
    const upperGrade = grades.rows.find((grade) => grade.orden_grado === firstOrder + 2)!
    const advancedGrade = grades.rows.find((grade) => grade.orden_grado === firstOrder + 3)!
    const forms = await pool.query<{ id_forma: string; nombre: string }>(`
      INSERT INTO formas (id_estilo, nombre)
      VALUES ($1, $2), ($1, $3), ($1, $4), ($1, $5), ($1, $6)
      RETURNING id_forma, nombre
    `, [styleId, `Forma inferior ${suffix}`, `Forma opcional ${suffix}`, `Forma media ${suffix}`, `Forma superior ${suffix}`, `Forma avanzada ${suffix}`])
    const lowerForm = Number(forms.rows.find((form) => form.nombre === `Forma inferior ${suffix}`)!.id_forma)
    const optionalForm = Number(forms.rows.find((form) => form.nombre === `Forma opcional ${suffix}`)!.id_forma)
    const middleForm = Number(forms.rows.find((form) => form.nombre === `Forma media ${suffix}`)!.id_forma)
    const upperForm = Number(forms.rows.find((form) => form.nombre === `Forma superior ${suffix}`)!.id_forma)
    const advancedForm = Number(forms.rows.find((form) => form.nombre === `Forma avanzada ${suffix}`)!.id_forma)
    await pool.query(`
      INSERT INTO grado_forma (id_grado, id_forma, es_opcional)
      VALUES ($1, $2, FALSE), ($1, $3, TRUE), ($4, $5, FALSE), ($6, $7, FALSE), ($8, $9, FALSE)
    `, [lowerGrade.id_grado, lowerForm, optionalForm, middleGrade.id_grado, middleForm, upperGrade.id_grado, upperForm, advancedGrade.id_grado, advancedForm])

    const { cookie } = await login('admin@test.invalid')
    const created = await app.inject({
      method: 'POST',
      url: '/api/database/tables/alumnos/rows',
      headers: authHeaders(cookie),
      payload: {
        fecha_ingreso: '2092-01-01',
        nombre: `Alumno manual ${suffix}`,
        id_grado: middleGrade.id_grado,
        id_estilo_principal: styleId,
        correo_electronico: `manual-${suffix}@test.invalid`,
        password_hash: 'test-password-123',
      },
    })
    expect(created.statusCode).toBe(200)
    const studentId = Number(created.json().id_alumno)
    const knownAfterCreate = await pool.query<{ id_forma: string }>(
      'SELECT id_forma::text FROM alumno_forma WHERE id_alumno = $1',
      [studentId],
    )
    expect(knownAfterCreate.rows.map((form) => Number(form.id_forma))).toEqual([lowerForm])

    // Lo que alguien sabe solo lo corrige el admin, no los instructores.
    const removeLower = async (session: string) => (await app.inject({
      method: 'DELETE',
      url: `/api/database/tables/alumno_forma/rows/${studentId},${lowerForm}`,
      headers: authHeaders(session),
    })).statusCode
    expect(await removeLower(await sessionCookie('instructor@test.invalid'))).toBe(403)
    expect(await removeLower(await sessionCookie('admin@test.invalid'))).toBe(200)

    const promoted = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(cookie),
      payload: { id_grado: upperGrade.id_grado },
    })
    expect(promoted.statusCode).toBe(200)
    const knownAfterPromotion = await pool.query<{ id_forma: string }>(
      'SELECT id_forma::text FROM alumno_forma WHERE id_alumno = $1',
      [studentId],
    )
    expect(knownAfterPromotion.rows.map((form) => Number(form.id_forma))).toEqual([middleForm])

    const removedMiddle = await app.inject({
      method: 'DELETE',
      url: `/api/database/tables/alumno_forma/rows/${studentId},${middleForm}`,
      headers: authHeaders(cookie),
    })
    expect(removedMiddle.statusCode).toBe(200)

    const promotedAgain = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${studentId}`,
      headers: authHeaders(cookie),
      payload: { id_grado: advancedGrade.id_grado },
    })
    expect(promotedAgain.statusCode).toBe(200)
    const knownAfterSecondPromotion = await pool.query<{ id_forma: string }>(
      'SELECT id_forma::text FROM alumno_forma WHERE id_alumno = $1',
      [studentId],
    )
    expect(knownAfterSecondPromotion.rows.map((form) => Number(form.id_forma))).toEqual([upperForm])

    await pool.query('INSERT INTO alumno_forma_progreso (id_alumno, id_forma, porcentaje) VALUES ($1, $2, 50)', [studentId, advancedForm])
    const deleted = await app.inject({
      method: 'DELETE', url: `/api/database/tables/alumnos/rows/${studentId}`, headers: authHeaders(cookie),
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ deleted: true })
    expect((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1', [studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM alumno_forma_omitida WHERE id_alumno = $1', [studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM alumno_forma_progreso WHERE id_alumno = $1', [studentId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM formas WHERE id_forma = $1', [upperForm])).rowCount).toBe(1)
  })

  it('notifies an instructor account of a promotion and removes the notice after acknowledgement', async () => {
    const maximumOrder = await pool.query<{ next_order: number }>(
      'SELECT COALESCE(MAX(orden_grado), 0) + 1 AS next_order FROM grados',
    )
    const promotedGrade = await pool.query<{ id_grado: number }>(`
      INSERT INTO grados (nombre, orden_grado, color_cinturon, id_estilo)
      VALUES ('Ascenso de prueba', $1, 'Negro', $2)
      RETURNING id_grado
    `, [Number(maximumOrder.rows[0]!.next_order), ids.style])
    const { cookie: adminCookie } = await login('admin@test.invalid')
    const update = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${ids.instructorStudent}`,
      headers: authHeaders(adminCookie),
      payload: { id_grado: promotedGrade.rows[0]!.id_grado },
    })
    expect(update.statusCode).toBe(200)

    const { cookie: instructorCookie } = await login('instructor@test.invalid')
    const notices = await app.inject({ url: '/api/me/promotions', headers: authHeaders(instructorCookie) })
    expect(notices.statusCode).toBe(200)
    expect(notices.json()).toEqual([expect.objectContaining({
      grado_anterior: expect.any(String),
      grado_nuevo: 'Ascenso de prueba',
    })])

    const { cookie: studentCookie } = await login('student@test.invalid')
    expect((await app.inject({ url: '/api/me/promotions', headers: authHeaders(studentCookie) })).json()).toEqual([])

    const noticeId = notices.json()[0].id_aviso
    const acknowledged = await app.inject({
      method: 'POST',
      url: `/api/me/promotions/${noticeId}/acknowledge`,
      headers: authHeaders(instructorCookie),
    })
    expect(acknowledged.statusCode).toBe(200)
    expect(acknowledged.json()).toEqual({ acknowledged: true })
    expect((await app.inject({ url: '/api/me/promotions', headers: authHeaders(instructorCookie) })).json()).toEqual([])

    const demotion = await app.inject({
      method: 'PUT',
      url: `/api/database/tables/alumnos/rows/${ids.instructorStudent}`,
      headers: authHeaders(adminCookie),
      payload: { id_grado: ids.grade },
    })
    expect(demotion.statusCode).toBe(200)
    expect((await app.inject({ url: '/api/me/promotions', headers: authHeaders(instructorCookie) })).json()).toEqual([])
  })
})

// Escenario propio: un estilo con tres cinturones (dos superados y el actual) y otro estilo.
async function electiveScenario() {
  const suffix = randomUUID().slice(0, 8)
  const style = Number((await pool.query<{ id_estilo: number }>('INSERT INTO estilos (nombre) VALUES ($1) RETURNING id_estilo', [`Estilo optativas ${suffix}`])).rows[0]!.id_estilo)
  const otherStyle = Number((await pool.query<{ id_estilo: number }>('INSERT INTO estilos (nombre) VALUES ($1) RETURNING id_estilo', [`Otro estilo ${suffix}`])).rows[0]!.id_estilo)
  const grades = (await pool.query<{ id_grado: number }>(`
    INSERT INTO grados (nombre, orden_grado, color_cinturon, id_estilo)
    VALUES ($1, 1, 'Blanco', $5), ($2, 2, 'Amarillo', $5), ($3, 3, 'Naranja', $5), ($4, 4, 'Verde', $5)
    RETURNING id_grado
  `, [`Primero ${suffix}`, `Segundo ${suffix}`, `Actual ${suffix}`, `Siguiente ${suffix}`, style])).rows.map((row) => Number(row.id_grado))
  const [first, second, current, next] = grades as [number, number, number, number]
  const forms = (await pool.query<{ id_forma: number }>(`
    INSERT INTO formas (id_estilo, nombre)
    SELECT CASE WHEN ajena THEN $2::bigint ELSE $1::bigint END, nombre || ' ' || $3
    FROM unnest(
      ARRAY['Obligatoria primero', 'Obligatoria siguiente', 'Libre del estilo', 'Ajena uno', 'Ajena dos', 'Ajena tres', 'Obligatoria actual'],
      ARRAY[FALSE, FALSE, FALSE, TRUE, TRUE, TRUE, FALSE]
    ) WITH ORDINALITY AS t(nombre, ajena, n)
    ORDER BY n
    RETURNING id_forma
  `, [style, otherStyle, suffix])).rows.map((row) => Number(row.id_forma))
  const [mandatoryFirst, mandatoryNext, freeOwn, foreignOne, foreignTwo, foreignThree, mandatoryCurrent] = forms as [number, number, number, number, number, number, number]
  await pool.query(`
    INSERT INTO grado_forma (id_grado, id_forma, es_opcional)
    VALUES ($1, $2, FALSE), ($3, $4, FALSE), ($5, $6, FALSE)
  `, [first, mandatoryFirst, next, mandatoryNext, current, mandatoryCurrent])
  const email = `optativas-${suffix}@test.invalid`
  const passwordHash = await bcrypt.hash('test-password-123', 4)
  const student = Number((await pool.query<{ id_alumno: number }>(`
    INSERT INTO alumnos (fecha_ingreso, activo, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
    VALUES (CURRENT_DATE, TRUE, $1, $2, $3, $4, $5) RETURNING id_alumno
  `, [current, style, email, passwordHash, `Alumno optativas ${suffix}`])).rows[0]!.id_alumno)
  return { suffix, style, first, second, current, next, mandatoryFirst, mandatoryNext, freeOwn, foreignOne, foreignTwo, foreignThree, mandatoryCurrent, student, email }
}

describe('elective forms per student', () => {
  it('starts every belt at 0 electives, so nothing changes until a number is set', async () => {
    const s = await electiveScenario()
    const limits = await pool.query<{ formas_optativas: number }>('SELECT formas_optativas FROM grados WHERE id_estilo = $1', [s.style])
    expect(limits.rows.every((row) => Number(row.formas_optativas) === 0)).toBe(true)
    const studentCookie = await sessionCookie(s.email)
    const request = await app.inject({
      method: 'POST', url: '/api/me/electives', headers: authHeaders(studentCookie), payload: { gradeId: s.first, formId: s.foreignOne },
    })
    expect(request.statusCode).toBe(409)
    expect(request.json().message).toMatch(/todas sus optativas/u)
    await expect(pool.query('UPDATE grados SET formas_optativas = 11 WHERE id_grado = $1', [s.first])).rejects.toMatchObject({ code: '23514' })
  })

  it('lets the student request electives only for passed belts and keeps the slot locked until the admin decides', async () => {
    const s = await electiveScenario()
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = ANY($1::bigint[])', [[s.first, s.second, s.current]])
    const studentCookie = await sessionCookie(s.email)
    const adminCookie = await sessionCookie('admin@test.invalid')
    const instructorCookie = await sessionCookie('instructor2@test.invalid')
    const ask = (gradeId: number, formId: number, cookie = studentCookie) => app.inject({
      method: 'POST', url: '/api/me/electives', headers: authHeaders(cookie), payload: { gradeId, formId },
    })

    expect((await app.inject({ method: 'POST', url: '/api/me/electives', payload: { gradeId: s.first, formId: s.foreignOne } })).statusCode).toBe(401)
    expect((await ask(s.first, s.foreignOne, studentCookie)).statusCode).toBe(201)
    // El hueco queda bloqueado: no puede pedir otra en ese cinturón hasta que se decida.
    expect((await ask(s.first, s.foreignTwo)).statusCode).toBe(409)
    // Ni en el cinturón actual ni en uno superior.
    expect((await ask(s.current, s.foreignTwo)).statusCode).toBe(409)
    expect((await ask(s.next, s.foreignTwo)).statusCode).toBe(409)
    // Una obligatoria de cualquier cinturón de su estilo no vale.
    const mandatory = await ask(s.second, s.mandatoryNext)
    expect(mandatory.statusCode).toBe(409)
    expect(mandatory.json().message).toMatch(/obligatoria/u)
    // La misma forma no puede ser optativa en dos cinturones.
    expect((await ask(s.second, s.foreignOne)).statusCode).toBe(409)
    expect((await ask(s.second, 999_999_999)).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: '/api/me/electives', headers: authHeaders(studentCookie), payload: { gradeId: 'x' } })).statusCode).toBe(400)

    // Una forma libre de su propio estilo sí vale.
    expect((await ask(s.second, s.freeOwn)).statusCode).toBe(201)

    const mine = (await app.inject({ url: '/api/me/electives', headers: authHeaders(studentCookie) })).json()
    expect(mine.map((slot: { gradeId: number }) => slot.gradeId)).toEqual([s.first, s.second, s.current])
    expect(mine[0]).toMatchObject({ required: 1, current: false, electives: [expect.objectContaining({ formId: s.foreignOne, status: 'PENDIENTE', known: false })] })
    expect(mine[2]).toMatchObject({ current: true, electives: [] })

    // Solo el admin ve las pendientes y decide; el instructor solo lee la ficha.
    expect((await app.inject({ url: '/api/database/electives/pending', headers: authHeaders(instructorCookie) })).statusCode).toBe(403)
    expect((await app.inject({ url: `/api/database/students/${s.student}/electives`, headers: authHeaders(instructorCookie) })).statusCode).toBe(200)
    expect((await app.inject({ url: `/api/database/students/${s.student}/electives`, headers: authHeaders(studentCookie) })).statusCode).toBe(403)
    const approve = (formId: number, cookie: string) => app.inject({
      method: 'POST', url: `/api/database/students/${s.student}/electives/${formId}/approve`, headers: authHeaders(cookie),
    })
    expect((await approve(s.foreignOne, instructorCookie)).statusCode).toBe(403)
    expect((await approve(s.foreignOne, studentCookie)).statusCode).toBe(403)
    const pending = (await app.inject({ url: '/api/database/electives/pending', headers: authHeaders(adminCookie) })).json()
    expect(pending.filter((row: { studentId: number }) => row.studentId === s.student).map((row: { formId: number }) => row.formId))
      .toEqual([s.foreignOne, s.freeOwn])

    // Aceptar una optativa de un cinturón superado la deja como sabida.
    expect((await approve(s.foreignOne, adminCookie)).json()).toMatchObject({ gradeId: s.first, formId: s.foreignOne, status: 'APROBADA' })
    expect((await approve(s.foreignOne, adminCookie)).statusCode).toBe(404)
    expect((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, s.foreignOne])).rowCount).toBe(1)
    // En su currículum marcial sale como optativa del cinturón en que la hizo.
    const curriculum = (await app.inject({ url: '/api/me/profile', headers: authHeaders(studentCookie) })).json().knownForms
    expect(curriculum.find((form: { id: number }) => form.id === s.foreignOne)).toMatchObject({ belt: { id: s.first, kind: 'optativa' } })

    // Rechazar libera el hueco y el alumno puede pedir otra.
    const rejected = await app.inject({ method: 'DELETE', url: `/api/database/students/${s.student}/electives/${s.freeOwn}`, headers: authHeaders(adminCookie) })
    expect(rejected.json()).toMatchObject({ removed: true, wasPending: true })
    expect((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, s.freeOwn])).rowCount).toBe(0)
    expect((await ask(s.second, s.foreignTwo)).statusCode).toBe(201)

    // La tabla no se puede tocar desde el modo avanzado.
    expect((await app.inject({ url: '/api/database/tables/alumno_forma_optativa/rows', headers: authHeaders(adminCookie) })).statusCode).toBe(403)
  })

  it('shows the «curriculum complete» notice once each time the last missing past-belt elective is accepted', async () => {
    const s = await electiveScenario()
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = ANY($1::bigint[])', [[s.first, s.second, s.current]])
    const studentCookie = await sessionCookie(s.email)
    const adminCookie = await sessionCookie('admin@test.invalid')
    const notice = async () => (await app.inject({ url: '/api/me/curriculum-notice', headers: authHeaders(studentCookie) })).json()
    const ask = (gradeId: number, formId: number) => app.inject({ method: 'POST', url: '/api/me/electives', headers: authHeaders(studentCookie), payload: { gradeId, formId } })
    const approve = (formId: number) => app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives/${formId}/approve`, headers: authHeaders(adminCookie) })

    // Una optativa del cinturón actual no completa nada de los anteriores.
    await app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie), payload: { gradeId: s.current, formId: s.foreignThree } })
    expect(await notice()).toEqual({ complete: false })

    await ask(s.first, s.foreignOne)
    await ask(s.second, s.foreignTwo)
    await approve(s.foreignOne)
    // Aún falta el segundo cinturón: sin aviso.
    expect(await notice()).toEqual({ complete: false })
    await approve(s.foreignTwo)
    expect(await notice()).toEqual({ complete: true })
    expect((await app.inject({ method: 'POST', url: '/api/me/curriculum-notice/acknowledge', headers: authHeaders(studentCookie) })).statusCode).toBe(200)
    // Una vez visto, no vuelve a salir.
    expect(await notice()).toEqual({ complete: false })

    // Si la escuela pide una optativa más en un cinturón superado y el alumno la completa, vuelve a salir.
    await pool.query('UPDATE grados SET formas_optativas = 2 WHERE id_grado = $1', [s.first])
    await ask(s.first, s.freeOwn)
    expect(await notice()).toEqual({ complete: false })
    await approve(s.freeOwn)
    expect(await notice()).toEqual({ complete: true })
  })

  it('lets only the admin set current-belt electives and counts them for exam readiness and the profile', async () => {
    const s = await electiveScenario()
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = $1', [s.current])
    const studentCookie = await sessionCookie(s.email)
    const adminCookie = await sessionCookie('admin@test.invalid')
    const instructorCookie = await sessionCookie('instructor2@test.invalid')
    const ready = async () => (await listExamReadyFor(adminCookie)).some((row: { id_alumno: string }) => row.id_alumno === String(s.student))
    const assign = (formId: number, cookie: string, gradeId = s.current) => app.inject({
      method: 'POST', url: `/api/database/students/${s.student}/electives`, headers: authHeaders(cookie), payload: { gradeId, formId },
    })

    // Obligatoria hecha pero sin optativa: aún no está listo.
    await pool.query('INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE)', [s.student, s.mandatoryCurrent])
    expect(await ready()).toBe(false)

    expect((await assign(s.foreignOne, instructorCookie)).statusCode).toBe(403)
    expect((await assign(s.foreignOne, studentCookie)).statusCode).toBe(403)
    const candidates = (await app.inject({ url: `/api/database/students/${s.student}/electives/candidates?gradeId=${s.current}`, headers: authHeaders(adminCookie) })).json()
    const candidateIds = candidates.map((form: { formId: number }) => form.formId)
    expect(candidateIds).toEqual(expect.arrayContaining([s.freeOwn, s.foreignOne, s.foreignTwo]))
    expect(candidateIds).not.toContain(s.mandatoryFirst)
    expect(candidateIds).not.toContain(s.mandatoryCurrent)
    expect(candidateIds).not.toContain(s.mandatoryNext)
    expect((await assign(s.foreignOne, adminCookie)).statusCode).toBe(201)
    expect((await assign(s.foreignTwo, adminCookie)).statusCode).toBe(409)

    // Aprobada pero sin aprender: no cuenta todavía; al 100 % sí.
    expect(await ready()).toBe(false)
    const profile = (await app.inject({ url: '/api/me/profile', headers: authHeaders(studentCookie) })).json()
    expect(profile.gradeForms).toEqual([
      expect.objectContaining({ id: s.mandatoryCurrent, optional: false, elective: false, known: true }),
      expect.objectContaining({ id: s.foreignOne, optional: true, elective: true, known: false }),
    ])
    const performanceForms = (await app.inject({ url: '/api/performance/forms', headers: authHeaders(studentCookie) })).json()
    expect(performanceForms.find((form: { id: number }) => form.id === s.foreignOne)).toMatchObject({ inCurrentGrade: true, optional: true, elective: true })
    const progress = await app.inject({
      method: 'PUT', url: `/api/me/forms/${s.foreignOne}/progress`, headers: authHeaders(studentCookie), payload: { percent: 100 },
    })
    expect(progress.statusCode).toBe(200)
    expect(await ready()).toBe(true)
    expect((await app.inject({ url: '/api/me/exam', headers: authHeaders(studentCookie) })).json()).toEqual({ nextGrade: `Siguiente ${s.suffix}` })

    // Al subir de grado, la optativa aprobada del cinturón superado queda como sabida.
    await pool.query('UPDATE alumnos SET id_grado = $2 WHERE id_alumno = $1', [s.student, s.next])
    expect((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, s.foreignOne])).rowCount).toBe(1)

    // Quitar una optativa no borra lo aprendido.
    const removed = await app.inject({ method: 'DELETE', url: `/api/database/students/${s.student}/electives/${s.foreignOne}`, headers: authHeaders(adminCookie) })
    expect(removed.json()).toMatchObject({ removed: true, wasPending: false })
    expect((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, s.foreignOne])).rowCount).toBe(1)
  })

  it('lets only the admin exempt a mandatory form of the current belt, asking for one more elective instead', async () => {
    const s = await electiveScenario()
    const adminCookie = await sessionCookie('admin@test.invalid')
    const instructorCookie = await sessionCookie('instructor2@test.invalid')
    const studentCookie = await sessionCookie(s.email)
    const exempt = (payload: object, cookie = adminCookie) => app.inject({
      method: 'POST', url: `/api/database/students/${s.student}/exemptions`, headers: authHeaders(cookie), payload,
    })
    const ready = async () => (await listExamReadyFor(adminCookie)).some((row: { id_alumno: string }) => row.id_alumno === String(s.student))
    const slot = async (gradeId: number) => (await app.inject({ url: '/api/me/electives', headers: authHeaders(studentCookie) })).json()
      .find((row: { gradeId: number }) => row.gradeId === gradeId)

    expect((await exempt({ gradeId: s.current, formId: s.mandatoryCurrent }, instructorCookie)).statusCode).toBe(403)
    expect((await exempt({ gradeId: s.current, formId: s.mandatoryCurrent }, studentCookie)).statusCode).toBe(403)
    // Ni cinturones futuros, ni formas que no son obligatorias de ese cinturón.
    expect((await exempt({ gradeId: s.next, formId: s.mandatoryNext })).statusCode).toBe(409)
    expect((await exempt({ gradeId: s.current, formId: s.freeOwn })).statusCode).toBe(409)
    // Todo o nada: con una sustituta que no vale (obligatoria de otro cinturón) no se exime.
    expect((await exempt({ gradeId: s.current, formId: s.mandatoryCurrent, substituteFormId: s.mandatoryFirst })).statusCode).toBe(409)
    expect(await slot(s.current)).toMatchObject({ required: 0, exemptions: [] })

    // Sin sustituta: queda el hueco a la vista y no está listo para el examen.
    expect((await exempt({ gradeId: s.current, formId: s.mandatoryCurrent })).statusCode).toBe(201)
    expect((await exempt({ gradeId: s.current, formId: s.mandatoryCurrent })).statusCode).toBe(409)
    expect(await slot(s.current)).toMatchObject({ required: 1, electives: [], exemptions: [expect.objectContaining({ formId: s.mandatoryCurrent })] })
    expect(await ready()).toBe(false)
    // La eximida no se le pide ni admite avance.
    const gradeForms = async () => (await app.inject({ url: '/api/me/profile', headers: authHeaders(studentCookie) })).json().gradeForms.map((form: { id: number }) => form.id)
    expect(await gradeForms()).toEqual([])
    const progress = (formId: number) => app.inject({ method: 'PUT', url: `/api/me/forms/${formId}/progress`, headers: authHeaders(studentCookie), payload: { percent: 100 } })
    expect((await progress(s.mandatoryCurrent)).statusCode).toBe(404)
    expect((await app.inject({ method: 'PUT', url: `/api/database/students/${s.student}/forms/${s.mandatoryCurrent}/progress`, headers: authHeaders(instructorCookie), payload: { percent: 50 } })).statusCode).toBe(404)
    const performanceForms = (await app.inject({ url: '/api/performance/forms', headers: authHeaders(studentCookie) })).json()
    expect(performanceForms.find((form: { id: number }) => form.id === s.mandatoryCurrent)).toMatchObject({ inCurrentGrade: false })

    // La sustituta ocupa el hueco (solo uno) y, al 100 %, está listo.
    const assign = (formId: number) => app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie), payload: { gradeId: s.current, formId } })
    expect((await assign(s.foreignOne)).statusCode).toBe(201)
    expect((await assign(s.foreignTwo)).statusCode).toBe(409)
    expect(await ready()).toBe(false)
    expect((await progress(s.foreignOne)).statusCode).toBe(200)
    expect(await ready()).toBe(true)

    // Al subir de cinturón queda sabida la sustituta, no la eximida.
    await pool.query('UPDATE alumnos SET id_grado = $2 WHERE id_alumno = $1', [s.student, s.next])
    const known = (await pool.query<{ id_forma: string }>('SELECT id_forma::text FROM alumno_forma WHERE id_alumno = $1', [s.student])).rows.map((row) => Number(row.id_forma))
    expect(known).toContain(s.foreignOne)
    expect(known).not.toContain(s.mandatoryCurrent)
  })

  it('lets only the admin take out of the curriculum any form added by mistake, except mandatory ones of passed belts', async () => {
    const s = await electiveScenario()
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie(s.email)
    const isKnown = async (formId: number) => Boolean((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, formId])).rowCount)
    const remove = (formId: number, cookie = adminCookie) => app.inject({ method: 'DELETE', url: `/api/database/students/${s.student}/known-forms/${formId}`, headers: authHeaders(cookie) })
    const add = (...formIds: number[]) => app.inject({ method: 'POST', url: `/api/database/students/${s.student}/known-forms`, headers: authHeaders(adminCookie), payload: { formIds, learnedOn: '2026-01-10' } })
    const assign = (gradeId: number, formId: number) => app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie), payload: { gradeId, formId } })
    const slot = async (gradeId: number) => (await app.inject({ url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie) })).json()
      .find((row: { gradeId: number }) => row.gradeId === gradeId)

    // Sueltas, del cinturón actual o de uno que aún no tiene: se quitan sin más.
    expect((await add(s.freeOwn, s.mandatoryCurrent, s.mandatoryNext)).statusCode).toBe(200)
    expect((await remove(s.freeOwn, studentCookie)).statusCode).toBe(403)
    expect((await remove(s.freeOwn, await sessionCookie('instructor2@test.invalid'))).statusCode).toBe(403)
    for (const formId of [s.freeOwn, s.mandatoryCurrent, s.mandatoryNext]) {
      expect((await remove(formId)).json()).toEqual({ formId, removed: true, freedGradeId: null })
      expect(await isKnown(formId)).toBe(false)
    }
    expect((await remove(s.freeOwn)).statusCode).toBe(404)

    // La optativa de un cinturón superado libera su hueco y retira el aviso de currículum completo sin ver.
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = ANY($1::bigint[])', [[s.first, s.current]])
    expect((await assign(s.first, s.foreignOne)).statusCode).toBe(201)
    const notice = async () => (await app.inject({ url: '/api/me/curriculum-notice', headers: authHeaders(studentCookie) })).json()
    expect(await notice()).toEqual({ complete: true })
    expect((await remove(s.foreignOne)).json()).toEqual({ formId: s.foreignOne, removed: true, freedGradeId: s.first })
    expect(await isKnown(s.foreignOne)).toBe(false)
    expect((await slot(s.first)).electives).toEqual([])
    expect(await notice()).toEqual({ complete: false })

    // La del cinturón actual sigue siendo su optativa, pendiente de aprender.
    expect((await assign(s.current, s.foreignTwo)).statusCode).toBe(201)
    await add(s.foreignTwo)
    expect((await remove(s.foreignTwo)).statusCode).toBe(200)
    expect((await slot(s.current)).electives).toEqual([expect.objectContaining({ formId: s.foreignTwo, known: false })])

    // La obligatoria de un cinturón superado solo sale eximiéndole.
    expect((await remove(s.mandatoryFirst)).statusCode).toBe(409)
    expect(await isKnown(s.mandatoryFirst)).toBe(true)
    // Al subir de cinturón, lo quitado por error del actual vuelve a constar como sabido.
    await pool.query('UPDATE alumnos SET id_grado = $2 WHERE id_alumno = $1', [s.student, s.next])
    expect(await isKnown(s.mandatoryCurrent)).toBe(true)
  })

  it('exempts a mandatory form of a passed belt, with its substitute at once or as a gap the student can request', async () => {
    const s = await electiveScenario()
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie(s.email)
    const isKnown = async (formId: number) => Boolean((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, formId])).rowCount)
    const exempt = (payload: object) => app.inject({ method: 'POST', url: `/api/database/students/${s.student}/exemptions`, headers: authHeaders(adminCookie), payload })
    const firstSlot = async () => (await app.inject({ url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie) })).json()
      .find((row: { gradeId: number }) => row.gradeId === s.first)

    // Al entrar con un cinturón alto se dio por sabida; en realidad se omitió.
    expect(await isKnown(s.mandatoryFirst)).toBe(true)
    expect((await exempt({ gradeId: s.first, formId: s.mandatoryFirst, substituteFormId: s.foreignOne })).statusCode).toBe(201)
    expect(await isKnown(s.mandatoryFirst)).toBe(false)
    expect(await isKnown(s.foreignOne)).toBe(true)
    expect(await firstSlot()).toMatchObject({ required: 1, exemptions: [{ formId: s.mandatoryFirst }], electives: [{ formId: s.foreignOne, status: 'APROBADA' }] })

    // Registrarla otra vez como sabida levanta la exención.
    const known = await app.inject({ method: 'POST', url: `/api/database/students/${s.student}/known-forms`, headers: authHeaders(adminCookie), payload: { formIds: [s.mandatoryFirst], learnedOn: '2020-01-01' } })
    expect(known.statusCode).toBe(200)
    expect(await firstSlot()).toMatchObject({ required: 0, exemptions: [] })

    // Con el hueco abierto, el alumno puede pedir la sustituta; al aceptarla, su currículum queda completo.
    await app.inject({ method: 'DELETE', url: `/api/database/students/${s.student}/electives/${s.foreignOne}`, headers: authHeaders(adminCookie) })
    expect((await exempt({ gradeId: s.first, formId: s.mandatoryFirst })).statusCode).toBe(201)
    const request = await app.inject({ method: 'POST', url: '/api/me/electives', headers: authHeaders(studentCookie), payload: { gradeId: s.first, formId: s.foreignTwo } })
    expect(request.statusCode).toBe(201)
    const notice = async () => (await app.inject({ url: '/api/me/curriculum-notice', headers: authHeaders(studentCookie) })).json()
    expect(await notice()).toEqual({ complete: false })
    expect((await app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives/${s.foreignTwo}/approve`, headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    expect(await isKnown(s.foreignTwo)).toBe(true)
    expect(await notice()).toEqual({ complete: true })
  })

  it('does not treat a form removed from the known ones as an exemption', async () => {
    const s = await electiveScenario()
    const adminCookie = await sessionCookie('admin@test.invalid')
    const ready = async () => (await listExamReadyFor(adminCookie)).some((row: { id_alumno: string }) => row.id_alumno === String(s.student))
    await pool.query('INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE)', [s.student, s.mandatoryCurrent])
    expect(await ready()).toBe(true)
    expect((await app.inject({ method: 'DELETE', url: `/api/database/tables/alumno_forma/rows/${s.student},${s.mandatoryCurrent}`, headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    expect(await ready()).toBe(false)
    const slots = (await app.inject({ url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie) })).json()
    expect(slots.every((slot: { required: number; exemptions: unknown[] }) => slot.required === 0 && slot.exemptions.length === 0)).toBe(true)
  })

  it('never exceeds the number of electives of a belt with simultaneous requests', async () => {
    const s = await electiveScenario()
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = $1', [s.first])
    const studentCookie = await sessionCookie(s.email)
    const results = await Promise.all([s.foreignOne, s.foreignTwo, s.foreignThree].map((formId) => app.inject({
      method: 'POST', url: '/api/me/electives', headers: authHeaders(studentCookie), payload: { gradeId: s.first, formId },
    })))
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409, 409])
    expect((await pool.query('SELECT count(*)::int AS n FROM alumno_forma_optativa WHERE id_alumno = $1', [s.student])).rows[0].n).toBe(1)
  })
})

describe('electives when the belt, the style or the curriculum change', () => {
  it('ignores requests that are no longer valid and lets the form be used in the new style', async () => {
    const s = await electiveScenario()
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie(s.email)
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = $1', [s.first])
    const other = Number((await pool.query<{ id: string }>('INSERT INTO estilos (nombre) VALUES ($1) RETURNING id_estilo::text AS id', [`Estilo nuevo ${s.suffix}`])).rows[0]!.id)
    const [lower, upper] = (await pool.query<{ id: string }>("INSERT INTO grados (nombre, orden_grado, color_cinturon, id_estilo, formas_optativas) VALUES ($1, 1, 'Blanco', $3, 1), ($2, 4, 'Verde', $3, 0) RETURNING id_grado::text AS id", [`Nuevo uno ${s.suffix}`, `Nuevo cuatro ${s.suffix}`, other])).rows.map((row) => Number(row.id)) as [number, number]
    const update = (payload: object) => app.inject({ method: 'PUT', url: `/api/database/tables/alumnos/rows/${s.student}`, headers: authHeaders(adminCookie), payload })
    const waiting = async () => (await app.inject({ url: '/api/database/electives/pending', headers: authHeaders(adminCookie) })).json().some((row: { studentId: number }) => row.studentId === s.student)
    const approve = () => app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives/${s.foreignOne}/approve`, headers: authHeaders(adminCookie) })
    const isKnown = async (formId: number) => Boolean((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, formId])).rowCount)

    expect((await app.inject({ method: 'POST', url: '/api/me/electives', headers: authHeaders(studentCookie), payload: { gradeId: s.first, formId: s.foreignOne } })).statusCode).toBe(201)
    expect(await waiting()).toBe(true)
    // No wushu o de baja: no espera nada del admin. Al volver, sigue ahí.
    await update({ es_wushu: false })
    expect(await waiting()).toBe(false)
    await update({ es_wushu: true })
    expect(await waiting()).toBe(true)

    // En otro estilo, la petición del anterior ni sale ni se puede aceptar.
    expect((await update({ id_estilo_principal: other, id_grado: upper })).statusCode).toBe(200)
    expect(await waiting()).toBe(false)
    expect((await approve()).statusCode).toBe(404)
    expect(await isKnown(s.foreignOne)).toBe(false)
    // Y la forma se puede elegir en un cinturón de su estilo nuevo.
    const candidates = (await app.inject({ url: `/api/database/students/${s.student}/electives/candidates?gradeId=${lower}`, headers: authHeaders(adminCookie) })).json()
    expect(candidates.map((row: { formId: number }) => row.formId)).toContain(s.foreignOne)
    expect((await app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie), payload: { gradeId: lower, formId: s.foreignOne } })).statusCode).toBe(201)
    expect(await isKnown(s.foreignOne)).toBe(true)
  })

  it('does not count a form twice when it becomes mandatory in the belt where it was an elective', async () => {
    const s = await electiveScenario()
    const adminCookie = await sessionCookie('admin@test.invalid')
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = $1', [s.current])
    const assign = (formId: number) => app.inject({ method: 'POST', url: `/api/database/students/${s.student}/electives`, headers: authHeaders(adminCookie), payload: { gradeId: s.current, formId } })
    const ready = async () => (await listExamReadyFor(adminCookie)).some((row: { id_alumno: string }) => row.id_alumno === String(s.student))
    const row = `/api/database/tables/grado_forma/rows`
    expect((await assign(s.foreignOne)).statusCode).toBe(201)
    await pool.query('INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE), ($1, $3, CURRENT_DATE)', [s.student, s.foreignOne, s.mandatoryCurrent])
    expect(await ready()).toBe(true)

    // Un cinturón ya no admite opcionales. Al hacerla obligatoria deja de ser su optativa y queda el hueco.
    expect((await app.inject({ method: 'POST', url: row, headers: authHeaders(adminCookie), payload: { id_grado: s.current, id_forma: s.foreignOne, es_opcional: true } })).statusCode).toBe(400)
    expect(await ready()).toBe(true)
    expect((await app.inject({ method: 'POST', url: row, headers: authHeaders(adminCookie), payload: { id_grado: s.current, id_forma: s.foreignOne, es_opcional: false } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'PUT', url: `${row}/${s.current},${s.foreignOne}`, headers: authHeaders(adminCookie), payload: { es_opcional: true } })).statusCode).toBe(400)
    expect(await ready()).toBe(false)
    expect((await assign(s.foreignTwo)).statusCode).toBe(201)
    expect(await ready()).toBe(false)
    await pool.query('INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE)', [s.student, s.foreignTwo])
    expect(await ready()).toBe(true)
  })

  it('records as known, on promotion, a mandatory form that was removed and learnt again', async () => {
    const s = await electiveScenario()
    const adminCookie = await sessionCookie('admin@test.invalid')
    const known = async () => Boolean((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [s.student, s.mandatoryCurrent])).rowCount)
    await pool.query('INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE)', [s.student, s.mandatoryCurrent])
    expect((await app.inject({ method: 'DELETE', url: `/api/database/tables/alumno_forma/rows/${s.student},${s.mandatoryCurrent}`, headers: authHeaders(adminCookie) })).statusCode).toBe(200)
    await pool.query('INSERT INTO alumno_forma_progreso (id_alumno, id_forma, porcentaje) VALUES ($1, $2, 100)', [s.student, s.mandatoryCurrent])
    expect((await app.inject({ method: 'PUT', url: `/api/database/tables/alumnos/rows/${s.student}`, headers: authHeaders(adminCookie), payload: { id_grado: s.next } })).statusCode).toBe(200)
    expect(await known()).toBe(true)
  })
})

describe('optional forms: any form, at any time, without a belt', () => {
  async function optionalScenario() {
    const s = await electiveScenario()
    const [admin, instructor, student] = await Promise.all([sessionCookie('admin@test.invalid'), sessionCookie('instructor2@test.invalid'), sessionCookie(s.email)])
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: object) => app.inject({ method, url, headers: authHeaders(cookie), ...(payload ? { payload } : {}) })
    const base = `/api/database/students/${s.student}`
    const add = (formIds: number[], cookie = admin) => call('POST', `${base}/learning-forms`, cookie, { formIds })
    const mark = (formId: number, percent: number) => call('PUT', `/api/me/forms/${formId}/progress`, student, { percent })
    const profile = async () => (await call('GET', '/api/me/profile', student)).json() as { grade: unknown; gradeForms: { id: number; optional: boolean; elective: boolean; learning: { percent: number } | null }[]; knownForms: { id: number; belt: unknown }[] }
    const mine = async (formId: number) => (await profile()).gradeForms.find((form) => form.id === formId)
    return { ...s, admin, instructor, studentCookie: student, call, base, add, mark, profile, mine }
  }

  it('only the admin adds or removes them; the student and the instructor move the percentage', async () => {
    const s = await optionalScenario()
    expect((await s.add([s.foreignOne], s.studentCookie)).statusCode).toBe(403)
    expect((await s.add([s.foreignOne], s.instructor)).statusCode).toBe(403)
    expect((await s.mark(s.foreignOne, 20)).statusCode).toBe(404)
    expect((await s.add([])).statusCode).toBe(400)
    expect((await s.add([999_999_999])).statusCode).toBe(404)

    // La que ya le pide su cinturón y la que ya sabe se dejan como están; repetir no pierde el avance.
    expect((await s.add([s.foreignOne, s.mandatoryCurrent, s.mandatoryFirst])).json()).toEqual({ added: [String(s.foreignOne)] })
    expect(await s.mine(s.foreignOne)).toMatchObject({ optional: true, elective: false, known: false, learning: { percent: 0 } })
    expect((await s.mine(s.mandatoryCurrent))).toMatchObject({ optional: false, learning: null })
    expect((await s.mark(s.foreignOne, 40)).json()).toMatchObject({ formId: s.foreignOne, percent: 40 })
    expect((await s.add([s.foreignOne])).json()).toEqual({ added: [] })
    expect((await s.call('PUT', `${s.base}/forms/${s.foreignOne}/progress`, s.instructor, { percent: 55 })).json()).toMatchObject({ percent: 55 })
    expect((await s.mark(s.mandatoryCurrent, 10)).statusCode).toBe(200)
    const listed = (await s.call('GET', `${s.base}/learning-forms`, s.instructor)).json() as { id_forma: string; opcional: boolean; porcentaje: number }[]
    expect(listed.map((row) => [Number(row.id_forma), row.opcional, row.porcentaje]).sort()).toEqual([[s.foreignOne, true, 55], [s.mandatoryCurrent, false, 10]].sort())
    const practice = (await s.call('GET', '/api/performance/forms', s.studentCookie)).json() as { id: number }[]
    expect(practice.find((form) => form.id === s.foreignOne)).toMatchObject({ inCurrentGrade: true, optional: true, elective: false })

    const stopped = await s.call('DELETE', `/api/me/forms/${s.foreignOne}/progress`, s.studentCookie)
    expect(stopped.statusCode).toBe(409)
    expect((await s.call('DELETE', `${s.base}/learning-forms/${s.foreignOne}`, s.instructor)).statusCode).toBe(403)
    expect((await s.call('DELETE', `${s.base}/learning-forms/${s.mandatoryCurrent}`, s.admin)).statusCode).toBe(404)
    expect((await s.call('DELETE', `${s.base}/learning-forms/${s.foreignOne}`, s.admin)).statusCode).toBe(200)
    expect(await s.mine(s.foreignOne)).toBeUndefined()
    expect((await s.mark(s.foreignOne, 60)).statusCode).toBe(404)
  })

  it('follow the student to the next belt, count for no exam, and end up in the curriculum without a belt', async () => {
    const s = await optionalScenario()
    const ready = async () => (await listExamReadyFor(s.admin)).some((row: { id_alumno: string }) => row.id_alumno === String(s.student))
    await s.add([s.foreignOne, s.mandatoryNext])
    await s.mark(s.foreignOne, 30)
    await s.mark(s.mandatoryNext, 70)
    expect(await ready()).toBe(false)
    await s.mark(s.mandatoryCurrent, 100)
    expect(await ready()).toBe(true)

    expect((await s.call('PUT', `/api/database/tables/alumnos/rows/${s.student}`, s.admin, { id_grado: s.next })).statusCode).toBe(200)
    expect(await s.mine(s.foreignOne)).toMatchObject({ optional: true, learning: { percent: 30 } })
    // La que pide el cinturón nuevo pasa a obligatoria con lo que llevaba.
    expect(await s.mine(s.mandatoryNext)).toMatchObject({ optional: false, learning: { percent: 70 } })

    expect((await s.call('POST', `${s.base}/known-forms`, s.admin, { formIds: [s.foreignOne], learnedOn: '2026-12-26' })).statusCode).toBe(200)
    expect(await s.mine(s.foreignOne)).toBeUndefined()
    expect((await s.profile()).knownForms.find((form) => form.id === s.foreignOne)).toMatchObject({ belt: null })
    expect((await s.mark(s.foreignOne, 10)).statusCode).toBe(409)
  })

  it('also work without a belt, and an exemption or an elective put back leaves nothing behind', async () => {
    const s = await optionalScenario()
    await pool.query('UPDATE grados SET formas_optativas = 1 WHERE id_grado = $1', [s.current])
    await s.mark(s.mandatoryCurrent, 50)
    expect((await s.call('POST', `${s.base}/exemptions`, s.admin, { gradeId: s.current, formId: s.mandatoryCurrent, substituteFormId: null })).statusCode).toBeLessThan(300)
    expect(await s.mine(s.mandatoryCurrent)).toBeUndefined()

    // Una optativa sin empezar que se quita desaparece; empezada, sigue como opcional.
    const elective = (formId: number, method: 'POST' | 'DELETE') => method === 'POST'
      ? s.call('POST', `${s.base}/electives`, s.admin, { gradeId: s.current, formId })
      : s.call('DELETE', `${s.base}/electives/${formId}`, s.admin)
    for (const [percent, left] of [[0, undefined], [45, { optional: true, elective: false, learning: { percent: 45 } }]] as const) {
      expect((await elective(s.foreignTwo, 'POST')).statusCode).toBe(201)
      await s.mark(s.foreignTwo, percent)
      expect(await s.mine(s.foreignTwo)).toMatchObject({ elective: true })
      expect((await elective(s.foreignTwo, 'DELETE')).statusCode).toBe(200)
      if (left) expect(await s.mine(s.foreignTwo)).toMatchObject(left)
      else expect(await s.mine(s.foreignTwo)).toBeUndefined()
    }

    await pool.query('UPDATE alumnos SET id_grado = NULL WHERE id_alumno = $1', [s.student])
    expect((await s.add([s.foreignThree])).json().added).toEqual([String(s.foreignThree)])
    expect((await s.mark(s.foreignThree, 80)).statusCode).toBe(200)
    expect((await s.profile()).grade).toBeNull()
    expect(await s.mine(s.foreignThree)).toMatchObject({ optional: true, learning: { percent: 80 } })
  })
})

describe('wushu and non-wushu users', () => {
  it('starts a new account as wushu only with a belt or a style, with or without belts, unless the type is given', async () => {
    const suffix = randomUUID().slice(0, 8)
    const adminCookie = await sessionCookie('admin@test.invalid')
    const newStyle = async (name: string) => Number((await pool.query<{ id_estilo: number }>('INSERT INTO estilos (nombre) VALUES ($1) RETURNING id_estilo', [`${name} ${suffix}`])).rows[0]!.id_estilo)
    const withBelts = await newStyle('Con cinturones')
    const withoutBelts = await newStyle('Sin cinturones')
    const grade = Number((await pool.query<{ id_grado: number }>("INSERT INTO grados (nombre, orden_grado, color_cinturon, id_estilo) VALUES ($1, 1, 'Blanco', $2) RETURNING id_grado", [`Alta ${suffix}`, withBelts])).rows[0]!.id_grado)
    let n = 0
    const create = async (data: object) => {
      const response = await app.inject({
        method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(adminCookie),
        payload: { nombre: `Alta ${suffix} ${++n}`, correo_electronico: `alta-${suffix}-${n}@test.invalid`, fecha_ingreso: '2026-12-26', password_hash: 'test-password-123', ...data },
      })
      expect(response.statusCode, response.body).toBeLessThan(300)
      return response.json().es_wushu
    }
    expect(await create({})).toBe(false)
    expect(await create({ id_estilo_principal: null, id_grado: null })).toBe(false)
    expect(await create({ id_estilo_principal: withoutBelts })).toBe(true)
    expect(await create({ id_estilo_principal: withBelts })).toBe(true)
    expect(await create({ id_estilo_principal: withBelts, id_grado: grade })).toBe(true)
    // Si se indica, manda lo indicado.
    expect(await create({ es_wushu: true })).toBe(true)
    expect(await create({ id_estilo_principal: withBelts, id_grado: grade, es_wushu: false })).toBe(false)
  })

  it('hides the martial curriculum from non-wushu users without deleting it', async () => {
    const suffix = randomUUID().slice(0, 8)
    const style = Number((await pool.query<{ id_estilo: number }>('INSERT INTO estilos (nombre) VALUES ($1) RETURNING id_estilo', [`Estilo tipo ${suffix}`])).rows[0]!.id_estilo)
    const [current] = (await pool.query<{ id_grado: number }>(`
      INSERT INTO grados (nombre, orden_grado, color_cinturon, id_estilo, formas_optativas)
      VALUES ($1, 1, 'Blanco', $3, 0), ($2, 2, 'Amarillo', $3, 0) RETURNING id_grado
    `, [`Tipo actual ${suffix}`, `Tipo siguiente ${suffix}`, style])).rows.map((row) => Number(row.id_grado)) as [number, number]
    const form = Number((await pool.query<{ id_forma: number }>('INSERT INTO formas (id_estilo, nombre) VALUES ($1, $2) RETURNING id_forma', [style, `Forma tipo ${suffix}`])).rows[0]!.id_forma)
    await pool.query('INSERT INTO grado_forma (id_grado, id_forma, es_opcional) VALUES ($1, $2, FALSE)', [current, form])
    const email = `tipo-${suffix}@test.invalid`
    const passwordHash = await bcrypt.hash('test-password-123', 4)
    const student = Number((await pool.query<{ id_alumno: number }>(`
      INSERT INTO alumnos (fecha_ingreso, activo, id_grado, id_estilo_principal, correo_electronico, password_hash, nombre)
      VALUES (CURRENT_DATE, TRUE, $1, $2, $3, $4, $5) RETURNING id_alumno
    `, [current, style, email, passwordHash, `Alumno tipo ${suffix}`])).rows[0]!.id_alumno)
    await pool.query('INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida) VALUES ($1, $2, CURRENT_DATE)', [student, form])
    await pool.query("INSERT INTO avisos_ascenso (id_alumno, grado_anterior, grado_nuevo, orden_anterior, orden_nuevo) VALUES ($1, 'Antes', 'Después', 0, 1)", [student])

    // Con cinturón entra como wushu.
    expect((await pool.query('SELECT es_wushu FROM alumnos WHERE id_alumno = $1', [student])).rows[0].es_wushu).toBe(true)
    const studentCookie = await sessionCookie(email)
    const adminCookie = await sessionCookie('admin@test.invalid')
    const profile = async () => (await app.inject({ url: '/api/me/profile', headers: authHeaders(studentCookie) })).json()
    const isReady = async () => (await listExamReadyFor(adminCookie)).some((row: { id_alumno: string }) => row.id_alumno === String(student))
    const setWushu = (value: boolean) => app.inject({
      method: 'PUT', url: `/api/database/tables/alumnos/rows/${student}`, headers: authHeaders(adminCookie), payload: { es_wushu: value },
    })
    expect(await profile()).toMatchObject({ student: { wushu: true }, grade: { id: current }, knownForms: [expect.objectContaining({ id: form })] })
    expect(await isReady()).toBe(true)
    expect((await app.inject({ url: '/api/me/promotions', headers: authHeaders(studentCookie) })).json()).toHaveLength(1)

    // El alumno no puede cambiarse el tipo; el admin sí.
    expect((await app.inject({
      method: 'PUT', url: `/api/database/tables/alumnos/rows/${student}`, headers: authHeaders(studentCookie), payload: { es_wushu: false },
    })).statusCode).toBe(403)
    expect((await setWushu(false)).statusCode).toBe(200)

    // No wushu: sin cinturón, formas, avisos de examen ni de ascenso, ni avance u optativas.
    expect(await profile()).toMatchObject({ student: { wushu: false }, grade: null, knownForms: [], gradeForms: [] })
    expect(await isReady()).toBe(false)
    expect((await app.inject({ url: '/api/me/exam', headers: authHeaders(studentCookie) })).json()).toEqual({ nextGrade: null })
    expect((await app.inject({ url: '/api/me/promotions', headers: authHeaders(studentCookie) })).json()).toEqual([])
    expect((await app.inject({ url: '/api/performance/forms', headers: authHeaders(studentCookie) })).json()).toEqual([])
    const hidden = await app.inject({ url: '/api/me/electives', headers: authHeaders(studentCookie) })
    expect(hidden.statusCode).toBe(403)
    // El tipo no se nombra al usuario.
    expect(hidden.json().message).not.toMatch(/wushu/iu)
    expect((await app.inject({ url: `/api/me/electives/candidates?gradeId=${current}`, headers: authHeaders(studentCookie) })).statusCode).toBe(403)
    expect((await app.inject({
      method: 'POST', url: '/api/me/electives', headers: authHeaders(studentCookie), payload: { gradeId: current, formId: form },
    })).statusCode).toBe(403)
    expect((await app.inject({
      method: 'PUT', url: `/api/me/forms/${form}/progress`, headers: authHeaders(studentCookie), payload: { percent: 10 },
    })).statusCode).toBe(403)

    // Nada se ha borrado: al volver a ser wushu, reaparece tal cual.
    expect((await pool.query('SELECT 1 FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [student, form])).rowCount).toBe(1)
    expect((await setWushu(true)).statusCode).toBe(200)
    expect(await profile()).toMatchObject({ student: { wushu: true }, grade: { id: current }, knownForms: [expect.objectContaining({ id: form })] })
    expect(await isReady()).toBe(true)
  })

  it('lets instructors inherit the type from their own account', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const instructorCookie = await sessionCookie('instructor2@test.invalid')
    await app.inject({
      method: 'PUT', url: `/api/database/tables/alumnos/rows/${ids.secondInstructorStudent}`, headers: authHeaders(adminCookie), payload: { es_wushu: false },
    })
    const profile = (await app.inject({ url: '/api/me/profile', headers: authHeaders(instructorCookie) })).json()
    expect(profile).toMatchObject({ student: { wushu: false }, grade: null, instructor: expect.objectContaining({ id: ids.secondInstructor }) })
    // Sigue siendo instructor: puede consultar las fichas de los alumnos como siempre, pero el tipo
    // wushu / no wushu es solo para el admin y no le llega.
    expect((await app.inject({ url: `/api/database/students/${ids.student}/known-forms`, headers: authHeaders(instructorCookie) })).statusCode).toBe(200)
    const students = (await app.inject({ url: '/api/database/tables/alumnos/rows', headers: authHeaders(instructorCookie) })).json()
    expect(students.length).toBeGreaterThan(0)
    expect(students.some((row: Record<string, unknown>) => 'es_wushu' in row)).toBe(false)
    const adminStudents = (await app.inject({ url: '/api/database/tables/alumnos/rows', headers: authHeaders(adminCookie) })).json()
    expect(adminStudents.every((row: Record<string, unknown>) => typeof row.es_wushu === 'boolean')).toBe(true)
    await pool.query('UPDATE alumnos SET es_wushu = TRUE WHERE id_alumno = $1', [ids.secondInstructorStudent])
  })
})

describe('course visibility by user type', () => {
  it('shows restricted classes as title and time only, except to the admin and the instructor who teaches them', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie('student@test.invalid')
    const teacherCookie = await sessionCookie('instructor@test.invalid')
    const otherInstructorCookie = await sessionCookie('instructor2@test.invalid')
    const setWushu = (studentId: number, value: boolean) => pool.query('UPDATE alumnos SET es_wushu = $2 WHERE id_alumno = $1', [studentId, value])

    // Solo el admin crea y cambia la visibilidad; por defecto, «Todos».
    const plain = await app.inject({ method: 'POST', url: '/api/calendar/courses', headers: authHeaders(adminCookie), payload: { nombre: `Curso abierto ${randomUUID().slice(0, 6)}`, tema: 'Kung fu', tipo_curso: 'HABITUAL' } })
    expect(plain.json()).toMatchObject({ visibilidad: 'TODOS' })
    const created = await app.inject({ method: 'POST', url: '/api/calendar/courses', headers: authHeaders(adminCookie), payload: { nombre: `Solo wushu ${randomUUID().slice(0, 6)}`, tema: 'Shaolin', tipo_curso: 'HABITUAL', visibilidad: 'WUSHU' } })
    expect(created.statusCode).toBe(201)
    const courseId = Number(created.json().id_curso)
    expect((await app.inject({ method: 'PATCH', url: `/api/calendar/courses/${courseId}`, headers: authHeaders(teacherCookie), payload: { visibilidad: 'TODOS' } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'PATCH', url: `/api/calendar/courses/${courseId}`, headers: authHeaders(adminCookie), payload: { visibilidad: 'OTRA' } })).statusCode).toBe(400)
    // Solo el admin recibe la visibilidad de los cursos.
    const courseFor = async (cookie: string) => (await app.inject({ url: '/api/calendar/courses', headers: authHeaders(cookie) })).json().find((course: { id_curso: string }) => Number(course.id_curso) === courseId)
    expect(await courseFor(adminCookie)).toMatchObject({ visibilidad: 'WUSHU' })
    expect(await courseFor(studentCookie)).not.toHaveProperty('visibilidad')

    const event = await app.inject({
      method: 'POST', url: '/api/calendar/events', headers: authHeaders(adminCookie),
      payload: { courseId, instructorId: ids.instructor, roomId: ids.primaryRoom, startAt: '2093-03-10T18:00', endAt: '2093-03-10T19:30', description: 'Detalle reservado' },
    })
    expect(event.statusCode).toBe(201)
    const eventId = Number(event.json().id_curso_agendado)
    await pool.query("UPDATE cursos_agendados SET estado_instructor = 'ACEPTADO' WHERE id_curso_agendado = $1", [eventId])
    const seen = async (cookie: string) => (await app.inject({ url: '/api/calendar/events?from=2093-03-10T00:00&to=2093-03-11T00:00', headers: authHeaders(cookie) }))
      .json().find((row: { id_curso_agendado: string }) => Number(row.id_curso_agendado) === eventId)
    const full = { restringida: false, instructor_nombre: 'Instructor test', sala_nombre: 'Sala Principal', descripcion: 'Detalle reservado' }
    const restricted = { restringida: true, instructor_nombre: null, id_instructor: null, sala_nombre: null, descripcion: null, asistentes: null, fecha_hora: '2093-03-10T18:00:00', fecha_hora_fin: '2093-03-10T19:30:00' }

    try {
      // Wushu: completa, y sin saber la visibilidad.
      expect(await seen(studentCookie)).toMatchObject(full)
      expect(await seen(studentCookie)).not.toHaveProperty('visibilidad')
      expect(await seen(adminCookie)).toMatchObject({ ...full, visibilidad: 'WUSHU' })

      // Alumno no wushu: aparece, pero solo con el título y la hora. El tipo no filtra a los instructores.
      await setWushu(ids.student, false)
      await setWushu(ids.secondInstructorStudent, false)
      expect(await seen(studentCookie)).toMatchObject(restricted)
      expect((await seen(studentCookie)).curso_nombre).toBe(created.json().nombre)
      expect((await app.inject({ url: `/api/calendar/events/${eventId}/participants`, headers: authHeaders(studentCookie) })).statusCode).toBe(403)
      expect(await seen(otherInstructorCookie)).toMatchObject(full)
      expect(await seen(otherInstructorCookie)).not.toHaveProperty('visibilidad')
      expect((await app.inject({ url: `/api/calendar/events/${eventId}/participants`, headers: authHeaders(otherInstructorCookie) })).statusCode).toBe(200)
      // Tampoco se puede apuntar.
      const join = await app.inject({ method: 'POST', url: `/api/calendar/events/${eventId}/participation`, headers: authHeaders(studentCookie), payload: { scope: 'occurrence', role: 'ALUMNO' } })
      expect(join.statusCode).toBe(403)
      expect(join.json().message).not.toMatch(/wushu/iu)
      // El instructor que la da la ve completa aunque no sea de ese tipo.
      await setWushu(ids.instructorStudent, false)
      expect(await seen(teacherCookie)).toMatchObject(full)

      // «Nadie»: título y hora para todos menos el admin y el instructor de la clase.
      await setWushu(ids.student, true)
      await app.inject({ method: 'PATCH', url: `/api/calendar/courses/${courseId}`, headers: authHeaders(adminCookie), payload: { visibilidad: 'NADIE' } })
      expect(await seen(studentCookie)).toMatchObject(restricted)
      expect(await seen(otherInstructorCookie)).toMatchObject(restricted)
      expect((await app.inject({ url: `/api/calendar/events/${eventId}/participants`, headers: authHeaders(otherInstructorCookie) })).statusCode).toBe(403)
      const instructorJoin = await app.inject({ method: 'POST', url: `/api/calendar/events/${eventId}/participation`, headers: authHeaders(otherInstructorCookie), payload: { scope: 'occurrence', role: 'ALUMNO' } })
      expect(instructorJoin.statusCode).toBe(403)
      expect(await seen(teacherCookie)).toMatchObject(full)
      expect(await seen(adminCookie)).toMatchObject({ ...full, visibilidad: 'NADIE' })
      // En Datos, el instructor tampoco ve el detalle ni la visibilidad.
      const rows = (await app.inject({ url: '/api/database/tables/cursos_agendados/rows?limit=500', headers: authHeaders(otherInstructorCookie) })).json()
      expect(rows.find((row: { id_curso_agendado: string }) => Number(row.id_curso_agendado) === eventId)).toMatchObject({ id_instructor: null, id_sala: null, descripcion: null })
      const courses = (await app.inject({ url: '/api/database/tables/cursos/rows', headers: authHeaders(otherInstructorCookie) })).json()
      expect(courses.some((row: Record<string, unknown>) => 'visibilidad' in row)).toBe(false)

      // «Solo no wushu»: al revés.
      await app.inject({ method: 'PATCH', url: `/api/calendar/courses/${courseId}`, headers: authHeaders(adminCookie), payload: { visibilidad: 'NO_WUSHU' } })
      expect(await seen(studentCookie)).toMatchObject(restricted)
      expect(await seen(otherInstructorCookie)).toMatchObject(full)
    } finally {
      await setWushu(ids.student, true)
      await setWushu(ids.secondInstructorStudent, true)
      await setWushu(ids.instructorStudent, true)
      await pool.query('DELETE FROM cursos_agendados WHERE id_curso_agendado = $1', [eventId])
    }
  })
})

describe('students who can no longer see a class', () => {
  it('leave its future classes and series when the course or their own type changes, and free the seat', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie('student@test.invalid')
    const otherInstructorCookie = await sessionCookie('instructor2@test.invalid')
    const course = Number((await app.inject({ method: 'POST', url: '/api/calendar/courses', headers: authHeaders(adminCookie), payload: { nombre: `Se restringe ${randomUUID().slice(0, 6)}`, tema: 'Tema reservado', descripcion: 'Texto reservado', tipo_curso: 'HABITUAL' } })).json().id_curso)
    const rule = Number((await pool.query<{ id: string }>(`
      INSERT INTO horarios_recurrentes (id_curso, id_instructor, id_sala, dia_semana, hora_inicio, hora_fin, fecha_inicio, limite_participantes)
      VALUES ($1, $2, $3, 2, '06:00', '06:45', DATE '2095-03-01', 1) RETURNING id_horario_recurrente::text AS id
    `, [course, ids.instructor, ids.secondRoom])).rows[0]!.id)
    const range = '/api/calendar/events?from=2095-03-01T00:00&to=2095-03-31T00:00'
    const classes = async (cookie: string) => (await app.inject({ url: range, headers: authHeaders(cookie) })).json().filter((row: { id_curso: string }) => Number(row.id_curso) === course)
    const enrolled = async () => (await pool.query<{ series: number; clases: number }>(`
      SELECT (SELECT count(*)::int FROM participaciones_serie WHERE id_horario_recurrente = $1) AS series,
             (SELECT count(*)::int FROM participaciones_evento pe JOIN cursos_agendados ca USING (id_curso_agendado) WHERE ca.id_horario_recurrente = $1) AS clases
    `, [rule])).rows[0]!
    const show = (visibilidad: string) => app.inject({ method: 'PATCH', url: `/api/calendar/courses/${course}`, headers: authHeaders(adminCookie), payload: { visibilidad } })
    const setType = (value: boolean) => app.inject({ method: 'PUT', url: `/api/database/tables/alumnos/rows/${ids.student}`, headers: authHeaders(adminCookie), payload: { es_wushu: value } })
    const joinAll = async () => {
      const [first] = await classes(studentCookie)
      const joined = await app.inject({ method: 'POST', url: `/api/calendar/events/${first.id_curso_agendado}/participation`, headers: authHeaders(studentCookie), payload: { scope: 'series', role: 'ALUMNO' } })
      expect(joined.statusCode, joined.body).toBe(200)
      expect((await enrolled()).series).toBe(1)
      expect((await enrolled()).clases).toBeGreaterThan(1)
    }

    try {
      await joinAll()
      // Un cambio que no le quita la clase no le toca.
      expect((await show('WUSHU')).statusCode).toBe(200)
      expect((await enrolled()).series).toBe(1)
      expect((await show('NO_WUSHU')).statusCode).toBe(200)
      expect(await enrolled()).toEqual({ series: 0, clases: 0 })
      // La plaza queda libre y las fechas nuevas ya no le apuntan.
      expect((await classes(adminCookie)).every((row: { completo: boolean }) => !row.completo)).toBe(true)

      // Igual si cambia el alumno, también desde Datos.
      await show('WUSHU')
      await joinAll()
      expect((await setType(false)).statusCode).toBe(200)
      expect(await enrolled()).toEqual({ series: 0, clases: 0 })
      await setType(true)
      await joinAll()
      expect((await app.inject({ method: 'PUT', url: `/api/database/tables/cursos/rows/${course}`, headers: authHeaders(adminCookie), payload: { visibilidad: 'NADIE' } })).statusCode).toBe(200)
      expect(await enrolled()).toEqual({ series: 0, clases: 0 })

      // «Nadie»: en los horarios, otro instructor solo ve el día y la hora; quien la da y el admin, todo.
      const ruleFor = async (cookie: string) => (await app.inject({ url: '/api/calendar/recurring-rules', headers: authHeaders(cookie) })).json().find((row: { id_horario_recurrente: string }) => Number(row.id_horario_recurrente) === rule)
      expect(await ruleFor(otherInstructorCookie)).toMatchObject({ restringida: true, instructor_nombre: null, id_instructor: null, sala_nombre: null, limite_participantes: null, dia_semana: 2, hora_inicio: '06:00:00' })
      for (const cookie of [adminCookie, await sessionCookie('instructor@test.invalid')]) expect(await ruleFor(cookie)).toMatchObject({ restringida: false, instructor_nombre: 'Instructor test', sala_nombre: expect.any(String) })
      expect(await ruleFor(adminCookie)).not.toHaveProperty('visibilidad')
      // Y el tema y la descripción del curso no se envían a quien no lo ve.
      const courseFor = async (cookie: string) => (await app.inject({ url: '/api/calendar/courses', headers: authHeaders(cookie) })).json().find((row: { id_curso: string }) => Number(row.id_curso) === course)
      for (const cookie of [studentCookie, otherInstructorCookie]) expect(await courseFor(cookie)).toMatchObject({ tema: '', descripcion: null })
      expect(await courseFor(adminCookie)).toMatchObject({ tema: 'Tema reservado', descripcion: 'Texto reservado' })
    } finally {
      await setType(true)
      await removeTestClasses([], [rule])
    }
  })
})

describe('translations of the school texts', () => {
  it('finds the translation of a text that ends with a line break', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const original = `Salto ${randomUUID().slice(0, 6)}.`
    await pool.query('INSERT INTO formas (id_estilo, nombre, descripcion) VALUES ($1, $2, $3)', [ids.style, `Forma ${original}`, `\n${original}\r\n`])
    const listed = async () => (await app.inject({ url: '/api/database/translations/ca', headers: authHeaders(adminCookie) })).json().find((row: { original: string }) => row.original === original)
    expect(await listed()).toMatchObject({ text: null })
    for (const sent of [original, `\n${original}\r\n`]) {
      expect((await app.inject({ method: 'PUT', url: '/api/database/translations/ca', headers: authHeaders(adminCookie), payload: { changes: [{ original: sent, text: 'Salt.' }] } })).statusCode).toBe(200)
      expect(await listed()).toMatchObject({ text: 'Salt.' })
    }
  })

  it('lets only the admin edit them, serves them by language and hides those of courses the viewer cannot see', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie('student@test.invalid')
    const instructorCookie = await sessionCookie('instructor2@test.invalid')
    const suffix = randomUUID().slice(0, 6)
    const mine = async (cookie: string, language = 'ca') => (await app.inject({ url: `/api/me/translations/${language}`, headers: authHeaders(cookie) })).json()
    const save = (changes: object[], cookie = adminCookie, language = 'ca') => app.inject({ method: 'PUT', url: `/api/database/translations/${language}`, headers: authHeaders(cookie), payload: { changes } })
    const list = async () => (await app.inject({ url: '/api/database/translations/ca', headers: authHeaders(adminCookie) })).json() as { original: string; text: string | null; section: string; field: string }[]
    const [name, topic, details] = [`Clase ${suffix}`, `Tema ${suffix}`, `Descripción ${suffix} de más de una línea.\n\n- Una\n- Dos`]

    expect((await app.inject({ url: '/api/me/translations/ca' })).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/me/translations/xx1', headers: authHeaders(studentCookie) })).statusCode).toBe(400)
    expect((await app.inject({ url: '/api/database/translations/ca', headers: authHeaders(instructorCookie) })).statusCode).toBe(403)
    expect((await save([{ original: name, text: 'x' }], instructorCookie)).statusCode).toBe(403)
    expect((await save([])).statusCode).toBe(400)
    expect((await app.inject({ url: '/api/database/tables/traducciones/rows', headers: authHeaders(adminCookie) })).statusCode).toBe(403)

    const course = await app.inject({ method: 'POST', url: '/api/calendar/courses', headers: authHeaders(adminCookie), payload: { nombre: name, tema: topic, descripcion: details, tipo_curso: 'HABITUAL', visibilidad: 'NADIE' } })
    expect((await list()).filter((row) => row.original.includes(suffix))).toEqual([
      { section: 'cursos', field: 'nombre', original: name, text: null },
      { section: 'cursos', field: 'tema', original: topic, text: null },
      { section: 'cursos', field: 'descripcion', original: details, text: null },
    ])

    expect((await save([{ original: ` ${name} `, text: ` Classe ${suffix} ` }, { original: topic, text: `Tema cat ${suffix}` }, { original: details, text: `Descripció ${suffix}` }])).statusCode).toBe(200)
    expect((await list()).find((row) => row.original === name)).toMatchObject({ text: `Classe ${suffix}` })
    expect(await mine(adminCookie)).toMatchObject({ [name]: `Classe ${suffix}`, [topic]: `Tema cat ${suffix}`, [details]: `Descripció ${suffix}` })
    // Curso «Nadie»: el título lo ve todo el mundo; el tema y la descripción, no.
    for (const cookie of [studentCookie, instructorCookie]) {
      const seen = await mine(cookie)
      expect(seen).toMatchObject({ [name]: `Classe ${suffix}` })
      expect(seen).not.toHaveProperty(topic)
      expect(seen).not.toHaveProperty([details])
    }
    const url = `/api/calendar/courses/${course.json().id_curso}`
    const show = (visibilidad: string) => app.inject({ method: 'PATCH', url, headers: authHeaders(adminCookie), payload: { visibilidad } })
    await show('WUSHU')
    expect(await mine(studentCookie)).toHaveProperty(topic)
    await show('NO_WUSHU')
    expect(await mine(studentCookie)).not.toHaveProperty(topic)
    expect(await mine(instructorCookie)).toHaveProperty(topic)

    // Otro idioma no se mezcla; quitar la traducción devuelve el castellano; cambiar el original, también.
    expect((await save([{ original: name, text: `Class ${suffix}` }], adminCookie, 'en')).statusCode).toBe(200)
    expect((await mine(studentCookie, 'en'))[name]).toBe(`Class ${suffix}`)
    expect((await save([{ original: name, text: null }])).statusCode).toBe(200)
    expect(await mine(studentCookie)).not.toHaveProperty(name)
    await app.inject({ method: 'PATCH', url, headers: authHeaders(adminCookie), payload: { tema: `Tema nuevo ${suffix}` } })
    expect((await list()).find((row) => row.original === `Tema nuevo ${suffix}`)).toMatchObject({ text: null })
  })
})

describe('classes of deactivated instructors', () => {
  it('can be joined, edited and covered by the admin with students already enrolled', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie('student@test.invalid')
    const rule = (await pool.query<{ id: string }>(`
      INSERT INTO horarios_recurrentes (id_curso, id_instructor, id_sala, dia_semana, hora_inicio, hora_fin, fecha_inicio)
      VALUES ($1, NULL, $2, 4, '06:00', '06:45', DATE '2094-05-01') RETURNING id_horario_recurrente::text AS id
    `, [ids.habitualCourse, ids.secondRoom])).rows[0]!.id
    const event = (await pool.query<{ id: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, estado_instructor)
      VALUES ($1, NULL, $2, TIMESTAMP '2094-05-10 06:00', TIMESTAMP '2094-05-10 06:45', 'ACEPTADO') RETURNING id_curso_agendado::text AS id
    `, [ids.habitualCourse, ids.secondRoom])).rows[0]!.id
    const seen = async (cookie: string) => (await app.inject({ url: '/api/calendar/events?from=2094-05-01T00:00&to=2094-05-31T00:00', headers: authHeaders(cookie) })).json() as { id_curso_agendado: string; id_horario_recurrente: string | null; instructor_nombre: string | null; sin_instructor: boolean; id_sala: string }[]
    const participation = (method: 'POST' | 'DELETE', id: string) => app.inject({ method, url: `/api/calendar/events/${id}/participation${method === 'DELETE' ? '?scope=series' : ''}`, headers: authHeaders(studentCookie), ...(method === 'POST' ? { payload: { scope: 'series', role: 'ALUMNO' } } : {}) })
    const edit = (path: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/calendar/${path}`, headers: authHeaders(adminCookie), payload })

    try {
      // Apuntarse a la serie apunta de verdad, y se puede dejar.
      const first = (await seen(studentCookie)).find((row) => row.id_horario_recurrente === rule)!.id_curso_agendado
      const joined = await participation('POST', first)
      expect(joined.statusCode).toBe(200)
      expect(joined.json().joined.length).toBeGreaterThan(1)
      expect((await participation('DELETE', first)).statusCode).toBe(200)

      // Cambiar solo la sala, en la clase, en el horario y desde Datos con «Sin asignar».
      expect((await edit(`events/${event}`, { roomId: ids.primaryRoom })).statusCode).toBe(200)
      expect((await edit(`recurring-rules/${rule}`, { roomId: ids.primaryRoom })).statusCode).toBe(200)
      expect((await app.inject({ method: 'PUT', url: `/api/database/tables/cursos_agendados/rows/${event}`, headers: authHeaders(adminCookie), payload: { id_instructor: '', id_sala: ids.secondRoom } })).statusCode).toBe(200)
      expect((await seen(adminCookie)).find((row) => row.id_curso_agendado === event)).toMatchObject({ sin_instructor: true, id_sala: String(ids.secondRoom) })

      // Con alguien apuntado, el admin pone a otro y queda puesto: el alumno no deja de verla.
      await pool.query("INSERT INTO participaciones_evento (id_curso_agendado, id_alumno, rol) VALUES ($1, $2, 'ALUMNO')", [event, ids.student])
      expect((await edit(`events/${event}`, { instructorId: ids.instructor })).statusCode).toBe(200)
      expect((await seen(studentCookie)).find((row) => row.id_curso_agendado === event)).toMatchObject({ instructor_nombre: 'Instructor test', sin_instructor: false })
      // Si ya tenía instructor, cambiarlo con gente apuntada sigue sin permitirse.
      const other = Number((await pool.query<{ id: string }>("SELECT i.id_instructor::text AS id FROM instructores i JOIN alumnos a USING (id_alumno) WHERE a.correo_electronico = 'instructor2@test.invalid'")).rows[0]!.id)
      expect((await edit(`events/${event}`, { instructorId: other })).statusCode).toBe(409)
    } finally {
      await removeTestClasses([event], [rule])
    }
  })

  it('shows them as «sin instructor» until another one is assigned, lists them for the admin and restores the name on reactivation', async () => {
    const adminCookie = await sessionCookie('admin@test.invalid')
    const studentCookie = await sessionCookie('student@test.invalid')
    const created = await app.inject({
      method: 'POST', url: '/api/database/tables/alumnos/rows', headers: authHeaders(adminCookie),
      payload: { password_hash: 'test-password-123', fecha_ingreso: '2092-01-01', nombre: 'Instructor que se va', es_instructor: true, id_estilo_principal: ids.style },
    })
    const studentId = Number(created.json().id_alumno)
    const instructorId = Number((await pool.query<{ id_instructor: string }>('SELECT id_instructor::text FROM instructores WHERE id_alumno = $1', [studentId])).rows[0]!.id_instructor)
    const rule = await pool.query<{ id_horario_recurrente: string }>(`
      INSERT INTO horarios_recurrentes (id_curso, id_instructor, id_sala, dia_semana, hora_inicio, hora_fin, fecha_inicio)
      VALUES ($1, $2, $3, 3, '07:00', '08:00', DATE '2096-01-01') RETURNING id_horario_recurrente::text
    `, [ids.habitualCourse, instructorId, ids.secondRoom])
    const ruleId = rule.rows[0]!.id_horario_recurrente
    const event = await pool.query<{ id_curso_agendado: string }>(`
      INSERT INTO cursos_agendados (id_curso, id_instructor, id_sala, fecha_hora, fecha_hora_fin, estado_instructor)
      VALUES ($1, $2, $3, TIMESTAMP '2096-02-10 07:00', TIMESTAMP '2096-02-10 08:00', 'ACEPTADO') RETURNING id_curso_agendado::text
    `, [ids.habitualCourse, instructorId, ids.secondRoom])
    const eventId = event.rows[0]!.id_curso_agendado
    const seen = async (cookie: string) => (await app.inject({ url: '/api/calendar/events?from=2096-02-10T00:00&to=2096-02-11T00:00', headers: authHeaders(cookie) }))
      .json().find((row: { id_curso_agendado: string }) => row.id_curso_agendado === eventId)
    const setInstructor = (payload: object) => app.inject({ method: 'PUT', url: `/api/database/tables/alumnos/rows/${studentId}`, headers: authHeaders(adminCookie), payload })

    try {
      expect(await seen(studentCookie)).toMatchObject({ instructor_nombre: 'Instructor que se va', sin_instructor: false })
      // Aviso previo: lo que quedará sin instructor.
      const load = (await app.inject({ url: `/api/database/students/${studentId}/instructor-load`, headers: authHeaders(adminCookie) })).json()
      expect(load).toMatchObject({ instructorId, futureSessions: expect.any(Number), activeRules: 1 })
      expect(load.futureSessions).toBeGreaterThanOrEqual(1)
      expect((await app.inject({ url: `/api/database/students/${studentId}/instructor-load`, headers: authHeaders(studentCookie) })).statusCode).toBe(403)

      // Al desactivarlo, la clase sigue pero «sin instructor» para todos.
      expect((await setInstructor({ es_instructor: false })).statusCode).toBe(200)
      expect(await seen(studentCookie)).toMatchObject({ instructor_nombre: null, sin_instructor: true })
      expect(await seen(adminCookie)).toMatchObject({ instructor_nombre: null, sin_instructor: true, id_instructor: String(instructorId) })
      const pending = (await app.inject({ url: '/api/database/classes/without-instructor', headers: authHeaders(adminCookie) })).json()
      expect(pending.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ id_curso_agendado: eventId, instructor_anterior: 'Instructor que se va' })]))
      expect(pending.rules).toEqual(expect.arrayContaining([expect.objectContaining({ id_horario_recurrente: ruleId, instructor_anterior: 'Instructor que se va' })]))
      const rules = (await app.inject({ url: '/api/calendar/recurring-rules', headers: authHeaders(adminCookie) })).json()
      expect(rules.find((row: { id_horario_recurrente: string }) => String(row.id_horario_recurrente) === ruleId)).toMatchObject({ sin_instructor: true })
      expect((await app.inject({ url: '/api/database/classes/without-instructor', headers: authHeaders(await sessionCookie('instructor2@test.invalid')) })).statusCode).toBe(403)

      // Dar de baja la cuenta tiene el mismo efecto; al reactivarlo vuelve su nombre.
      await setInstructor({ es_instructor: true })
      expect(await seen(studentCookie)).toMatchObject({ instructor_nombre: 'Instructor que se va', sin_instructor: false })
      await setInstructor({ activo: false })
      expect(await seen(studentCookie)).toMatchObject({ sin_instructor: true })
      await setInstructor({ activo: true })
      expect(await seen(studentCookie)).toMatchObject({ sin_instructor: false })

      // Al asignar otro instructor a la clase deja de estar en la lista.
      await setInstructor({ es_instructor: false })
      await pool.query('UPDATE cursos_agendados SET id_instructor = $2 WHERE id_curso_agendado = $1', [eventId, ids.instructor])
      expect(await seen(studentCookie)).toMatchObject({ instructor_nombre: 'Instructor test', sin_instructor: false })
      const after = (await app.inject({ url: '/api/database/classes/without-instructor', headers: authHeaders(adminCookie) })).json()
      expect(after.sessions.some((row: { id_curso_agendado: string }) => row.id_curso_agendado === eventId)).toBe(false)
    } finally {
      await removeTestClasses([eventId], [ruleId])
    }
  })
})

describe('database migration runner', () => {
  it('refuses to run when an applied migration was edited or its file is gone, and seals the ones applied before', async () => {
    const history = async (version: number) => (await pool.query<{ checksum: string | null }>('SELECT checksum FROM node_schema_history WHERE version = $1', [version])).rows[0]?.checksum
    const original = await history(45)
    expect(original).toMatch(/^[0-9a-f]{64}$/u)
    try {
      // Una base de antes de guardar huellas: toma la del fichero y sigue igual.
      await pool.query('UPDATE node_schema_history SET checksum = NULL WHERE version = 45')
      expect((await migrateDatabase(pool)).migrationsExecuted).toBe(0)
      expect(await history(45)).toBe(original)

      // El fichero ya no es el que se ejecutó: se para sin aplicar las pendientes (aquí, la última).
      const last = (await pool.query<{ version: number; name: string; checksum: string }>('SELECT version, name, checksum FROM node_schema_history ORDER BY version DESC LIMIT 1')).rows[0]!
      await pool.query("UPDATE node_schema_history SET checksum = 'otra' WHERE version = 45")
      await pool.query('DELETE FROM node_schema_history WHERE version = $1', [last.version])
      await expect(migrateDatabase(pool)).rejects.toThrow(/No se ha aplicado ningún cambio.*V45__sync_mandatory_student_forms\.sql/u)
      expect(await history(last.version)).toBeUndefined()
      await pool.query('INSERT INTO node_schema_history (version, name, checksum) VALUES ($1, $2, $3)', [last.version, last.name, last.checksum])
      await pool.query('UPDATE node_schema_history SET checksum = $1 WHERE version = 45', [original])

      await pool.query("INSERT INTO node_schema_history (version, name) VALUES (9999, 'sin fichero')")
      await expect(migrateDatabase(pool)).rejects.toThrow(/ya no tienen fichero: V9999/u)
    } finally {
      await pool.query('DELETE FROM node_schema_history WHERE version = 9999')
      await pool.query('UPDATE node_schema_history SET checksum = $1 WHERE version = 45', [original])
    }
    expect((await migrateDatabase(pool)).migrationsExecuted).toBe(0)
  })

  it('is safe to call on every backend start', async () => {
    if (!pool) throw new Error('Test database pool has not been initialized.')
    const result = await migrateDatabase(pool)
    expect(result.migrationsExecuted).toBe(0)
    expect(result.appliedVersions).toContain(21)
  })

  it('baselines an existing Flyway v12 database and preserves scheduled rows', async () => {
    if (!adminUrl) throw new Error('Test PostgreSQL admin URL has not been initialized.')
    const legacyName = `kungfu_node_test_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 8)}`
    const marker = `${testDatabaseMarker}:legacy`
    await withAdminClient(async (client) => {
      await client.query(`CREATE DATABASE ${quoteDatabaseName(legacyName)}`)
      await client.query(`COMMENT ON DATABASE ${quoteDatabaseName(legacyName)} IS '${marker}'`)
    })

    const legacyUrl = new URL(adminUrl)
    legacyUrl.pathname = `/${legacyName}`
    const legacyPool = createPool(legacyUrl.toString())
    try {
      const migrationDirectory = path.join(process.cwd(), 'src/main/resources/db/migration')
      const migrationFiles = (await readdir(migrationDirectory))
        .filter((file) => /^V\d+__/u.test(file))
        .sort((left, right) => Number(/^V(\d+)/u.exec(left)?.[1]) - Number(/^V(\d+)/u.exec(right)?.[1]))

      for (const file of migrationFiles.filter((name) => Number(/^V(\d+)/u.exec(name)?.[1]) <= 12)) {
        await legacyPool.query(await readFile(path.join(migrationDirectory, file), 'utf8'))
      }

      const instructor = await legacyPool.query<{ id_instructor: string }>(`
        INSERT INTO instructores (nombre, fecha_contratacion, activo, especialidad, correo_electronico, password_hash)
        VALUES ('Legacy instructor', CURRENT_DATE, TRUE, 'Prueba', 'legacy@test.invalid', NULL)
        RETURNING id_instructor
      `)
      const course = await legacyPool.query<{ id_curso: string }>(`
        INSERT INTO cursos (nombre, tema, descripcion)
        VALUES ('Taller legado', 'Especialización', 'Curso anterior a Node')
        RETURNING id_curso
      `)
      await legacyPool.query(`
        INSERT INTO cursos_agendados (id_curso, id_instructor, fecha_hora, activo)
        VALUES ($1, $2, TIMESTAMP '2092-10-04 10:00:00', TRUE)
      `, [course.rows[0]!.id_curso, instructor.rows[0]!.id_instructor])
      await legacyPool.query(`
        CREATE TABLE flyway_schema_history (
          installed_rank INTEGER PRIMARY KEY,
          version VARCHAR(50),
          success BOOLEAN NOT NULL
        )
      `)
      await legacyPool.query('INSERT INTO flyway_schema_history (installed_rank, version, success) VALUES (12, $1, TRUE)', ['12'])

      const result = await migrateDatabase(legacyPool)
      expect(result.migrationsExecuted).toBe(migrationFiles.filter((name) => Number(/^V(\d+)/u.exec(name)?.[1]) > 12).length)
      const converted = await legacyPool.query(`
        SELECT a.correo_electronico, a.es_instructor, a.password_hash
        FROM instructores i JOIN alumnos a ON a.id_alumno = i.id_alumno
        WHERE i.id_instructor = $1
      `, [instructor.rows[0]!.id_instructor])
      expect(converted.rows[0]).toMatchObject({
        correo_electronico: 'legacy@test.invalid',
        es_instructor: true,
      })
      const enrollmentColumn = await legacyPool.query(`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'alumnos' AND column_name = 'numero_matricula'
      `)
      expect(enrollmentColumn.rows).toHaveLength(0)
      expect(await bcrypt.compare('legacyinstructor', converted.rows[0].password_hash)).toBe(true)
      const migrated = await legacyPool.query(`
        SELECT ca.fecha_hora::text, ca.fecha_hora_fin::text, ca.id_sala, ca.oculto_calendario, c.tipo_curso
        FROM cursos_agendados ca JOIN cursos c USING (id_curso)
      `)
      expect(migrated.rows[0]).toMatchObject({
        fecha_hora: '2092-10-04 10:00:00',
        fecha_hora_fin: '2092-10-04 11:30:00',
        id_sala: null,
        oculto_calendario: false,
        tipo_curso: 'CURSO_ESPECIAL',
      })

      await legacyPool.query('DROP TRIGGER trg_alumnos_correo_instructor ON alumnos')
      await legacyPool.query('ALTER TABLE instructores ALTER COLUMN id_alumno DROP NOT NULL')
      // Simula una base anterior a V43/V44: entonces aún tenía el número de matrícula, que quitó V46.
      await legacyPool.query('ALTER TABLE alumnos ADD COLUMN numero_matricula VARCHAR(20) UNIQUE')
      await legacyPool.query('DELETE FROM node_schema_history WHERE version IN (43, 44, 46)')
      const orphan = await legacyPool.query<{ id_instructor: string }>(`
        INSERT INTO instructores (nombre, activo) VALUES ('Instructor sin cuenta', TRUE) RETURNING id_instructor::text
      `)
      const hidden = await legacyPool.query<{ id_curso_agendado: string }>(`
        INSERT INTO cursos_agendados (id_curso, id_instructor, fecha_hora, fecha_hora_fin, activo, oculto_calendario)
        VALUES ($1, $2, TIMESTAMP '2020-01-01 10:00', TIMESTAMP '2020-01-01 11:00', FALSE, TRUE)
        RETURNING id_curso_agendado::text
      `, [course.rows[0]!.id_curso, orphan.rows[0]!.id_instructor])
      const studentId = (await legacyPool.query<{ id_alumno: string }>('SELECT id_alumno::text FROM instructores WHERE id_instructor = $1', [instructor.rows[0]!.id_instructor])).rows[0]!.id_alumno
      await legacyPool.query("INSERT INTO participaciones_evento (id_alumno, id_curso_agendado, rol) VALUES ($1, $2, 'ALUMNO')", [studentId, hidden.rows[0]!.id_curso_agendado])
      const corrected = await migrateDatabase(legacyPool)
      expect(corrected.migrationsExecuted).toBe(3)
      expect((await legacyPool.query('SELECT 1 FROM cursos_agendados WHERE id_curso_agendado = $1', [hidden.rows[0]!.id_curso_agendado])).rowCount).toBe(0)
      const linked = await legacyPool.query(`
        SELECT a.es_instructor, a.correo_electronico, a.password_hash
        FROM instructores i JOIN alumnos a ON a.id_alumno = i.id_alumno WHERE i.id_instructor = $1
      `, [orphan.rows[0]!.id_instructor])
      expect(linked.rows[0]).toMatchObject({ es_instructor: true, correo_electronico: 'instructorsincuenta@wushu.com' })
      expect(await bcrypt.compare('instructorsincuenta', linked.rows[0].password_hash)).toBe(false)

      // Simula una base que ya registró V41 antes de recibir V42.
      await legacyPool.query('ALTER TABLE cursos_agendados DROP COLUMN oculto_calendario')
      await legacyPool.query('DELETE FROM node_schema_history WHERE version = 42')
      const upgrade = await migrateDatabase(legacyPool)
      expect(upgrade.migrationsExecuted).toBe(1)
      const preserved = await legacyPool.query('SELECT oculto_calendario FROM cursos_agendados')
      expect(preserved.rows).toEqual([{ oculto_calendario: false }])
    } finally {
      await legacyPool.end()
      await withAdminClient(async (client) => {
        const database = await client.query<{ description: string | null }>(`
          SELECT shobj_description(oid, 'pg_database') AS description
          FROM pg_database WHERE datname = $1
        `, [legacyName])
        if (database.rows[0]?.description !== marker) return
        await client.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [legacyName])
        await client.query(`DROP DATABASE ${quoteDatabaseName(legacyName)}`)
      })
    }
  })
})
