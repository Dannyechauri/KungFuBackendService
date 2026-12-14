-- Aviso de «currículum marcial completo»: cuando la escuela acepta la última optativa que faltaba de
-- los cinturones ya superados, el alumno ve una vez que su currículum está completo y lo confirma con
-- «Entendido». Es parte del proceso provisional para quien entró con un cinturón alto.
CREATE TABLE avisos_curriculo_completo (
  id_alumno BIGINT PRIMARY KEY REFERENCES alumnos(id_alumno) ON DELETE CASCADE,
  fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_confirmacion TIMESTAMPTZ
);
