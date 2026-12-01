CREATE OR REPLACE FUNCTION correo_instructor_disponible(instructor_nombre TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  base TEXT;
  candidato TEXT;
  sufijo INTEGER := 1;
BEGIN
  PERFORM pg_advisory_xact_lock(4281906712);
  base := regexp_replace(
    translate(lower(COALESCE(instructor_nombre, '')), 'áàäâãéèëêíìïîóòöôõúùüûñç', 'aaaaaeeeeiiiiooooouuuunc'),
    '[^a-z0-9]+', '', 'g'
  );
  base := left(COALESCE(NULLIF(base, ''), 'instructor'), 55);
  LOOP
    candidato := base || CASE WHEN sufijo = 1 THEN '' ELSE sufijo::text END || '@wushu.com';
    EXIT WHEN NOT EXISTS (SELECT 1 FROM alumnos WHERE lower(correo_electronico) = candidato)
      AND NOT EXISTS (SELECT 1 FROM administradores WHERE lower(correo_electronico) = candidato);
    sufijo := sufijo + 1;
  END LOOP;
  RETURN candidato;
END;
$$;

DO $$
DECLARE
  instructor RECORD;
  alumno_id BIGINT;
  matricula TEXT;
  sufijo INTEGER;
BEGIN
  FOR instructor IN SELECT * FROM instructores WHERE id_alumno IS NULL ORDER BY id_instructor LOOP
    sufijo := 0;
    LOOP
      matricula := left('I' || instructor.id_instructor::text, 14)
        || CASE WHEN sufijo = 0 THEN '' ELSE '-' || sufijo::text END;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM alumnos WHERE numero_matricula = matricula);
      sufijo := sufijo + 1;
    END LOOP;
    INSERT INTO alumnos (numero_matricula, fecha_ingreso, activo, nombre, id_estilo_principal, correo_electronico, password_hash, es_instructor)
    VALUES (matricula, COALESCE(instructor.fecha_contratacion, CURRENT_DATE), COALESCE(instructor.activo, TRUE),
      instructor.nombre, instructor.id_estilo_especialidad, correo_instructor_disponible(instructor.nombre),
      crypt(encode(gen_random_bytes(32), 'hex'), gen_salt('bf', 10)), FALSE)
    RETURNING id_alumno INTO alumno_id;
    UPDATE instructores SET id_alumno = alumno_id WHERE id_instructor = instructor.id_instructor;
    UPDATE alumnos SET es_instructor = TRUE WHERE id_alumno = alumno_id;
  END LOOP;

  FOR instructor IN
    SELECT a.id_alumno, a.nombre FROM alumnos a JOIN instructores i USING (id_alumno)
    WHERE a.correo_electronico IS NULL OR btrim(a.correo_electronico) = ''
    ORDER BY a.id_alumno
  LOOP
    UPDATE alumnos SET correo_electronico = correo_instructor_disponible(instructor.nombre)
    WHERE id_alumno = instructor.id_alumno;
  END LOOP;
END;
$$;

ALTER TABLE instructores ALTER COLUMN id_alumno SET NOT NULL;
ALTER TABLE instructores DROP CONSTRAINT IF EXISTS instructores_id_alumno_fkey;
ALTER TABLE instructores ADD CONSTRAINT instructores_id_alumno_fkey
  FOREIGN KEY (id_alumno) REFERENCES alumnos(id_alumno) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION alumnos_correo_instructor()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.es_instructor OR EXISTS (SELECT 1 FROM instructores WHERE id_alumno = NEW.id_alumno))
    AND (NEW.correo_electronico IS NULL OR btrim(NEW.correo_electronico) = '') THEN
    NEW.correo_electronico := correo_instructor_disponible(NEW.nombre);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_alumnos_correo_instructor
  BEFORE INSERT OR UPDATE OF correo_electronico, es_instructor ON alumnos
  FOR EACH ROW EXECUTE FUNCTION alumnos_correo_instructor();
