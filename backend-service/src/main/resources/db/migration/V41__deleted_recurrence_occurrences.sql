CREATE TABLE excepciones_horario_recurrente (
    id_horario_recurrente BIGINT NOT NULL REFERENCES horarios_recurrentes(id_horario_recurrente) ON DELETE CASCADE,
    fecha_recurrencia DATE NOT NULL,
    PRIMARY KEY (id_horario_recurrente, fecha_recurrencia)
);
