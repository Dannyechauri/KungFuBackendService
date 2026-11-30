-- El orden de un grado es propio de cada estilo: dos estilos pueden tener un grado con el mismo número.
ALTER TABLE grados DROP CONSTRAINT IF EXISTS grados_orden_grado_key;
ALTER TABLE grados
ADD CONSTRAINT uk_grados_estilo_orden UNIQUE (id_estilo, orden_grado);

-- Un ascenso solo se avisa cuando el alumno sube de grado dentro del mismo estilo.
CREATE OR REPLACE FUNCTION registrar_aviso_ascenso_alumno()
RETURNS TRIGGER AS $$
DECLARE
  old_grade RECORD;
  new_grade RECORD;
BEGIN
  IF NEW.id_grado IS NOT DISTINCT FROM OLD.id_grado THEN
    RETURN NEW;
  END IF;

  SELECT orden_grado, nombre, id_estilo INTO old_grade
  FROM grados WHERE id_grado = OLD.id_grado;
  SELECT orden_grado, nombre, id_estilo INTO new_grade
  FROM grados WHERE id_grado = NEW.id_grado;

  IF new_grade.id_estilo = old_grade.id_estilo AND new_grade.orden_grado > old_grade.orden_grado THEN
    INSERT INTO avisos_ascenso (id_alumno, grado_anterior, grado_nuevo, orden_anterior, orden_nuevo)
    VALUES (NEW.id_alumno, old_grade.nombre, new_grade.nombre, old_grade.orden_grado, new_grade.orden_grado);
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
