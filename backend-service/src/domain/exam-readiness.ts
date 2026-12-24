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
 * Alumnos activos «listos para examen»: todas las formas obligatorias de su grado (menos las
 * que el admin le ha eximido) y sus optativas aprobadas de ese grado están sabidas o al 100 %, tiene al menos
 * tantas optativas aprobadas como le pide el grado (una más por exención), y hay un grado siguiente en su estilo. Al aprobar,
 * el admin le sube de grado y la base de datos registra esas formas como sabidas. Con 0 optativas
 * (el valor de partida) el resultado es el mismo que antes de existir las optativas. Solo cuentan los
 * usuarios wushu: los demás no siguen el sistema de cinturones.
 */
export async function listExamReady(pool: Pool, studentId?: number): Promise<ExamReadyStudent[]> {
  const result = await pool.query<ExamReadyStudent>(`
    WITH required_forms AS (
      SELECT a.id_alumno, gf.id_forma, FALSE AS optativa
      FROM alumnos a
      JOIN grado_forma gf ON gf.id_grado = a.id_grado AND NOT gf.es_opcional
      WHERE a.activo AND a.es_wushu
        AND ($1::bigint IS NULL OR a.id_alumno = $1)
        AND NOT EXISTS (SELECT 1 FROM alumno_forma_omitida o WHERE o.id_alumno = a.id_alumno AND o.id_forma = gf.id_forma AND o.id_grado = gf.id_grado)
      UNION
      SELECT a.id_alumno, o.id_forma, TRUE AS optativa
      FROM alumnos a
      JOIN alumno_forma_optativa o ON o.id_alumno = a.id_alumno AND o.id_grado = a.id_grado AND o.estado = 'APROBADA'
      WHERE a.activo AND a.es_wushu
        AND ($1::bigint IS NULL OR a.id_alumno = $1)
    ), required AS (
      SELECT r.id_alumno, r.id_forma, r.optativa,
             EXISTS (SELECT 1 FROM alumno_forma af WHERE af.id_alumno = r.id_alumno AND af.id_forma = r.id_forma)
             OR EXISTS (SELECT 1 FROM alumno_forma_progreso p WHERE p.id_alumno = r.id_alumno AND p.id_forma = r.id_forma AND p.porcentaje = 100) AS done
      FROM required_forms r
    ), ready AS (
      SELECT r.id_alumno, count(DISTINCT r.id_forma)::int AS formas
      FROM required r
      JOIN alumnos a ON a.id_alumno = r.id_alumno
      JOIN grados g ON g.id_grado = a.id_grado
      GROUP BY r.id_alumno, g.id_grado
      HAVING bool_and(r.done) AND count(DISTINCT r.id_forma) FILTER (WHERE r.optativa) >= fn_optativas_requeridas(r.id_alumno, g.id_grado)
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
