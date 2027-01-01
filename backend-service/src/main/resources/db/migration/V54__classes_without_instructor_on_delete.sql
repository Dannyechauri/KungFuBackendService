-- Borrar a un instructor ya no borra sus clases: quedan «sin instructor» (también las pasadas, que
-- conservan su historial) hasta que el admin asigne a otro. Por eso el instructor de una clase o de un
-- horario habitual pasa a ser opcional, y al borrarlo se vacía en lugar de impedir el borrado.
ALTER TABLE cursos_agendados ALTER COLUMN id_instructor DROP NOT NULL;
ALTER TABLE horarios_recurrentes ALTER COLUMN id_instructor DROP NOT NULL;

ALTER TABLE cursos_agendados DROP CONSTRAINT IF EXISTS fk_cursos_agendados_instructor;
ALTER TABLE cursos_agendados
  ADD CONSTRAINT fk_cursos_agendados_instructor FOREIGN KEY (id_instructor) REFERENCES instructores(id_instructor) ON DELETE SET NULL;

ALTER TABLE horarios_recurrentes DROP CONSTRAINT IF EXISTS fk_horario_recurrente_instructor;
ALTER TABLE horarios_recurrentes
  ADD CONSTRAINT fk_horario_recurrente_instructor FOREIGN KEY (id_instructor) REFERENCES instructores(id_instructor) ON DELETE SET NULL;
