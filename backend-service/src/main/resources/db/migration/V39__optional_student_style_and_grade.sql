-- El estilo principal y el grado del alumno vuelven a ser opcionales al darlo de alta,
-- pero un grado solo se puede asignar si el alumno tiene estilo y el grado es de ese estilo.
ALTER TABLE alumnos ALTER COLUMN id_grado DROP NOT NULL;
ALTER TABLE alumnos ALTER COLUMN id_estilo_principal DROP NOT NULL;

ALTER TABLE grados
ADD CONSTRAINT uk_grados_grado_estilo UNIQUE (id_grado, id_estilo);

-- Con MATCH SIMPLE la clave solo se comprueba si grado y estilo están informados;
-- la restricción siguiente impide tener grado sin estilo.
ALTER TABLE alumnos
ADD CONSTRAINT fk_alumno_grado_del_estilo
    FOREIGN KEY (id_grado, id_estilo_principal) REFERENCES grados(id_grado, id_estilo),
ADD CONSTRAINT ck_alumno_grado_requiere_estilo
    CHECK (id_grado IS NULL OR id_estilo_principal IS NOT NULL);
