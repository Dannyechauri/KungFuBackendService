ALTER TABLE grados
ADD COLUMN id_estilo BIGINT,
ADD CONSTRAINT fk_grado_estilo
    FOREIGN KEY (id_estilo) REFERENCES estilos(id_estilo);

ALTER TABLE alumnos
ADD COLUMN id_estilo_principal BIGINT,
ADD CONSTRAINT fk_alumno_estilo_principal
    FOREIGN KEY (id_estilo_principal) REFERENCES estilos(id_estilo);

CREATE INDEX idx_grados_estilo ON grados(id_estilo);
CREATE INDEX idx_alumnos_estilo_principal ON alumnos(id_estilo_principal);
