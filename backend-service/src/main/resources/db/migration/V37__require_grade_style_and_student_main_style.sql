-- Valor provisional: todos los grados y alumnos existentes pasan a Shaolin hasta que se asigne el definitivo.
-- Se reconoce también un estilo renombrado (por ejemplo, «Shaolin del Norte»).
INSERT INTO estilos (nombre, descripcion)
SELECT 'Shaolin', 'Estilo tradicional asociado a formas clasicas'
WHERE NOT EXISTS (SELECT 1 FROM estilos WHERE nombre LIKE 'Shaolin%');

UPDATE grados
SET id_estilo = (SELECT id_estilo FROM estilos WHERE nombre LIKE 'Shaolin%' ORDER BY (nombre = 'Shaolin') DESC, id_estilo LIMIT 1)
WHERE id_estilo IS NULL;

UPDATE alumnos
SET id_estilo_principal = (SELECT id_estilo FROM estilos WHERE nombre LIKE 'Shaolin%' ORDER BY (nombre = 'Shaolin') DESC, id_estilo LIMIT 1)
WHERE id_estilo_principal IS NULL;

ALTER TABLE grados
ALTER COLUMN id_estilo SET NOT NULL;

ALTER TABLE alumnos
ALTER COLUMN id_estilo_principal SET NOT NULL;
