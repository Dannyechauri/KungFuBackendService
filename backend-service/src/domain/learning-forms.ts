import type { Pool } from 'pg'

import { ApiError } from '../errors.js'

/**
 * Formas que un alumno está aprendiendo. Las de su cinturón actual (obligatorias no eximidas y optativas
 * aprobadas) las puede empezar él. Las demás que tengan avance son sus opcionales: de cualquier estilo,
 * sin cinturón y sin contar para el examen; las añade y las quita el admin, y siguen al subir de cinturón.
 * No hay tabla ni marca aparte: opcional es la forma con avance que no es del cinturón.
 */
export const isBeltForm = (student: string, form: string) => `(
  EXISTS (
    SELECT 1 FROM alumnos dueno
    JOIN grado_forma gf ON gf.id_grado = dueno.id_grado AND NOT gf.es_opcional
    WHERE dueno.id_alumno = ${student} AND gf.id_forma = ${form}
      AND NOT EXISTS (
        SELECT 1 FROM alumno_forma_omitida x
        WHERE x.id_alumno = dueno.id_alumno AND x.id_forma = gf.id_forma AND x.id_grado = gf.id_grado
      )
  )
  OR EXISTS (
    SELECT 1 FROM alumnos dueno
    JOIN alumno_forma_optativa o ON o.id_alumno = dueno.id_alumno AND o.id_grado = dueno.id_grado AND o.estado = 'APROBADA'
    WHERE dueno.id_alumno = ${student} AND o.id_forma = ${form}
  )
)`

/** Guarda el avance de una forma del cinturón (empezándola si hace falta) o de una opcional ya añadida. */
export async function saveFormProgress(pool: Pool, studentId: number | string, formId: number | string, percent: number) {
  const state = await pool.query<{ sabida: boolean; del_cinturon: boolean }>(`
    SELECT EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = $1 AND af.id_forma = $2) AS sabida,
           ${isBeltForm('$1', '$2')} AS del_cinturon
  `, [studentId, formId])
  if (state.rows[0]!.sabida) throw new ApiError(409, 'Esa forma ya figura como sabida.')
  const saved = await pool.query<{ porcentaje: number; fecha_actualizacion: string }>(state.rows[0]!.del_cinturon ? `
    INSERT INTO alumno_forma_progreso (id_alumno, id_forma, porcentaje) VALUES ($1, $2, $3)
    ON CONFLICT (id_alumno, id_forma) DO UPDATE SET porcentaje = EXCLUDED.porcentaje, fecha_actualizacion = CURRENT_TIMESTAMP
    RETURNING porcentaje, to_char(fecha_actualizacion, 'YYYY-MM-DD') AS fecha_actualizacion
  ` : `
    UPDATE alumno_forma_progreso SET porcentaje = $3, fecha_actualizacion = CURRENT_TIMESTAMP
    WHERE id_alumno = $1 AND id_forma = $2
    RETURNING porcentaje, to_char(fecha_actualizacion, 'YYYY-MM-DD') AS fecha_actualizacion
  `, [studentId, formId, percent])
  const row = saved.rows[0]
  if (!row) throw new ApiError(404, 'Esa forma no está entre las que aprende este alumno.')
  return { percent: Number(row.porcentaje), updatedOn: row.fecha_actualizacion }
}

/** El admin añade opcionales al 0 %. Las que ya sabe, ya aprende o le pide su cinturón se dejan como están. */
export async function addOptionalForms(pool: Pool, studentId: number, formIds: number[]) {
  const student = await pool.query('SELECT 1 FROM alumnos WHERE id_alumno = $1', [studentId])
  if (!student.rowCount) throw new ApiError(404, 'No se encontró el alumno.')
  const ids = [...new Set(formIds)]
  const existing = await pool.query('SELECT 1 FROM formas WHERE id_forma = ANY($1::bigint[])', [ids])
  if (existing.rowCount !== ids.length) throw new ApiError(404, 'Alguna de las formas no existe.')
  const added = await pool.query<{ id_forma: string }>(`
    INSERT INTO alumno_forma_progreso (id_alumno, id_forma, porcentaje)
    SELECT $1, f.id_forma, 0
    FROM formas f
    WHERE f.id_forma = ANY($2::bigint[])
      AND NOT EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = $1 AND af.id_forma = f.id_forma)
      AND NOT ${isBeltForm('$1', 'f.id_forma')}
    ON CONFLICT (id_alumno, id_forma) DO NOTHING
    RETURNING id_forma::text
  `, [studentId, ids])
  return { added: added.rows.map((row) => row.id_forma) }
}

/** El admin quita una opcional, con su avance. */
export async function removeOptionalForm(pool: Pool, studentId: number, formId: number) {
  const removed = await pool.query(
    `DELETE FROM alumno_forma_progreso WHERE id_alumno = $1 AND id_forma = $2 AND NOT ${isBeltForm('$1', '$2')}`,
    [studentId, formId],
  )
  if (!removed.rowCount) throw new ApiError(404, 'Esa forma no es una opcional de este alumno.')
  return { formId, removed: true }
}

/** El alumno deja de aprender una forma de su cinturón. Las opcionales se las puso la escuela y solo ella las quita. */
export async function stopLearningForm(pool: Pool, studentId: number, formId: number) {
  const removed = await pool.query(
    `DELETE FROM alumno_forma_progreso WHERE id_alumno = $1 AND id_forma = $2 AND ${isBeltForm('$1', '$2')}`,
    [studentId, formId],
  )
  if (removed.rowCount) return { formId, removed: true }
  const optional = await pool.query('SELECT 1 FROM alumno_forma_progreso WHERE id_alumno = $1 AND id_forma = $2', [studentId, formId])
  if (optional.rowCount) throw new ApiError(409, 'Esta forma opcional te la añadió la escuela: pídele que la quite.')
  throw new ApiError(404, 'No estabas aprendiendo esa forma.')
}
