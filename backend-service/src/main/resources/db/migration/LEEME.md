# Cambios de la base de datos

Cada fichero `V<número>__<nombre>.sql` es un cambio que se ejecuta **una sola vez** en cada base, en orden, al desplegar o al arrancar el servidor.

- Para cambiar algo, crea un fichero **nuevo** con el número siguiente.
- **No edites ni borres** un fichero que ya se haya ejecutado en alguna base. El servidor guarda la huella de cada uno y, si no coincide, se para sin aplicar nada y dice cuál es.
- Si te pasa en tu base de desarrollo, bórrala y créala de nuevo (`npm run dev:reset` en la web).
- Al número le puede faltar alguno (33, 35 y 49 no existen): no hay que rellenarlos.
