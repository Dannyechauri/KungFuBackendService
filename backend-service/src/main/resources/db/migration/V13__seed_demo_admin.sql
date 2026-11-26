DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM administradores
        WHERE LOWER(correo_electronico) = 'admin@wushu.test'
    ) THEN
        UPDATE administradores
        SET nombre = 'Administrador Demo',
            password_hash = '$2b$10$9Da9R4hXKSvGxoVBaVDbleUaVbsXNN51CUJdV6hEqDljIHnM0.a2G'
        WHERE LOWER(correo_electronico) = 'admin@wushu.test';
    ELSE
        INSERT INTO administradores (
            nombre,
            correo_electronico,
            password_hash,
            fecha_inicio
        ) VALUES (
            'Administrador Demo',
            'admin@wushu.test',
            '$2b$10$9Da9R4hXKSvGxoVBaVDbleUaVbsXNN51CUJdV6hEqDljIHnM0.a2G',
            CURRENT_DATE
        );
    END IF;
END $$;
