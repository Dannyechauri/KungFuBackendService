-- Una cuenta nueva solo entra como wushu si trae un cinturón o un estilo que los tenga; si no se sabe,
-- entra como no wushu y el admin lo cambia en su ficha. Es lo prudente: a quien no lo es no se le abren
-- clases que no son suyas. Si al crearla se indica el tipo, se respeta. Las cuentas que ya existen no cambian.
ALTER TABLE alumnos ALTER COLUMN es_wushu DROP DEFAULT;

CREATE FUNCTION fn_alumnos_tipo_inicial() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.es_wushu := NEW.id_grado IS NOT NULL
    OR EXISTS (SELECT 1 FROM grados WHERE id_estilo = NEW.id_estilo_principal);
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_alumnos_tipo_inicial
BEFORE INSERT ON alumnos
FOR EACH ROW WHEN (NEW.es_wushu IS NULL)
EXECUTE FUNCTION fn_alumnos_tipo_inicial();
