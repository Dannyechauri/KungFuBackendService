ALTER TABLE alumnos
  ADD COLUMN practica_kung_fu BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE cursos
  ADD COLUMN publico_alumnos VARCHAR(12) NOT NULL DEFAULT 'KUNG_FU',
  ADD COLUMN publico_instructores VARCHAR(12) NOT NULL DEFAULT 'KUNG_FU',
  ADD CONSTRAINT ck_cursos_publico_alumnos CHECK (publico_alumnos IN ('KUNG_FU', 'OTROS', 'AMBOS')),
  ADD CONSTRAINT ck_cursos_publico_instructores CHECK (publico_instructores IN ('KUNG_FU', 'OTROS', 'AMBOS'));

CREATE FUNCTION fn_publico_admite(publico TEXT, practica BOOLEAN)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT publico = 'AMBOS' OR (practica AND publico = 'KUNG_FU') OR (NOT practica AND publico = 'OTROS');
$$;

CREATE FUNCTION fn_usuario_ve_curso(curso BIGINT, rol TEXT, alumno BIGINT, instructor BIGINT)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT COALESCE((
    SELECT rol = 'ADMIN'
      OR (rol = 'USER' AND fn_publico_admite(c.publico_alumnos, a.practica_kung_fu))
      OR (rol = 'INSTRUCTOR' AND (
        fn_publico_admite(c.publico_instructores, a.practica_kung_fu)
        OR EXISTS (SELECT 1 FROM cursos_agendados ca WHERE ca.id_curso = c.id_curso AND ca.id_instructor = instructor)
        OR EXISTS (SELECT 1 FROM horarios_recurrentes hr WHERE hr.id_curso = c.id_curso AND hr.id_instructor = instructor)
      ))
    FROM cursos c
    LEFT JOIN alumnos a ON a.id_alumno = alumno
    WHERE c.id_curso = curso
  ), FALSE);
$$;
