CREATE TABLE alumno_forma_omitida (
  id_alumno BIGINT NOT NULL REFERENCES alumnos(id_alumno) ON DELETE CASCADE,
  id_forma BIGINT NOT NULL REFERENCES formas(id_forma) ON DELETE CASCADE,
  PRIMARY KEY (id_alumno, id_forma)
);

CREATE OR REPLACE FUNCTION fn_alumnos_sync_formas_obligatorias()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  new_grade_order INTEGER;
  new_grade_style BIGINT;
  old_grade_order INTEGER;
  old_grade_style BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id_grado IS NOT DISTINCT FROM OLD.id_grado THEN
    RETURN NULL;
  END IF;

  SELECT orden_grado, id_estilo
  INTO new_grade_order, new_grade_style
  FROM grados
  WHERE id_grado = NEW.id_grado;

  IF new_grade_order IS NULL OR new_grade_style IS NULL THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.id_grado IS NOT NULL THEN
    SELECT orden_grado, id_estilo
    INTO old_grade_order, old_grade_style
    FROM grados
    WHERE id_grado = OLD.id_grado;

    IF old_grade_style = new_grade_style THEN
      IF new_grade_order <= old_grade_order THEN
        RETURN NULL;
      END IF;
    ELSE
      old_grade_order := NULL;
    END IF;
  END IF;

  INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida)
  SELECT DISTINCT NEW.id_alumno, gf.id_forma, CURRENT_DATE
  FROM grado_forma gf
  JOIN grados g ON g.id_grado = gf.id_grado
  JOIN formas f ON f.id_forma = gf.id_forma
  WHERE g.id_estilo = new_grade_style
    AND f.id_estilo = new_grade_style
    AND g.orden_grado < new_grade_order
    AND (old_grade_order IS NULL OR g.orden_grado >= old_grade_order)
    AND gf.es_opcional = FALSE
    AND NOT EXISTS (
      SELECT 1
      FROM alumno_forma_omitida omitida
      WHERE omitida.id_alumno = NEW.id_alumno
        AND omitida.id_forma = gf.id_forma
    )
  ON CONFLICT (id_alumno, id_forma) DO NOTHING;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_alumnos_sync_formas_obligatorias ON alumnos;
CREATE TRIGGER trg_alumnos_sync_formas_obligatorias
AFTER INSERT OR UPDATE OF id_grado ON alumnos
FOR EACH ROW
EXECUTE FUNCTION fn_alumnos_sync_formas_obligatorias();
