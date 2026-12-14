-- Quién ve completo cada curso (lo decide solo el admin). Las clases y horarios lo heredan de su
-- curso. Quien no puede verlo completo solo ve el título y la hora ocupada. Con 'TODOS', el valor
-- por defecto, nada cambia al desplegar.
ALTER TABLE cursos
  ADD COLUMN visibilidad TEXT NOT NULL DEFAULT 'TODOS'
  CONSTRAINT ck_cursos_visibilidad CHECK (visibilidad IN ('TODOS', 'WUSHU', 'NO_WUSHU', 'NADIE'));
