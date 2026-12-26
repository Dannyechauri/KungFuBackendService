-- Anula la V58: qué tipo lleva una cuenta nueva lo decide el servidor (insertRow, en routes/database.ts).
-- La base queda como estaba antes de ella; no cambia ninguna cuenta.
DROP TRIGGER trg_alumnos_tipo_inicial ON alumnos;
DROP FUNCTION fn_alumnos_tipo_inicial();
ALTER TABLE alumnos ALTER COLUMN es_wushu SET DEFAULT TRUE;
