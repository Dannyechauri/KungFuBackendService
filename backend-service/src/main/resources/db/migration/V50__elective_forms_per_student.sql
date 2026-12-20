-- Optativas: cada cinturón pide un número de formas optativas (0 por defecto, así nada cambia al
-- desplegar) y cada alumno tiene las suyas. Solo añade: no borra ni cambia datos existentes.

ALTER TABLE grados
  ADD COLUMN formas_optativas SMALLINT NOT NULL DEFAULT 0
  CONSTRAINT ck_grados_formas_optativas CHECK (formas_optativas BETWEEN 0 AND 10);

-- PENDIENTE: la ha pedido el alumno para un cinturón ya superado y espera al admin.
-- APROBADA: la ha puesto o aceptado el admin. Rechazar una petición borra la fila y libera el hueco.
CREATE TABLE alumno_forma_optativa (
  id_alumno BIGINT NOT NULL REFERENCES alumnos(id_alumno) ON DELETE CASCADE,
  id_forma BIGINT NOT NULL REFERENCES formas(id_forma) ON DELETE CASCADE,
  id_grado BIGINT NOT NULL REFERENCES grados(id_grado) ON DELETE CASCADE,
  estado TEXT NOT NULL CONSTRAINT ck_alumno_forma_optativa_estado CHECK (estado IN ('PENDIENTE', 'APROBADA')),
  fecha_solicitud TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_revision TIMESTAMPTZ,
  -- Una forma solo cuenta como optativa en un cinturón de cada alumno.
  PRIMARY KEY (id_alumno, id_forma)
);

CREATE INDEX idx_alumno_forma_optativa_grado ON alumno_forma_optativa (id_alumno, id_grado);
CREATE INDEX idx_alumno_forma_optativa_pendientes ON alumno_forma_optativa (fecha_solicitud) WHERE estado = 'PENDIENTE';

-- Reglas: el cinturón es del estilo del alumno y no superior al actual; la forma no es obligatoria en
-- ningún cinturón de ese estilo; y no se pasan del número de optativas del cinturón. Se bloquea la
-- fila del alumno para que dos peticiones a la vez no superen el límite.
CREATE OR REPLACE FUNCTION fn_alumno_forma_optativa_reglas()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  slot_style BIGINT;
  slot_order INTEGER;
  slot_limit SMALLINT;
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

  SELECT id_estilo, orden_grado, formas_optativas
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

CREATE TRIGGER trg_alumno_forma_optativa_reglas
BEFORE INSERT OR UPDATE OF id_alumno, id_forma, id_grado ON alumno_forma_optativa
FOR EACH ROW
EXECUTE FUNCTION fn_alumno_forma_optativa_reglas();

-- Una optativa aprobada de un cinturón ya superado queda como sabida (ese cinturón ya se aprobó).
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
  JOIN grados optativa ON optativa.id_grado = NEW.id_grado
  WHERE a.id_alumno = NEW.id_alumno
    AND optativa.orden_grado < actual.orden_grado
  ON CONFLICT (id_alumno, id_forma) DO NOTHING;

  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_alumno_forma_optativa_sabida
AFTER INSERT OR UPDATE OF estado ON alumno_forma_optativa
FOR EACH ROW
EXECUTE FUNCTION fn_alumno_forma_optativa_sabida();

-- Al subir de grado se marcan como sabidas las obligatorias de los cinturones superados (como hasta
-- ahora, V45) y, además, sus optativas aprobadas.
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
  -- Solo procesar si es INSERT (alumno nuevo) o si el grado cambió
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

  -- Si es UPDATE, solo agregar formas del grado nuevo (y anteriores si es mismo estilo)
  IF TG_OP = 'UPDATE' AND OLD.id_grado IS NOT NULL THEN
    SELECT orden_grado, id_estilo
    INTO old_grade_order, old_grade_style
    FROM grados
    WHERE id_grado = OLD.id_grado;

    -- Si cambió a otro estilo, agregar todas las formas de los grados anteriores en el nuevo estilo
    -- Si es el mismo estilo, solo agregar formas del grado nuevo en adelante
    IF old_grade_style != new_grade_style THEN
      -- Cambio de estilo: agregar formas de todos los grados anteriores en el nuevo estilo
      INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida)
      SELECT DISTINCT NEW.id_alumno, gf.id_forma, CURRENT_DATE
      FROM grado_forma gf
      JOIN grados g ON g.id_grado = gf.id_grado
      JOIN formas f ON f.id_forma = gf.id_forma
      WHERE g.id_estilo = new_grade_style
        AND f.id_estilo = new_grade_style
        AND g.orden_grado < new_grade_order
        AND gf.es_opcional = FALSE
        AND NOT EXISTS (
          SELECT 1
          FROM alumno_forma_omitida omitida
          WHERE omitida.id_alumno = NEW.id_alumno
            AND omitida.id_forma = gf.id_forma
        )
      ON CONFLICT (id_alumno, id_forma) DO NOTHING;
    ELSE
      -- Mismo estilo: solo agregar formas del grado nuevo (orden_grado >= old_grade_order)
      INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida)
      SELECT DISTINCT NEW.id_alumno, gf.id_forma, CURRENT_DATE
      FROM grado_forma gf
      JOIN grados g ON g.id_grado = gf.id_grado
      JOIN formas f ON f.id_forma = gf.id_forma
      WHERE g.id_estilo = new_grade_style
        AND f.id_estilo = new_grade_style
        AND g.orden_grado >= old_grade_order
        AND g.orden_grado < new_grade_order
        AND gf.es_opcional = FALSE
        AND NOT EXISTS (
          SELECT 1
          FROM alumno_forma_omitida omitida
          WHERE omitida.id_alumno = NEW.id_alumno
            AND omitida.id_forma = gf.id_forma
        )
      ON CONFLICT (id_alumno, id_forma) DO NOTHING;
    END IF;
  ELSE
    -- INSERT: alumno nuevo, agregar todas las formas de los grados anteriores
    INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida)
    SELECT DISTINCT NEW.id_alumno, gf.id_forma, CURRENT_DATE
    FROM grado_forma gf
    JOIN grados g ON g.id_grado = gf.id_grado
    JOIN formas f ON f.id_forma = gf.id_forma
    WHERE g.id_estilo = new_grade_style
      AND f.id_estilo = new_grade_style
      AND g.orden_grado < new_grade_order
      AND gf.es_opcional = FALSE
      AND NOT EXISTS (
        SELECT 1
        FROM alumno_forma_omitida omitida
        WHERE omitida.id_alumno = NEW.id_alumno
          AND omitida.id_forma = gf.id_forma
      )
    ON CONFLICT (id_alumno, id_forma) DO NOTHING;
  END IF;

  -- Agregar optativas aprobadas del mismo estilo (si es cambio de grado)
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.id_grado IS DISTINCT FROM OLD.id_grado) THEN
    INSERT INTO alumno_forma (id_alumno, id_forma, fecha_aprendida)
    SELECT NEW.id_alumno, o.id_forma, CURRENT_DATE
    FROM alumno_forma_optativa o
    JOIN grados g ON g.id_grado = o.id_grado
    WHERE o.id_alumno = NEW.id_alumno
      AND o.estado = 'APROBADA'
      AND g.id_estilo = new_grade_style
      AND g.orden_grado < new_grade_order
      AND (TG_OP = 'INSERT' OR old_grade_order IS NULL OR g.orden_grado >= old_grade_order)
      AND NOT EXISTS (
        SELECT 1
        FROM alumno_forma_omitida omitida
        WHERE omitida.id_alumno = NEW.id_alumno
          AND omitida.id_forma = o.id_forma
      )
    ON CONFLICT (id_alumno, id_forma) DO NOTHING;
  END IF;

  RETURN NULL;
END;
$$;
