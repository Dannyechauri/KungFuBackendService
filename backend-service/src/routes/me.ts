import type { FastifyPluginAsync } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'

import { hashPassword, MIN_PASSWORD_LENGTH, passwordMatches } from '../auth/auth-service.js'
import { requireUser } from '../domain/auth.js'
import { acknowledgeCurriculumNotice, hasCurriculumNotice, listElectiveCandidates, listElectiveSlots, requestElective } from '../domain/elective-forms.js'
import { listExamReady } from '../domain/exam-readiness.js'
import { knownFormBeltColumns, knownFormBeltJoin, presentKnownFormBelt, type KnownFormBeltRow } from '../domain/known-form-belt.js'
import { translationsFor } from '../domain/school-translations.js'
import { ApiError } from '../errors.js'

type MeRoutesOptions = { pool: Pool }

const readLimit = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }
const writeLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }
const formId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const progressInput = z.object({ percent: z.number().int().min(0).max(100) }).strict()
const electiveInput = z.object({ gradeId: formId, formId }).strict()
const languageCode = z.string().regex(/^[a-z]{2}$/u)
const passwordInput = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(1) }).strict()

function parseFormId(value: string) {
  const parsed = formId.safeParse(value)
  if (!parsed.success) throw new ApiError(400, 'Identificador inválido.')
  return parsed.data
}

function requireStudentId(request: Parameters<typeof requireUser>[0]) {
  const user = requireUser(request)
  if (user.studentId === null || user.studentId === undefined) throw new ApiError(404, 'Esta cuenta no tiene ficha de alumno')
  return user.studentId
}

/** Ficha propia de alumnos e instructores; siempre se resuelve desde la sesión, nunca por parámetro. */
export const meRoutes: FastifyPluginAsync<MeRoutesOptions> = async (app, { pool }) => {
  async function isWushu(studentId: number) {
    const result = await pool.query<{ es_wushu: boolean }>('SELECT es_wushu FROM alumnos WHERE id_alumno = $1', [studentId])
    return result.rows[0]?.es_wushu ?? false
  }

  // El currículum marcial (cinturón, formas, avance y optativas) solo es para usuarios wushu. El tipo
  // no se nombra nunca al usuario: es una decisión de gestión del admin.
  async function requireWushuStudentId(request: Parameters<typeof requireUser>[0]) {
    const studentId = requireStudentId(request)
    if (!await isWushu(studentId)) throw new ApiError(403, 'Esta sección no está disponible para tu cuenta.')
    return studentId
  }

  app.put<{ Body: unknown }>('/password', writeLimit, async (request) => {
    const user = requireUser(request)
    const parsed = passwordInput.safeParse(request.body ?? {})
    if (!parsed.success) throw new ApiError(400, 'Indique la contraseña actual y la nueva contraseña.')
    if (parsed.data.newPassword.trim().length < MIN_PASSWORD_LENGTH) {
      throw new ApiError(400, `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`)
    }

    const isAdmin = user.role === 'ADMIN'
    const table = isAdmin ? 'administradores' : 'alumnos'
    const idColumn = isAdmin ? 'id_administrador' : 'id_alumno'
    const accountRole = isAdmin ? 'ADMIN' : 'USER'
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const account = await client.query<{ password_hash: string | null }>(
        `SELECT password_hash FROM ${table} WHERE ${idColumn} = $1 FOR UPDATE`,
        [user.userId],
      )
      const currentHash = account.rows[0]?.password_hash
      if (!currentHash) throw new ApiError(404, 'No se encontró la cuenta.')
      if (!await passwordMatches(parsed.data.currentPassword, currentHash)) {
        // 403 y no 401: la sesión es válida, lo incorrecto es la contraseña actual.
        throw new ApiError(403, 'La contraseña actual no es correcta.')
      }

      const newHash = await hashPassword(parsed.data.newPassword)
      await client.query(`UPDATE ${table} SET password_hash = $1 WHERE ${idColumn} = $2`, [newHash, user.userId])
      await client.query('DELETE FROM api_sessions WHERE role = $1 AND user_id = $2', [accountRole, user.userId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    request.session.delete()
    return { updated: true }
  })

  /** Si el alumno tiene todas las formas obligatorias de su grado para el examen: el grado al que optaría. */
  app.get('/exam', readLimit, async (request) => {
    const studentId = requireStudentId(request)
    if (!await isWushu(studentId)) return { nextGrade: null }
    const [ready] = await listExamReady(pool, studentId)
    return { nextGrade: ready?.grado_siguiente ?? null }
  })

  app.get('/birthdays/today', readLimit, async (request) => {
    requireUser(request)
    const result = await pool.query<{ id_alumno: string; nombre: string }>(`
      SELECT id_alumno::text, nombre
      FROM alumnos
      WHERE activo = TRUE
        AND EXTRACT(MONTH FROM fecha_nacimiento) = EXTRACT(MONTH FROM CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')
        AND EXTRACT(DAY FROM fecha_nacimiento) = EXTRACT(DAY FROM CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')
      ORDER BY nombre
    `)
    return result.rows.map((row) => ({ id: Number(row.id_alumno), name: row.nombre }))
  })

  /** Medallas de los meses ya cerrados: oro, plata y bronce por categoría (los empates comparten puesto). */
  app.get('/achievements', readLimit, async (request) => {
    const studentId = requireStudentId(request)
    const result = await pool.query<{ month: string; category: string; position: number; points: number }>(`
      WITH monthly AS (
        SELECT date_trunc('month', d.fecha)::date AS month, d.id_alumno,
               COUNT(DISTINCT d.id_desempeno) FILTER (WHERE d.asistio_clase)::int AS attendance,
               COUNT(DISTINCT d.id_desempeno) FILTER (WHERE d.estiramiento)::int AS stretching,
               COUNT(DISTINCT d.id_desempeno) FILTER (WHERE d.trabajo_fisico)::int AS strength,
               COUNT(DISTINCT d.id_desempeno) FILTER (WHERE d.trabajo_cardiovascular)::int AS cardio,
               COUNT(df.id_forma)::int AS forms
        FROM desempenos_diarios d
        LEFT JOIN desempeno_formas df ON df.id_desempeno = d.id_desempeno
        WHERE d.aprobado_en IS NOT NULL
          AND d.rechazado_en IS NULL
          AND d.fecha < date_trunc('month', CURRENT_DATE)::date
        GROUP BY 1, 2
      ),
      scores AS (
        SELECT month, id_alumno, 'attendance' AS category, attendance AS points FROM monthly
        UNION ALL SELECT month, id_alumno, 'stretching', stretching FROM monthly
        UNION ALL SELECT month, id_alumno, 'strength', strength FROM monthly
        UNION ALL SELECT month, id_alumno, 'cardio', cardio FROM monthly
        UNION ALL SELECT month, id_alumno, 'forms', forms FROM monthly
        UNION ALL SELECT month, id_alumno, 'overall', attendance + stretching + strength + cardio + forms FROM monthly
      ),
      ranked AS (
        SELECT month, id_alumno, category, points,
               RANK() OVER (PARTITION BY month, category ORDER BY points DESC)::int AS position
        FROM scores
        WHERE points > 0
      )
      SELECT to_char(month, 'YYYY-MM') AS month, category, position, points
      FROM ranked
      WHERE id_alumno = $1 AND position <= 3
      ORDER BY month DESC, position, category
    `, [studentId])
    const medals = ['GOLD', 'SILVER', 'BRONZE'] as const
    return result.rows.map((row) => ({
      month: row.month,
      category: row.category,
      medal: medals[row.position - 1]!,
      points: row.points,
    }))
  })

  app.get('/profile', readLimit, async (request) => {
    const user = requireUser(request)
    if (user.studentId === null) throw new ApiError(404, 'Esta cuenta no tiene ficha de alumno')

    const studentResult = await pool.query<{
      id_alumno: string
      nombre: string
      correo_electronico: string | null
      fecha_nacimiento: string | null
      fecha_ingreso: string
      activo: boolean
      es_instructor: boolean
      es_wushu: boolean
      id_grado: string | null
      grado_nombre: string | null
      color_cinturon: string | null
      orden_grado: number | null
      formas_requeridas: number | null
      id_estilo_principal: string | null
      estilo_principal: string | null
      id_estilo_grado: string | null
      estilo_grado: string | null
    }>(`
      SELECT a.id_alumno::text, a.nombre, a.correo_electronico,
             to_char(a.fecha_nacimiento, 'YYYY-MM-DD') AS fecha_nacimiento,
             to_char(a.fecha_ingreso, 'YYYY-MM-DD') AS fecha_ingreso,
             a.activo, a.es_instructor, a.es_wushu,
             g.id_grado::text, g.nombre AS grado_nombre, g.color_cinturon, g.orden_grado, g.formas_requeridas,
             sp.id_estilo::text AS id_estilo_principal, sp.nombre AS estilo_principal,
             sg.id_estilo::text AS id_estilo_grado, sg.nombre AS estilo_grado
      FROM alumnos a
      LEFT JOIN grados g ON g.id_grado = a.id_grado
      LEFT JOIN estilos sp ON sp.id_estilo = a.id_estilo_principal
      LEFT JOIN estilos sg ON sg.id_estilo = g.id_estilo
      WHERE a.id_alumno = $1
    `, [user.studentId])
    const student = studentResult.rows[0]
    if (!student) throw new ApiError(404, 'Esta cuenta no tiene ficha de alumno')

    const [knownForms, gradeForms, instructor] = await Promise.all([
      // En el orden en que se aprendieron (y, el mismo día, por cinturón), con el cinturón de cada una.
      pool.query<{ id_forma: string; nombre: string; descripcion: string | null; estilo: string; fecha_aprendida: string } & KnownFormBeltRow>(`
        SELECT f.id_forma::text, f.nombre, f.descripcion, e.nombre AS estilo,
               to_char(af.fecha_aprendida, 'YYYY-MM-DD') AS fecha_aprendida, ${knownFormBeltColumns}
        FROM alumno_forma af
        JOIN formas f ON f.id_forma = af.id_forma
        JOIN estilos e ON e.id_estilo = f.id_estilo
        ${knownFormBeltJoin}
        WHERE af.id_alumno = $1
        ORDER BY e.nombre, af.fecha_aprendida, cinturon.orden_grado NULLS LAST, f.nombre
      `, [user.studentId]),
      pool.query<{
        id_forma: string
        nombre: string
        descripcion: string | null
        estilo: string
        es_opcional: boolean
        es_optativa: boolean
        sabida: boolean
        porcentaje: number | null
        fecha_actualizacion: string | null
      }>(`
        -- Obligatorias y opcionales del grado, y las optativas aprobadas del alumno en ese grado (que se
        -- envían como opcionales para que la app Android las siga mostrando sin cambios).
        WITH formas_grado AS (
          SELECT gf.id_forma, gf.es_opcional, FALSE AS es_optativa
          FROM grado_forma gf
          WHERE gf.id_grado = $2
            -- Las obligatorias eximidas no se le piden: salen aparte, en sus optativas.
            AND NOT EXISTS (SELECT 1 FROM alumno_forma_omitida x WHERE x.id_alumno = $1 AND x.id_forma = gf.id_forma AND x.id_grado = gf.id_grado)
            AND NOT EXISTS (
              SELECT 1 FROM alumno_forma_optativa o
              WHERE o.id_alumno = $1 AND o.id_forma = gf.id_forma AND o.id_grado = $2 AND o.estado = 'APROBADA'
            )
          UNION ALL
          SELECT o.id_forma, TRUE AS es_opcional, TRUE AS es_optativa
          FROM alumno_forma_optativa o
          WHERE o.id_alumno = $1 AND o.id_grado = $2 AND o.estado = 'APROBADA'
        )
        SELECT f.id_forma::text, f.nombre, f.descripcion, e.nombre AS estilo, fg.es_opcional, fg.es_optativa,
               EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = $1 AND af.id_forma = f.id_forma) AS sabida,
               p.porcentaje, to_char(p.fecha_actualizacion, 'YYYY-MM-DD') AS fecha_actualizacion
        FROM formas_grado fg
        JOIN formas f ON f.id_forma = fg.id_forma
        JOIN estilos e ON e.id_estilo = f.id_estilo
        LEFT JOIN alumno_forma_progreso p ON p.id_alumno = $1 AND p.id_forma = f.id_forma
        ORDER BY fg.es_opcional, NOT fg.es_optativa, e.nombre, f.nombre
      `, [user.studentId, student.id_grado]),
      pool.query<{ id_instructor: string; especialidad: string | null; fecha_contratacion: string | null; activo: boolean; estilos: string[] }>(`
        SELECT i.id_instructor::text, sp.nombre AS especialidad,
               to_char(i.fecha_contratacion, 'YYYY-MM-DD') AS fecha_contratacion, i.activo,
               COALESCE(array_agg(e.nombre ORDER BY e.nombre) FILTER (WHERE e.id_estilo IS NOT NULL), '{}') AS estilos
        FROM instructores i
        LEFT JOIN estilos sp ON sp.id_estilo = i.id_estilo_especialidad
        LEFT JOIN instructor_estilo ie ON ie.id_instructor = i.id_instructor
        LEFT JOIN estilos e ON e.id_estilo = ie.id_estilo
        WHERE i.id_alumno = $1
        GROUP BY i.id_instructor, sp.nombre
      `, [user.studentId]),
    ])
    const instructorRow = instructor.rows[0]

    return {
      student: {
        id: Number(student.id_alumno),
        name: student.nombre,
        email: student.correo_electronico,
        birthDate: student.fecha_nacimiento,
        joinedOn: student.fecha_ingreso,
        active: student.activo,
        isInstructor: student.es_instructor,
        wushu: student.es_wushu,
        mainStyle: student.id_estilo_principal
          ? { id: Number(student.id_estilo_principal), name: student.estilo_principal! }
          : null,
      },
      // A un usuario no wushu no se le envía el currículum marcial (se conserva en la base de datos).
      grade: student.es_wushu && student.id_grado
        ? {
          id: Number(student.id_grado),
          name: student.grado_nombre!,
          beltColor: student.color_cinturon!,
          order: student.orden_grado!,
          requiredForms: student.formas_requeridas!,
          style: student.id_estilo_grado
            ? { id: Number(student.id_estilo_grado), name: student.estilo_grado! }
            : null,
        }
        : null,
      knownForms: (student.es_wushu ? knownForms.rows : []).map((form) => ({
        id: Number(form.id_forma),
        name: form.nombre,
        description: form.descripcion,
        style: form.estilo,
        learnedOn: form.fecha_aprendida,
        belt: presentKnownFormBelt(form),
      })),
      gradeForms: (student.es_wushu ? gradeForms.rows : []).map((form) => ({
        id: Number(form.id_forma),
        name: form.nombre,
        description: form.descripcion,
        style: form.estilo,
        optional: form.es_opcional,
        elective: form.es_optativa,
        known: form.sabida,
        learning: !form.sabida && form.porcentaje !== null
          ? { percent: Number(form.porcentaje), updatedOn: form.fecha_actualizacion }
          : null,
      })),
      instructor: instructorRow ? {
        id: Number(instructorRow.id_instructor),
        specialty: instructorRow.especialidad,
        hiredOn: instructorRow.fecha_contratacion,
        active: instructorRow.activo,
        styles: instructorRow.estilos,
      } : null,
    }
  })

  // Lo que escribe la escuela, en el idioma de quien mira. La web lo usa para traducir lo que pinta.
  app.get<{ Params: { language: string } }>('/translations/:language', readLimit, async (request) => {
    const user = requireUser(request)
    const language = languageCode.safeParse(request.params.language)
    if (!language.success) throw new ApiError(400, 'Idioma no válido.')
    return translationsFor(pool, language.data, { role: user.role, studentId: user.studentId ?? null, instructorId: user.instructorId ?? null })
  })

  app.get('/promotions', readLimit, async (request) => {
    const studentId = requireStudentId(request)
    if (!await isWushu(studentId)) return []
    const result = await pool.query(`
      SELECT id_aviso::text, grado_anterior, grado_nuevo,
             to_char(fecha_creacion AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD"T"HH24:MI:SS') AS fecha_creacion
      FROM avisos_ascenso
      WHERE id_alumno = $1 AND fecha_confirmacion IS NULL
      ORDER BY fecha_creacion, id_aviso
    `, [studentId])
    return result.rows
  })

  app.post<{ Params: { noticeId: string } }>('/promotions/:noticeId/acknowledge', writeLimit, async (request) => {
    const studentId = requireStudentId(request)
    const id = parseFormId(request.params.noticeId)
    const acknowledged = await pool.query(`
      UPDATE avisos_ascenso
      SET fecha_confirmacion = CURRENT_TIMESTAMP
      WHERE id_aviso = $1 AND id_alumno = $2 AND fecha_confirmacion IS NULL
      RETURNING id_aviso
    `, [id, studentId])
    if (acknowledged.rows[0]) return { acknowledged: true }

    const existing = await pool.query(
      'SELECT 1 FROM avisos_ascenso WHERE id_aviso = $1 AND id_alumno = $2',
      [id, studentId],
    )
    if (!existing.rows[0]) throw new ApiError(404, 'No se encontró el aviso de ascenso pendiente.')
    return { acknowledged: true }
  })

  // El alumno marca una forma de su grado como "aprendiendo" y su avance; la forma sabida la registra la administración.
  app.put<{ Params: { formId: string }; Body: unknown }>('/forms/:formId/progress', writeLimit, async (request) => {
    const studentId = await requireWushuStudentId(request)
    const id = parseFormId(request.params.formId)
    const parsed = progressInput.safeParse(request.body ?? {})
    if (!parsed.success) throw new ApiError(400, 'El avance debe ser un número entero entre 0 y 100.')

    const form = await pool.query<{ sabida: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = $1 AND af.id_forma = $2) AS sabida
      FROM alumnos a
      WHERE a.id_alumno = $1
        AND (
          (
            EXISTS (SELECT 1 FROM grado_forma gf WHERE gf.id_grado = a.id_grado AND gf.id_forma = $2)
            AND NOT EXISTS (SELECT 1 FROM alumno_forma_omitida x WHERE x.id_alumno = $1 AND x.id_forma = $2 AND x.id_grado = a.id_grado)
          )
          OR EXISTS (
            SELECT 1 FROM alumno_forma_optativa o
            WHERE o.id_alumno = $1 AND o.id_grado = a.id_grado AND o.id_forma = $2 AND o.estado = 'APROBADA'
          )
        )
    `, [studentId, id])
    if (!form.rows[0]) throw new ApiError(404, 'Esa forma no pertenece a tu grado.')
    if (form.rows[0].sabida) throw new ApiError(409, 'Esa forma ya figura como sabida en tu ficha.')

    const result = await pool.query<{ porcentaje: number; fecha_actualizacion: string }>(`
      INSERT INTO alumno_forma_progreso (id_alumno, id_forma, porcentaje)
      VALUES ($1, $2, $3)
      ON CONFLICT (id_alumno, id_forma)
      DO UPDATE SET porcentaje = EXCLUDED.porcentaje, fecha_actualizacion = CURRENT_TIMESTAMP
      RETURNING porcentaje, to_char(fecha_actualizacion, 'YYYY-MM-DD') AS fecha_actualizacion
    `, [studentId, id, parsed.data.percent])
    const row = result.rows[0]!
    return { formId: id, percent: Number(row.porcentaje), updatedOn: row.fecha_actualizacion }
  })

  app.delete<{ Params: { formId: string } }>('/forms/:formId/progress', writeLimit, async (request) => {
    const studentId = await requireWushuStudentId(request)
    const id = parseFormId(request.params.formId)
    const result = await pool.query('DELETE FROM alumno_forma_progreso WHERE id_alumno = $1 AND id_forma = $2', [studentId, id])
    if (!result.rowCount) throw new ApiError(404, 'No estabas aprendiendo esa forma.')
    return { formId: id, removed: true }
  })

  // Optativas propias: ver los cinturones (superados y actual) con sus huecos, y pedir las de los
  // cinturones superados para reconstruir el currículum. El hueco queda bloqueado hasta que el admin
  // acepte o rechace; el alumno no puede cancelar ni cambiar una petición.
  app.get('/electives', readLimit, async (request) => {
    return listElectiveSlots(pool, await requireWushuStudentId(request))
  })

  app.get<{ Querystring: { gradeId?: string } }>('/electives/candidates', readLimit, async (request) => {
    const studentId = await requireWushuStudentId(request)
    return listElectiveCandidates(pool, studentId, parseFormId(request.query.gradeId ?? ''))
  })

  // Aviso único de «currículum marcial completo» (cuando la escuela acepta la última optativa que
  // faltaba de los cinturones superados). Para quien no sigue los cinturones, nunca hay aviso.
  app.get('/curriculum-notice', readLimit, async (request) => {
    const studentId = requireStudentId(request)
    return { complete: await isWushu(studentId) && await hasCurriculumNotice(pool, studentId) }
  })

  app.post('/curriculum-notice/acknowledge', writeLimit, async (request) => {
    return acknowledgeCurriculumNotice(pool, requireStudentId(request))
  })

  app.post<{ Body: unknown }>('/electives', writeLimit, async (request, reply) => {
    const studentId = await requireWushuStudentId(request)
    const parsed = electiveInput.safeParse(request.body ?? {})
    if (!parsed.success) throw new ApiError(400, 'Indica el cinturón y la forma.')
    const created = await requestElective(pool, studentId, parsed.data.gradeId, parsed.data.formId)
    return reply.code(201).send(created)
  })
}
