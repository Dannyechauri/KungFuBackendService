CREATE OR REPLACE FUNCTION fn_participaciones_evento_proteger_pasadas()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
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

INSERT INTO excepciones_horario_recurrente (id_horario_recurrente, fecha_recurrencia)
SELECT id_horario_recurrente, fecha_recurrencia
FROM cursos_agendados
WHERE oculto_calendario AND NOT activo
  AND id_horario_recurrente IS NOT NULL AND fecha_recurrencia IS NOT NULL
ON CONFLICT DO NOTHING;

SELECT set_config('kungfu.delete_cancelled_event', 'true', true);
DELETE FROM inscripciones WHERE id_curso_agendado IN (
  SELECT id_curso_agendado FROM cursos_agendados WHERE oculto_calendario AND NOT activo
);
DELETE FROM participaciones_evento WHERE id_curso_agendado IN (
  SELECT id_curso_agendado FROM cursos_agendados WHERE oculto_calendario AND NOT activo
);
DELETE FROM cursos_agendados WHERE oculto_calendario AND NOT activo;
