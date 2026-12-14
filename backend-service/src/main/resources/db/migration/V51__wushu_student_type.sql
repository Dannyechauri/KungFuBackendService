-- Tipo de usuario: «wushu» sigue el sistema de cinturones (currículum marcial); «no wushu» va a otras
-- clases donde ese sistema no se usa. Todas las cuentas existentes empiezan como wushu, así que nada
-- cambia al desplegar. Los instructores son cuentas de alumno y lo heredan de su cuenta. Marcar a
-- alguien como no wushu no borra su cinturón ni sus formas: solo se dejan de mostrar.
ALTER TABLE alumnos ADD COLUMN es_wushu BOOLEAN NOT NULL DEFAULT TRUE;
