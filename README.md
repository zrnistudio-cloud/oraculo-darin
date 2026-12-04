# El Oráculo de Darín

Todos los caminos conducen a Ricardo. Escribí el nombre de cualquier actor o actriz y el círculo muestra el camino más corto, película por película, hasta Ricardo Darín: su **número de Darín**.

Inspirado en el Oráculo de Kevin Bacon y en la teoría de los seis grados de separación.

## Cómo está armado

- `index.html`: la web completa (un solo archivo, sin build). Se sube tal cual a Vercel o a cualquier hosting estático.
- `supabase/functions/oraculo`: función que busca personas en TMDB (`?q=nombre`) y devuelve el camino a Ricardo (`?id=persona`).
- `supabase/functions/precarga`: recorre TMDB y baja los elencos de todas las películas y series conocidas. La dispara `pg_cron` cada 30 segundos.
- `supabase/migrations/001_esquema.sql`: tablas, permisos, árbol de caminos y tareas programadas.

El secreto `TMDB_TOKEN` (API Read Access Token de TMDB) vive en Supabase → Edge Functions → Secrets. Nunca va en este repositorio.

## Deploy en Vercel

1. En Vercel: **Add New → Project** e importá este repositorio.
2. Framework preset: **Other**. Sin comando de build ni carpeta de salida.
3. Deploy.

## Atribución

Este producto usa la API de TMDB, pero TMDB no lo respalda ni lo certifica. Guardá el logo oficial de TMDB como `tmdb-logo.svg` en la raíz (descargalo de https://www.themoviedb.org/about/logos-attribution).

Hecho por zrnistudio. ☕ [Invitame un café](https://cafecito.app/mfernandaj)
