import type { Pool, PoolClient } from 'pg'

import { ApiError } from '../errors.js'

// Quién ve completo cada curso y cada clase. Es la única copia de estas reglas: el calendario, los horarios,
// Datos, las traducciones y las inscripciones preguntan aquí.

export type CourseVisibility = 'TODOS' | 'WUSHU' | 'NO_WUSHU' | 'NADIE'

export type CalendarViewer = {
  role: string
  studentId: number | null
  userId: number
  instructorId: number | null
}

export type VisibilityTarget = {
  visibilidad: unknown
  id_instructor: unknown
  creador_rol: string | null
  creador_id: string | number | null
}

/** Si alguien practica artes marciales chinas en la escuela. Sin ficha de alumno (admin): no aplica. */
export async function isWushuStudent(db: Pool | PoolClient, studentId: number | null) {
  if (studentId === null) return false
  const result = await db.query<{ es_wushu: boolean }>('SELECT es_wushu FROM alumnos WHERE id_alumno = $1', [studentId])
  return result.rows[0]?.es_wushu ?? false
}

/**
 * Si se ve completo un curso solo por ser quien se es. El admin, todos; los instructores, todos menos
 * «Nadie»; los alumnos, según sean wushu o no.
 */
export function seesCourse(visibility: unknown, role: string, wushu: boolean) {
  if (role === 'ADMIN') return true
  if (visibility === 'NADIE') return false
  if (role === 'INSTRUCTOR') return true
  if (visibility === 'WUSHU') return wushu
  if (visibility === 'NO_WUSHU') return !wushu
  return true
}

/** Lo mismo para una clase concreta: también la ven quien la da y quien la creó, aunque el curso sea «Nadie». */
export function seesClassFully(target: VisibilityTarget, viewer: CalendarViewer, wushu: boolean) {
  if (viewer.instructorId !== null && Number(target.id_instructor) === viewer.instructorId) return true
  if (target.creador_rol === viewer.role && Number(target.creador_id) === viewer.userId) return true
  return seesCourse(target.visibilidad, viewer.role, wushu)
}

/** Para apuntarse o ver los participantes hay que poder ver la clase completa. */
export async function assertSeesClassFully(pool: Pool, eventId: number, viewer: CalendarViewer) {
  if (viewer.role === 'ADMIN') return
  const result = await pool.query<VisibilityTarget>(`
    SELECT c.visibilidad, ca.id_instructor, ca.creador_rol, ca.creador_id
    FROM cursos_agendados ca
    JOIN cursos c ON c.id_curso = ca.id_curso
    WHERE ca.id_curso_agendado = $1
  `, [eventId])
  const target = result.rows[0]
  if (!target) return
  if (!seesClassFully(target, viewer, await isWushuStudent(pool, viewer.studentId))) {
    throw new ApiError(403, 'Esta clase no está disponible para tu cuenta.')
  }
}

/** Cursos cuyo tema y descripción puede ver: los suyos por tipo y los que da. */
export async function visibleCourseIds(pool: Pool, viewer: CalendarViewer): Promise<Set<string>> {
  const [courses, wushu] = await Promise.all([
    pool.query<{ id_curso: string; visibilidad: string; lo_da: boolean }>(`
      SELECT c.id_curso::text, c.visibilidad,
             EXISTS (SELECT 1 FROM cursos_agendados ca WHERE ca.id_curso = c.id_curso AND ca.id_instructor = $1::bigint) AS lo_da
      FROM cursos c
    `, [viewer.instructorId]),
    isWushuStudent(pool, viewer.studentId),
  ])
  return new Set(courses.rows.filter((course) => course.lo_da || seesCourse(course.visibilidad, viewer.role, wushu)).map((course) => course.id_curso))
}

type Enrolment = VisibilityTarget & { id: string; id_alumno: string; es_wushu: boolean; instructor: string | null }

/**
 * Quita de las clases futuras y de las series a quien ya no las puede ver, y libera su plaza: si no,
 * seguiría apuntado sin saberlo y sin poder borrarse. Se llama al cambiar quién ve un curso, el curso
 * de una clase, o si alguien es wushu o instructor.
 */
export async function leaveUnseenClasses(client: PoolClient, scope: { studentId: number } | { courseId: number }) {
  const [column, value] = 'studentId' in scope ? ['a.id_alumno', scope.studentId] : ['c.id_curso', scope.courseId]
  const unseen = async (sql: string) => (await client.query<Enrolment>(sql, [value])).rows.filter((row) => !seesClassFully(row, {
    role: row.instructor === null ? 'USER' : 'INSTRUCTOR',
    studentId: Number(row.id_alumno),
    userId: Number(row.id_alumno),
    instructorId: row.instructor === null ? null : Number(row.instructor),
  }, row.es_wushu))
  const person = `
    JOIN cursos c ON c.id_curso = clase.id_curso AND c.visibilidad <> 'TODOS'
    JOIN alumnos a ON a.id_alumno = p.id_alumno
    LEFT JOIN instructores i ON i.id_alumno = a.id_alumno AND a.es_instructor AND i.activo IS NOT FALSE
  `
  const fields = 'p.id_alumno::text, a.es_wushu, i.id_instructor::text AS instructor, c.visibilidad, clase.id_instructor, clase.creador_rol, clase.creador_id'
  const series = await unseen(`
    SELECT p.id_horario_recurrente::text AS id, ${fields}
    FROM participaciones_serie p JOIN horarios_recurrentes clase USING (id_horario_recurrente) ${person}
    WHERE ${column} = $1
  `)
  const classes = await unseen(`
    SELECT p.id_curso_agendado::text AS id, ${fields}
    FROM participaciones_evento p JOIN cursos_agendados clase USING (id_curso_agendado) ${person}
    WHERE ${column} = $1 AND clase.fecha_hora > (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')
  `)
  for (const [table, key, rows] of [['participaciones_serie', 'id_horario_recurrente', series], ['participaciones_evento', 'id_curso_agendado', classes]] as const) {
    if (!rows.length) continue
    await client.query(`
      DELETE FROM ${table} p USING unnest($1::bigint[], $2::bigint[]) AS fuera(id, id_alumno)
      WHERE p.${key} = fuera.id AND p.id_alumno = fuera.id_alumno
    `, [rows.map((row) => row.id), rows.map((row) => row.id_alumno)])
  }
  return { series: series.length, classes: classes.length }
}
