ALTER TABLE alumno_forma
  DROP CONSTRAINT fk_alumno_forma_alumno,
  ADD CONSTRAINT fk_alumno_forma_alumno
    FOREIGN KEY (id_alumno) REFERENCES alumnos(id_alumno) ON DELETE CASCADE;

ALTER TABLE inscripciones
  DROP CONSTRAINT fk_inscripcion_alumno,
  ADD CONSTRAINT fk_inscripcion_alumno
    FOREIGN KEY (id_alumno) REFERENCES alumnos(id_alumno) ON DELETE CASCADE,
  DROP CONSTRAINT fk_inscripcion_curso_agendado,
  ADD CONSTRAINT fk_inscripcion_curso_agendado
    FOREIGN KEY (id_curso_agendado) REFERENCES cursos_agendados(id_curso_agendado) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION fn_participaciones_evento_proteger_pasadas()
RETURNS TRIGGER AS $$
BEGIN
  IF current_setting('kungfu.delete_student', true) IS DISTINCT FROM 'true'
    AND EXISTS (
      SELECT 1 FROM cursos_agendados
      WHERE id_curso_agendado = OLD.id_curso_agendado
        AND fecha_hora <= (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')
        AND (activo OR current_setting('kungfu.delete_cancelled_event', true) IS DISTINCT FROM 'true')
    ) THEN
    RAISE EXCEPTION 'No se pueden borrar asistencias de fechas pasadas.'
      USING ERRCODE = '23001';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
