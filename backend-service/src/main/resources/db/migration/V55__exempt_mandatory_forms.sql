-- Eximir a un alumno de una forma obligatoria (solo el admin), en su cinturón actual o en uno ya
-- superado. Con id_grado, la fila es una exención: la forma deja de pedirse en ese cinturón y el
-- cinturón le pide una optativa más. Sin id_grado (las filas de antes) solo es una forma que se quitó de
-- las sabidas: no se vuelve a marcar sola, pero ya no exime de nada.
ALTER TABLE alumno_forma_omitida
  ADD COLUMN id_grado BIGINT REFERENCES grados(id_grado) ON DELETE CASCADE;

CREATE INDEX idx_alumno_forma_omitida_grado ON alumno_forma_omitida (id_grado) WHERE id_grado IS NOT NULL;

-- Optativas que un cinturón pide a un alumno: las del cinturón más una por cada obligatoria eximida
-- (mientras siga siendo obligatoria ahí).
CREATE FUNCTION fn_optativas_requeridas(p_alumno BIGINT, p_grado BIGINT)
RETURNS INTEGER
LANGUAGE sql
STABLE
AS $$
  SELECT g.formas_optativas + (
    SELECT count(*)::int
    FROM alumno_forma_omitida o
    JOIN grado_forma gf ON gf.id_grado = o.id_grado AND gf.id_forma = o.id_forma AND NOT gf.es_opcional
    WHERE o.id_alumno = p_alumno AND o.id_grado = p_grado
  )
  FROM grados g
  WHERE g.id_grado = p_grado;
$$;

-- Las mismas reglas de V50; solo cambia el límite, que ahora cuenta las exenciones del alumno.
CREATE OR REPLACE FUNCTION fn_alumno_forma_optativa_reglas()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  slot_style BIGINT;
  slot_order INTEGER;
  slot_limit INTEGER;
  current_style BIGINT;
  current_order INTEGER;
  used INTEGER;
BEGIN
  PERFORM 1 FROM alumnos WHERE id_alumno = NEW.id_alumno FOR UPDATE;

  SELECT g.id_estilo, g.orden_grado
  INTO current_style, current_order
  FROM alumnos a
  JOIN grados g ON g.id_grado = a.id_grado
  WHERE a.id_alumno = NEW.id_alumno;

  SELECT id_estilo, orden_grado, fn_optativas_requeridas(NEW.id_alumno, id_grado)
  INTO slot_style, slot_order, slot_limit
  FROM grados
  WHERE id_grado = NEW.id_grado;

  IF current_style IS NULL OR slot_style IS DISTINCT FROM current_style OR slot_order > current_order THEN
    RAISE EXCEPTION 'Ese cinturón no es del alumno: tiene que ser de su estilo y no superior al actual.'
      USING ERRCODE = 'WU001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM grado_forma gf
    JOIN grados g ON g.id_grado = gf.id_grado
    WHERE gf.id_forma = NEW.id_forma
      AND g.id_estilo = slot_style
      AND gf.es_opcional = FALSE
  ) THEN
    RAISE EXCEPTION 'Esa forma es obligatoria en un cinturón de este estilo y no puede ser optativa.'
      USING ERRCODE = 'WU002';
  END IF;

  SELECT count(*)
  INTO used
  FROM alumno_forma_optativa o
  WHERE o.id_alumno = NEW.id_alumno
    AND o.id_grado = NEW.id_grado
    AND (TG_OP = 'INSERT' OR o.id_forma <> OLD.id_forma);

  IF used >= slot_limit THEN
    RAISE EXCEPTION 'Este cinturón ya tiene todas sus optativas elegidas o pedidas.'
      USING ERRCODE = 'WU003';
  END IF;

  RETURN NEW;
END;
$$;
