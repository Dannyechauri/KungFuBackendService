-- Al activar «Apuntarme», los alumnos no ven cuánta gente va a cada clase salvo que el admin lo elija
-- en esa clase u horario (pensado para cursos y eventos especiales). Siguen sabiendo si está completa.
-- Hasta ahora apuntarse estaba oculto y todas tenían el valor por defecto, así que se ponen a cero.
ALTER TABLE cursos_agendados ALTER COLUMN mostrar_asistentes SET DEFAULT FALSE;
ALTER TABLE horarios_recurrentes ALTER COLUMN mostrar_asistentes SET DEFAULT FALSE;
UPDATE cursos_agendados SET mostrar_asistentes = FALSE WHERE mostrar_asistentes;
UPDATE horarios_recurrentes SET mostrar_asistentes = FALSE WHERE mostrar_asistentes;
