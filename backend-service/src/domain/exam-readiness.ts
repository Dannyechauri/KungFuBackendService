import type { Pool } from 'pg'

export type ExamReadyStudent = {
  id_alumno: string
  alumno: string
  grado: string
  id_grado_siguiente: string
  grado_siguiente: string
  formas: number
}

/**
 * Alumnos activos «listos para examen»: todas las formas obligatorias de su grado (las que no se
 * le han omitido) están sabidas o al 100 %, y hay un grado siguiente en su estilo. Al aprobar, el
 * admin le sube de grado y la base de datos registra esas formas como sabidas.
 */
export async function listExamReady(pool: Pool, studentId?: number): Promise<ExamReadyStudent[]> {
  const result = await pool.query<ExamReadyStudent>(`
    WITH required AS (
      SELECT a.id_alumno, gf.id_forma,
             EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = a.id_alumno AND af.id_forma = gf.id_forma)
             OR EXISTS (SELECT 1 FROM alumno_forma_progreso p WHERE p.id_alumno = a.id_alumno AND p.id_forma = gf.id_forma AND p.porcentaje = 100) AS done
      FROM alumnos a
      JOIN grado_forma gf ON gf.id_grado = a.id_grado AND NOT gf.es_opcional
      WHERE a.activo
        AND ($1::bigint IS NULL OR a.id_alumno = $1)
        AND NOT EXISTS (SELECT 1 FROM alumno_forma_omitida o WHERE o.id_alumno = a.id_alumno AND o.id_forma = gf.id_forma)
    ), ready AS (
      SELECT id_alumno, count(*)::int AS formas FROM required GROUP BY id_alumno HAVING bool_and(done)
    )
    SELECT a.id_alumno::text, a.nombre AS alumno, g.nombre AS grado,
           ng.id_grado::text AS id_grado_siguiente, ng.nombre AS grado_siguiente, r.formas
    FROM ready r
    JOIN alumnos a ON a.id_alumno = r.id_alumno
    JOIN grados g ON g.id_grado = a.id_grado
    JOIN LATERAL (
      SELECT id_grado, nombre FROM grados n
      WHERE n.id_estilo = g.id_estilo AND n.orden_grado > g.orden_grado
      ORDER BY n.orden_grado LIMIT 1
    ) ng ON TRUE
    ORDER BY a.nombre
  `, [studentId ?? null])
  return result.rows
}
