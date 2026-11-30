-- La especialidad del instructor pasa de texto libre a un estilo.
ALTER TABLE instructores
ADD COLUMN id_estilo_especialidad BIGINT,
ADD CONSTRAINT fk_instructor_estilo_especialidad
    FOREIGN KEY (id_estilo_especialidad) REFERENCES estilos(id_estilo);

-- Se conserva el primer estilo mencionado en el texto anterior; si no coincide con
-- ninguno, se usa el estilo principal del alumno enlazado.
UPDATE instructores i
SET id_estilo_especialidad = COALESCE(
  (
    SELECT e.id_estilo
    FROM estilos e
    WHERE i.especialidad IS NOT NULL
      AND position(lower(e.nombre) IN lower(i.especialidad)) > 0
    ORDER BY position(lower(e.nombre) IN lower(i.especialidad)), length(e.nombre) DESC
    LIMIT 1
  ),
  (SELECT a.id_estilo_principal FROM alumnos a WHERE a.id_alumno = i.id_alumno)
);

ALTER TABLE instructores DROP COLUMN especialidad;

CREATE INDEX idx_instructores_estilo_especialidad ON instructores(id_estilo_especialidad);

-- Un instructor nuevo hereda como especialidad el estilo principal de su alumno.
CREATE OR REPLACE FUNCTION alumnos_sincronizar_instructor()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.es_instructor AND NEW.activo THEN
    UPDATE instructores
    SET activo = TRUE, nombre = NEW.nombre
    WHERE id_alumno = NEW.id_alumno;
    IF NOT FOUND THEN
      INSERT INTO instructores (nombre, fecha_contratacion, activo, id_alumno, id_estilo_especialidad)
      VALUES (NEW.nombre, CURRENT_DATE, TRUE, NEW.id_alumno, NEW.id_estilo_principal);
    END IF;
  ELSE
    UPDATE instructores
    SET activo = FALSE, nombre = NEW.nombre
    WHERE id_alumno = NEW.id_alumno;
  END IF;
  RETURN NULL;
END
$$;
