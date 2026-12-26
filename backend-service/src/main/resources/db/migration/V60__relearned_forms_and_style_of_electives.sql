-- Dos retoques en lo que se marca como sabido.
-- 1. Al subir de cinturón: una obligatoria que se quitó de las sabidas (sin eximir) y se ha vuelto a
--    aprender (100 %) consta otra vez como sabida. Las eximidas siguen sin constar.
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

  SELECT orden_grado, id_estilo INTO new_grade_order, new_grade_style FROM grados WHERE id_grado = NEW.id_grado;
  IF new_grade_order IS NULL OR new_grade_style IS NULL THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.id_grado IS NOT NULL THEN
    SELECT orden_grado, id_estilo INTO old_grade_order, old_grade_style FROM grados WHERE id_grado = OLD.id_grado;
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
        AND (omitida.id_grado IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM alumno_forma_progreso p
          WHERE p.id_alumno = NEW.id_alumno AND p.id_forma = gf.id_forma AND p.porcentaje = 100
        ))
    )
  ON CONFLICT (id_alumno, id_forma) DO NOTHING;

  INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida)
  SELECT NEW.id_alumno, o.id_forma, CURRENT_DATE
  FROM alumno_forma_optativa o
  JOIN grados g ON g.id_grado = o.id_grado
  WHERE o.id_alumno = NEW.id_alumno
    AND o.estado = 'APROBADA'
    AND g.id_estilo = new_grade_style
    AND g.orden_grado < new_grade_order
    AND (old_grade_order IS NULL OR g.orden_grado >= old_grade_order)
  ON CONFLICT (id_alumno, id_forma) DO NOTHING;

  RETURN NULL;
END;
$$;

-- 2. Una optativa aceptada solo consta como sabida si su cinturón es del estilo actual del alumno: antes
--    comparaba el orden de cinturones de estilos distintos.
CREATE OR REPLACE FUNCTION fn_alumno_forma_optativa_sabida()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.estado <> 'APROBADA' THEN
    RETURN NULL;
  END IF;

  INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida)
  SELECT NEW.id_alumno, NEW.id_forma, CURRENT_DATE
  FROM alumnos a
  JOIN grados actual ON actual.id_grado = a.id_grado
  JOIN grados optativa ON optativa.id_grado = NEW.id_grado AND optativa.id_estilo = actual.id_estilo
  WHERE a.id_alumno = NEW.id_alumno
    AND optativa.orden_grado < actual.orden_grado
  ON CONFLICT (id_alumno, id_forma) DO NOTHING;

  RETURN NULL;
END;
$$;
