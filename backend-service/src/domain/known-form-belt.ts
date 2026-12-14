/**
 * Cinturón al que pertenece cada forma sabida, para el currículum marcial: el de la optativa aprobada
 * del alumno si lo es; si no, el cinturón del estilo de la forma donde es obligatoria u opcional (el
 * más bajo). Formas fuera de cualquier currículo quedan sin cinturón. Espera los alias `af` (fila de
 * alumno_forma) y `f` (formas) en la consulta que lo usa.
 */
export const knownFormBeltJoin = `
  LEFT JOIN LATERAL (
    SELECT cinturon.id_grado, cinturon.nombre, cinturon.orden_grado, cinturon.color_cinturon, cinturon.tipo
    FROM (
      SELECT g.id_grado, g.nombre, g.orden_grado, g.color_cinturon, 'optativa' AS tipo, 0 AS prioridad
      FROM alumno_forma_optativa o
      JOIN grados g ON g.id_grado = o.id_grado
      WHERE o.id_alumno = af.id_alumno AND o.id_forma = af.id_forma AND o.estado = 'APROBADA'
      UNION ALL
      SELECT g.id_grado, g.nombre, g.orden_grado, g.color_cinturon,
             CASE WHEN gf.es_opcional THEN 'opcional' ELSE 'obligatoria' END, CASE WHEN gf.es_opcional THEN 2 ELSE 1 END
      FROM grado_forma gf
      JOIN grados g ON g.id_grado = gf.id_grado
      WHERE gf.id_forma = af.id_forma AND g.id_estilo = f.id_estilo
    ) cinturon
    ORDER BY cinturon.prioridad, cinturon.orden_grado
    LIMIT 1
  ) cinturon ON TRUE
`

export type KnownFormBeltRow = {
  cinturon_id: string | null
  cinturon_nombre: string | null
  cinturon_orden: number | null
  cinturon_color: string | null
  cinturon_tipo: 'obligatoria' | 'optativa' | 'opcional' | null
}

export const knownFormBeltColumns = `
  cinturon.id_grado::text AS cinturon_id, cinturon.nombre AS cinturon_nombre, cinturon.orden_grado AS cinturon_orden,
  cinturon.color_cinturon AS cinturon_color, cinturon.tipo AS cinturon_tipo
`

export function presentKnownFormBelt(row: KnownFormBeltRow) {
  return row.cinturon_id === null ? null : {
    id: Number(row.cinturon_id),
    name: row.cinturon_nombre!,
    order: Number(row.cinturon_orden),
    beltColor: row.cinturon_color,
    kind: row.cinturon_tipo!,
  }
}
