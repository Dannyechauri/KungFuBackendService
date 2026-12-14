ALTER TABLE grado_forma
  ADD COLUMN es_optativa BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT ck_grado_forma_optativa_es_opcional CHECK (NOT es_optativa OR es_opcional);
