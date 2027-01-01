import type { Pool, PoolClient } from 'pg'

import { inTransaction } from '../db/pool.js'
import { ApiError } from '../errors.js'
import { isBeltForm } from './learning-forms.js'

export type ElectiveStatus = 'PENDIENTE' | 'APROBADA'

export type ElectiveSlot = {
  gradeId: number
  name: string
  beltColor: string
  order: number
  current: boolean
  /** Número de optativas que le pide el cinturón: las del cinturón más una por cada obligatoria eximida. */
  required: number
  /** Obligatorias de este cinturón de las que el admin le ha eximido. */
  exemptions: { formId: number; name: string; style: string }[]
  electives: {
    formId: number
    name: string
    style: string
    status: ElectiveStatus
    known: boolean
    requestedOn: string
    reviewedOn: string | null
  }[]
}

export type ElectiveCandidate = { formId: number; name: string; style: string; known: boolean }

export type PendingElectiveRequest = {
  studentId: number
  student: string
  gradeId: number
  grade: string
  formId: number
  form: string
  style: string
  requestedOn: string
}

// Las reglas viven en la base de datos (V50 y V55); aquí solo se traducen sus avisos a respuestas HTTP.
function translateRuleError(error: unknown): never {
  const code = (error as { code?: string }).code
  if (code === 'WU001' || code === 'WU002' || code === 'WU003') throw new ApiError(409, (error as Error).message)
  if (code === '23505') throw new ApiError(409, 'Esa forma ya es optativa en otro cinturón de este alumno.')
  throw error
}

async function requireStudent(pool: Pool, studentId: number) {
  const result = await pool.query<{ orden_grado: number | null; id_estilo: string | null }>(`
    SELECT g.orden_grado, g.id_estilo::text
    FROM alumnos a
    LEFT JOIN grados g ON g.id_grado = a.id_grado
    WHERE a.id_alumno = $1
  `, [studentId])
  const student = result.rows[0]
  if (!student) throw new ApiError(404, 'No se encontró el alumno.')
  return student
}

/** Cinturones del alumno (los superados y el actual, de su estilo) con sus optativas. */
export async function listElectiveSlots(pool: Pool, studentId: number): Promise<ElectiveSlot[]> {
  await requireStudent(pool, studentId)
  const grades = await pool.query<{
    id_grado: string
    nombre: string
    color_cinturon: string
    orden_grado: number
    actual: boolean
    formas_optativas: number
  }>(`
    SELECT g.id_grado::text, g.nombre, g.color_cinturon, g.orden_grado,
           g.id_grado = a.id_grado AS actual,
           fn_optativas_requeridas(a.id_alumno, g.id_grado) AS formas_optativas
    FROM alumnos a
    JOIN grados actual ON actual.id_grado = a.id_grado
    JOIN grados g ON g.id_estilo = actual.id_estilo AND g.orden_grado <= actual.orden_grado
    WHERE a.id_alumno = $1
    ORDER BY g.orden_grado
  `, [studentId])
  const electives = await pool.query<{
    id_grado: string
    id_forma: string
    nombre: string
    estilo: string
    estado: ElectiveStatus
    sabida: boolean
    fecha_solicitud: string
    fecha_revision: string | null
  }>(`
    SELECT o.id_grado::text, o.id_forma::text, f.nombre, e.nombre AS estilo, o.estado,
           EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = o.id_alumno AND af.id_forma = o.id_forma) AS sabida,
           to_char(o.fecha_solicitud AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS fecha_solicitud,
           to_char(o.fecha_revision AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS fecha_revision
    FROM alumno_forma_optativa o
    JOIN formas f ON f.id_forma = o.id_forma
    JOIN estilos e ON e.id_estilo = f.id_estilo
    WHERE o.id_alumno = $1
    ORDER BY o.fecha_solicitud, f.nombre
  `, [studentId])
  const exemptions = await pool.query<{ id_grado: string; id_forma: string; nombre: string; estilo: string }>(`
    SELECT o.id_grado::text, o.id_forma::text, f.nombre, e.nombre AS estilo
    FROM alumno_forma_omitida o
    JOIN grado_forma gf ON gf.id_grado = o.id_grado AND gf.id_forma = o.id_forma AND NOT gf.es_opcional
    JOIN formas f ON f.id_forma = o.id_forma
    JOIN estilos e ON e.id_estilo = f.id_estilo
    WHERE o.id_alumno = $1
    ORDER BY f.nombre
  `, [studentId])

  return grades.rows.map((grade) => ({
    gradeId: Number(grade.id_grado),
    name: grade.nombre,
    beltColor: grade.color_cinturon,
    order: grade.orden_grado,
    current: grade.actual,
    required: Number(grade.formas_optativas),
    exemptions: exemptions.rows
      .filter((row) => row.id_grado === grade.id_grado)
      .map((row) => ({ formId: Number(row.id_forma), name: row.nombre, style: row.estilo })),
    electives: electives.rows
      .filter((row) => row.id_grado === grade.id_grado)
      .map((row) => ({
        formId: Number(row.id_forma),
        name: row.nombre,
        style: row.estilo,
        status: row.estado,
        known: row.sabida,
        requestedOn: row.fecha_solicitud,
        reviewedOn: row.fecha_revision,
      })),
  }))
}

/**
 * Formas que el alumno podría poner como optativa en ese cinturón: de cualquier estilo, salvo las
 * obligatorias del estilo del cinturón y las que ya son optativas suyas. Primero las que ya sabe.
 */
export async function listElectiveCandidates(pool: Pool, studentId: number, gradeId: number): Promise<ElectiveCandidate[]> {
  await requireStudent(pool, studentId)
  const result = await pool.query<{ id_forma: string; nombre: string; estilo: string; sabida: boolean }>(`
    SELECT f.id_forma::text, f.nombre, e.nombre AS estilo,
           EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = $1 AND af.id_forma = f.id_forma) AS sabida
    FROM formas f
    JOIN estilos e ON e.id_estilo = f.id_estilo
    WHERE NOT EXISTS (
        SELECT 1
        FROM grado_forma gf
        JOIN grados g ON g.id_grado = gf.id_grado
        WHERE gf.id_forma = f.id_forma
          AND gf.es_opcional = FALSE
          AND g.id_estilo = (SELECT id_estilo FROM grados WHERE id_grado = $2)
      )
      AND NOT EXISTS (
        SELECT 1 FROM alumno_forma_optativa o JOIN grados og ON og.id_grado = o.id_grado
        WHERE o.id_alumno = $1 AND o.id_forma = f.id_forma AND og.id_estilo = (SELECT id_estilo FROM grados WHERE id_grado = $2)
      )
    ORDER BY sabida DESC, e.nombre, f.nombre
  `, [studentId, gradeId])
  return result.rows.map((row) => ({ formId: Number(row.id_forma), name: row.nombre, style: row.estilo, known: row.sabida }))
}

async function requireForm(pool: Pool, formId: number) {
  const form = await pool.query('SELECT 1 FROM formas WHERE id_forma = $1', [formId])
  if (!form.rowCount) throw new ApiError(404, 'No se encontró la forma.')
}

/** Guarda una optativa. Si la forma lo era en un cinturón de un estilo que ya no es el suyo, aquello deja de contar. */
async function saveElective(client: PoolClient, studentId: number, gradeId: number, formId: number, status: ElectiveStatus) {
  await client.query(`
    DELETE FROM alumno_forma_optativa o USING grados vieja, grados nueva
    WHERE o.id_alumno = $1 AND o.id_forma = $3 AND vieja.id_grado = o.id_grado AND nueva.id_grado = $2
      AND vieja.id_estilo <> nueva.id_estilo
  `, [studentId, gradeId, formId])
  await client.query(`
    INSERT INTO alumno_forma_optativa (id_alumno, id_grado, id_forma, estado, fecha_revision)
    VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'APROBADA' THEN CURRENT_TIMESTAMP END)
  `, [studentId, gradeId, formId, status])
}

/** El alumno pide una optativa para un cinturón ya superado; queda pendiente hasta que el admin decida. */
export async function requestElective(pool: Pool, studentId: number, gradeId: number, formId: number) {
  const student = await requireStudent(pool, studentId)
  await requireForm(pool, formId)
  const grade = await pool.query<{ orden_grado: number; id_estilo: string }>(
    'SELECT orden_grado, id_estilo::text FROM grados WHERE id_grado = $1',
    [gradeId],
  )
  const slot = grade.rows[0]
  if (!slot) throw new ApiError(404, 'No se encontró el cinturón.')
  if (student.orden_grado === null || slot.id_estilo !== student.id_estilo || slot.orden_grado >= student.orden_grado) {
    throw new ApiError(409, 'Solo puedes pedir optativas de cinturones que ya has superado.')
  }
  try {
    await inTransaction(pool, (client) => saveElective(client, studentId, gradeId, formId, 'PENDIENTE'))
  } catch (error) {
    translateRuleError(error)
  }
  return { gradeId, formId, status: 'PENDIENTE' as const }
}

/** El admin pone una optativa en cualquier cinturón del alumno (actual o superado). */
export async function assignElective(pool: Pool, studentId: number, gradeId: number, formId: number) {
  await requireStudent(pool, studentId)
  await requireForm(pool, formId)
  const grade = await pool.query('SELECT 1 FROM grados WHERE id_grado = $1', [gradeId])
  if (!grade.rowCount) throw new ApiError(404, 'No se encontró el cinturón.')
  try {
    await inTransaction(pool, (client) => saveElective(client, studentId, gradeId, formId, 'APROBADA'))
  } catch (error) {
    translateRuleError(error)
  }
  await noteCurriculumIfComplete(pool, studentId, gradeId)
  return { gradeId, formId, status: 'APROBADA' as const }
}

/**
 * Si ya no le falta ninguna optativa de los cinturones superados (todas aceptadas), deja el aviso de
 * «currículum completo» para que lo vea una vez. Solo se llama tras aceptar o poner una de esas, así
 * que justo antes le faltaba alguna: si ya lo había visto (p. ej. la escuela subió después las
 * optativas de un cinturón y ahora las ha vuelto a completar), el aviso vuelve a salir.
 */
async function noteCurriculumIfComplete(pool: Pool, studentId: number, gradeId: number) {
  await pool.query(`
    INSERT INTO avisos_curriculo_completo (id_alumno)
    SELECT a.id_alumno
    FROM alumnos a
    JOIN grados actual ON actual.id_grado = a.id_grado
    JOIN grados aceptada ON aceptada.id_grado = $2
    WHERE a.id_alumno = $1
      -- Lo aceptado es de un cinturón ya superado y había optativas que completar en esos cinturones.
      AND aceptada.orden_grado < actual.orden_grado
      AND EXISTS (
        SELECT 1 FROM grados g
        WHERE g.id_estilo = actual.id_estilo AND g.orden_grado < actual.orden_grado
          AND fn_optativas_requeridas(a.id_alumno, g.id_grado) > 0
      )
      AND NOT EXISTS (
        SELECT 1
        FROM grados g
        WHERE g.id_estilo = actual.id_estilo
          AND g.orden_grado < actual.orden_grado
          AND fn_optativas_requeridas(a.id_alumno, g.id_grado) > (
            SELECT count(*) FROM alumno_forma_optativa o
            WHERE o.id_alumno = a.id_alumno AND o.id_grado = g.id_grado AND o.estado = 'APROBADA'
          )
      )
    ON CONFLICT (id_alumno) DO UPDATE SET fecha_creacion = CURRENT_TIMESTAMP, fecha_confirmacion = NULL
  `, [studentId, gradeId])
}

/** Si el alumno tiene pendiente de ver el aviso de currículum completo. */
export async function hasCurriculumNotice(pool: Pool, studentId: number) {
  const result = await pool.query('SELECT 1 FROM avisos_curriculo_completo WHERE id_alumno = $1 AND fecha_confirmacion IS NULL', [studentId])
  return Boolean(result.rowCount)
}

export async function acknowledgeCurriculumNotice(pool: Pool, studentId: number) {
  await pool.query('UPDATE avisos_curriculo_completo SET fecha_confirmacion = CURRENT_TIMESTAMP WHERE id_alumno = $1 AND fecha_confirmacion IS NULL', [studentId])
  return { acknowledged: true }
}

// Una petición vale mientras el cinturón siga siendo uno superado de su estilo: si le cambian de estilo o le
// bajan de cinturón, deja de salir y no se puede aceptar.
const stillPassedBelt = `
  EXISTS (
    SELECT 1 FROM alumnos dueno
    JOIN grados actual ON actual.id_grado = dueno.id_grado
    JOIN grados pedido ON pedido.id_grado = o.id_grado
    WHERE dueno.id_alumno = o.id_alumno AND pedido.id_estilo = actual.id_estilo AND pedido.orden_grado < actual.orden_grado
  )`

/** El admin acepta una petición pendiente. */
export async function approveElective(pool: Pool, studentId: number, formId: number) {
  const result = await pool.query<{ id_grado: string }>(`
    UPDATE alumno_forma_optativa o
    SET estado = 'APROBADA', fecha_revision = CURRENT_TIMESTAMP
    WHERE id_alumno = $1 AND id_forma = $2 AND estado = 'PENDIENTE' AND ${stillPassedBelt}
    RETURNING id_grado::text
  `, [studentId, formId])
  if (!result.rows[0]) throw new ApiError(404, 'No hay ninguna petición pendiente de esa optativa.')
  await noteCurriculumIfComplete(pool, studentId, Number(result.rows[0].id_grado))
  return { gradeId: Number(result.rows[0].id_grado), formId, status: 'APROBADA' as const }
}

/**
 * El admin rechaza una petición pendiente o quita una optativa aprobada; el hueco queda libre. Si la
 * forma ya constaba como sabida, sigue sabida: quitar la optativa no borra lo aprendido.
 */
export async function removeElective(pool: Pool, studentId: number, formId: number) {
  const result = await pool.query<{ estado: ElectiveStatus }>(
    'DELETE FROM alumno_forma_optativa WHERE id_alumno = $1 AND id_forma = $2 RETURNING estado',
    [studentId, formId],
  )
  if (!result.rows[0]) throw new ApiError(404, 'Esa forma no es optativa de este alumno.')
  // Si la había empezado, sigue como opcional suya; sin avance no queda nada que conservar.
  if (result.rows[0].estado === 'APROBADA') {
    await pool.query(`DELETE FROM alumno_forma_progreso WHERE id_alumno = $1 AND id_forma = $2 AND porcentaje = 0 AND NOT ${isBeltForm('$1', '$2')}`, [studentId, formId])
  }
  return { formId, removed: true, wasPending: result.rows[0].estado === 'PENDIENTE' }
}

/**
 * El admin exime al alumno de una obligatoria de su cinturón actual («no la hará») o de uno superado
 * («se omitió»): deja de constar como sabida y el cinturón le pide una optativa más. La sustituta se
 * puede poner a la vez; sin ella queda el hueco. Todo o nada: si la sustituta no vale, no se exime.
 */
export async function exemptMandatoryForm(pool: Pool, studentId: number, gradeId: number, formId: number, substituteFormId: number | null) {
  await inTransaction(pool, async (client) => {
    const student = await client.query('SELECT 1 FROM alumnos WHERE id_alumno = $1 FOR UPDATE', [studentId])
    if (!student.rowCount) throw new ApiError(404, 'No se encontró el alumno.')
    const mandatory = await client.query(`
      SELECT 1
      FROM alumnos a
      JOIN grados actual ON actual.id_grado = a.id_grado
      JOIN grados g ON g.id_estilo = actual.id_estilo AND g.orden_grado <= actual.orden_grado
      JOIN grado_forma gf ON gf.id_grado = g.id_grado AND NOT gf.es_opcional
      WHERE a.id_alumno = $1 AND g.id_grado = $2 AND gf.id_forma = $3
    `, [studentId, gradeId, formId])
    if (!mandatory.rowCount) throw new ApiError(409, 'Solo se puede eximir de una obligatoria del cinturón actual o de uno ya superado.')
    const exempted = await client.query(`
      INSERT INTO alumno_forma_omitida (id_alumno, id_forma, id_grado) VALUES ($1, $2, $3)
      ON CONFLICT (id_alumno, id_forma) DO UPDATE SET id_grado = EXCLUDED.id_grado
        WHERE alumno_forma_omitida.id_grado IS NULL
    `, [studentId, formId, gradeId])
    if (!exempted.rowCount) throw new ApiError(409, 'Este alumno ya está eximido de esa forma.')
    await client.query('DELETE FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [studentId, formId])
    // No la va a hacer: sin su avance, para que no le quede como opcional.
    await client.query('DELETE FROM alumno_forma_progreso WHERE id_alumno = $1 AND id_forma = $2', [studentId, formId])
    if (substituteFormId !== null) {
      const form = await client.query('SELECT 1 FROM formas WHERE id_forma = $1', [substituteFormId])
      if (!form.rowCount) throw new ApiError(404, 'No se encontró la forma.')
      await saveElective(client, studentId, gradeId, substituteFormId, 'APROBADA').catch(translateRuleError)
    }
  })
  return { gradeId, formId, substituteFormId }
}

/**
 * El admin quita una forma que consta como sabida por error. Si era la optativa de un cinturón superado,
 * deja de serlo y su hueco queda libre; en el cinturón actual vuelve a quedar pendiente. Las obligatorias
 * de cinturones superados no se quitan sin más: se exime de ellas, para que conste por qué falta.
 */
export async function removeFromCurriculum(pool: Pool, studentId: number, formId: number) {
  return inTransaction(pool, async (client) => {
    const student = await client.query('SELECT 1 FROM alumnos WHERE id_alumno = $1 FOR UPDATE', [studentId])
    if (!student.rowCount) throw new ApiError(404, 'No se encontró el alumno.')
    const mandatory = await client.query(`
      SELECT 1
      FROM alumnos a
      JOIN grados actual ON actual.id_grado = a.id_grado
      JOIN grados g ON g.id_estilo = actual.id_estilo AND g.orden_grado < actual.orden_grado
      JOIN grado_forma gf ON gf.id_grado = g.id_grado AND NOT gf.es_opcional
      WHERE a.id_alumno = $1 AND gf.id_forma = $2
    `, [studentId, formId])
    if (mandatory.rowCount) throw new ApiError(409, 'Es obligatoria de un cinturón ya superado: exímele de ella.')
    const removed = await client.query('DELETE FROM alumno_forma WHERE id_alumno = $1 AND id_forma = $2', [studentId, formId])
    if (!removed.rowCount) throw new ApiError(404, 'Esa forma no consta como sabida.')
    const freed = await client.query<{ id_grado: string }>(`
      DELETE FROM alumno_forma_optativa o
      USING alumnos a, grados actual, grados g
      WHERE o.id_alumno = $1 AND o.id_forma = $2
        AND a.id_alumno = o.id_alumno AND actual.id_grado = a.id_grado AND g.id_grado = o.id_grado
        AND g.orden_grado < actual.orden_grado
      RETURNING o.id_grado::text
    `, [studentId, formId])
    // Si aún no ha visto el aviso de currículum completo, ya no es verdad.
    if (freed.rows[0]) await client.query('DELETE FROM avisos_curriculo_completo WHERE id_alumno = $1 AND fecha_confirmacion IS NULL', [studentId])
    return { formId, removed: true, freedGradeId: freed.rows[0] ? Number(freed.rows[0].id_grado) : null }
  })
}

/** Peticiones de optativas que esperan al admin, las más antiguas primero: de alumnos activos y que siguen siendo wushu. */
export async function listPendingElectiveRequests(pool: Pool): Promise<PendingElectiveRequest[]> {
  const result = await pool.query<{
    id_alumno: string
    alumno: string
    id_grado: string
    grado: string
    id_forma: string
    forma: string
    estilo: string
    fecha_solicitud: string
  }>(`
    SELECT o.id_alumno::text, a.nombre AS alumno, o.id_grado::text, g.nombre AS grado,
           o.id_forma::text, f.nombre AS forma, e.nombre AS estilo,
           to_char(o.fecha_solicitud AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS fecha_solicitud
    FROM alumno_forma_optativa o
    JOIN alumnos a ON a.id_alumno = o.id_alumno
    JOIN grados g ON g.id_grado = o.id_grado
    JOIN formas f ON f.id_forma = o.id_forma
    JOIN estilos e ON e.id_estilo = f.id_estilo
    WHERE o.estado = 'PENDIENTE' AND a.activo AND a.es_wushu AND ${stillPassedBelt}
    ORDER BY o.fecha_solicitud, a.nombre
  `)
  return result.rows.map((row) => ({
    studentId: Number(row.id_alumno),
    student: row.alumno,
    gradeId: Number(row.id_grado),
    grade: row.grado,
    formId: Number(row.id_forma),
    form: row.forma,
    style: row.estilo,
    requestedOn: row.fecha_solicitud,
  }))
}
