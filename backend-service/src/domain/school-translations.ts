import type { Pool } from 'pg'

import { inTransaction } from '../db/pool.js'

export type TranslationSection = 'cinturones' | 'estilos' | 'formas' | 'cursos' | 'salas' | 'clases'
export type SchoolText = { section: TranslationSection; field: 'nombre' | 'tema' | 'descripcion'; original: string; text: string | null }
export type TranslationChange = { original: string; text: string | null }
export type TranslationViewer = { role: 'ADMIN' | 'INSTRUCTOR' | 'USER'; studentId: number | null; instructorId: number | null }

// Cada texto que escribe la escuela y se ve en la app, con el curso al que pertenece si no lo ve todo el
// mundo (la visibilidad de un curso oculta su tema y sus descripciones, no su nombre). De las clases
// sueltas, solo las de los últimos dos meses en adelante.
const schoolTexts = `
  SELECT 'cinturones' AS section, 'nombre' AS field, nombre AS original, NULL::bigint AS id_curso, 1 AS orden FROM grados
  UNION ALL SELECT 'estilos', 'nombre', nombre, NULL, 2 FROM estilos
  UNION ALL SELECT 'estilos', 'descripcion', descripcion, NULL, 2 FROM estilos
  UNION ALL SELECT 'formas', 'nombre', nombre, NULL, 3 FROM formas
  UNION ALL SELECT 'formas', 'descripcion', descripcion, NULL, 4 FROM formas
  UNION ALL SELECT 'cursos', 'nombre', nombre, NULL, 5 FROM cursos
  UNION ALL SELECT 'cursos', 'tema', tema, id_curso, 6 FROM cursos
  UNION ALL SELECT 'cursos', 'descripcion', descripcion, id_curso, 7 FROM cursos
  UNION ALL SELECT 'salas', 'nombre', nombre, NULL, 8 FROM salas
  UNION ALL SELECT 'clases', 'descripcion', descripcion, id_curso, 9 FROM cursos_agendados
    WHERE NOT oculto_calendario AND fecha_hora > now() - interval '60 days'
  UNION ALL SELECT 'clases', 'descripcion', descripcion, id_curso, 9 FROM horarios_recurrentes WHERE activo
`

/** Todos los textos de la escuela, sin repetir, con su traducción si la tienen. Para la página del admin. */
export async function listSchoolTexts(pool: Pool, language: string): Promise<SchoolText[]> {
  const result = await pool.query<SchoolText>(`
    SELECT textos.section, textos.field, textos.original, t.texto AS text
    FROM (
      SELECT DISTINCT ON (btrim(original)) section, field, btrim(original) AS original, orden
      FROM (${schoolTexts}) origen
      WHERE btrim(original) <> ''
      ORDER BY btrim(original), orden
    ) textos
    LEFT JOIN traducciones t ON t.idioma = $1 AND md5(t.original) = md5(textos.original)
    ORDER BY textos.orden, textos.original
  `, [language])
  return result.rows
}

/** Las traducciones que necesita quien mira: castellano → su idioma. Sin las de textos que no puede ver. */
export async function translationsFor(pool: Pool, language: string, viewer: TranslationViewer): Promise<Record<string, string>> {
  const result = await pool.query<{ original: string; texto: string }>(`
    SELECT t.original, t.texto
    FROM traducciones t
    WHERE t.idioma = $1
      AND t.texto <> t.original
      AND EXISTS (
        SELECT 1
        FROM (${schoolTexts}) origen
        LEFT JOIN cursos c ON c.id_curso = origen.id_curso
        WHERE md5(btrim(origen.original)) = md5(t.original)
          AND (
            origen.id_curso IS NULL
            OR $2 = 'ADMIN'
            OR ($2 = 'INSTRUCTOR' AND c.visibilidad <> 'NADIE')
            OR EXISTS (SELECT 1 FROM cursos_agendados ca WHERE ca.id_curso = c.id_curso AND ca.id_instructor = $4::bigint)
            OR ($2 = 'USER' AND (
              c.visibilidad = 'TODOS'
              OR c.visibilidad = (SELECT CASE WHEN a.es_wushu THEN 'WUSHU' ELSE 'NO_WUSHU' END FROM alumnos a WHERE a.id_alumno = $3::bigint)
            ))
          )
      )
  `, [language, viewer.role, viewer.studentId, viewer.instructorId])
  return Object.fromEntries(result.rows.map((row) => [row.original, row.texto]))
}

/** Guarda varias a la vez. Sin texto, se quita la traducción y vuelve a verse el castellano. */
export async function saveTranslations(pool: Pool, language: string, changes: TranslationChange[]) {
  await inTransaction(pool, async (client) => {
    for (const change of changes) {
      const original = change.original.trim()
      const text = change.text?.trim()
      if (!text) {
        await client.query('DELETE FROM traducciones WHERE idioma = $1 AND md5(original) = md5($2::text)', [language, original])
        continue
      }
      await client.query(`
        INSERT INTO traducciones (idioma, original, texto) VALUES ($1, $2::text, $3)
        ON CONFLICT (idioma, md5(original)) DO UPDATE SET texto = EXCLUDED.texto, fecha_actualizacion = CURRENT_TIMESTAMP
      `, [language, original, text])
    }
  })
  return { saved: changes.length }
}
