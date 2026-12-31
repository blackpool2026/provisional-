# Provisional v0.2 — Censo comunitario (prototipo, datos ficticios)

App offline-first: PWA + APK (Android) + instalador Windows 10/11, todo desde la carpeta `web/`.

## Probar en tu PC
```
npm start        # http://localhost:3000
npm test         # 19 pruebas del servidor
```
Usuarios demo (ficticios): `censista1`, `censista2`, `lider1`, `auditor1` · clave `demo1234`.

## Qué hace
- **Sin internet**: todo se guarda al instante en el dispositivo (IndexedDB). Solo enviar/recibir necesita red.
- **Sincronización automática**: envía pendientes, descarga por páginas, revisa versión nueva. Si se corta, reintenta con espera creciente; los UUID evitan duplicados.
- **Servidor = almacén**: solo valida permisos y datos únicos.
- **Únicos**: cédula (jefe e integrantes), teléfono del jefe, dirección. Si se repite, el registro queda *bloqueado*; un líder puede autorizar excepción con motivo (queda en la bitácora).
- **Choques**: si se edita lo mismo en dos dispositivos se guardan ambas versiones completas y se elige cuál queda (la decide el autor, o el líder si el otro cambio fue de un líder). Nada se borra: queda historial.
- **Roles**: censista (solo lo suyo), líder (revisa, aprueba, devuelve, usuarios), auditor (solo lectura), público (estadísticas, grupos <5 ocultos).
- **Interfaz**: negro + ámbar; en teléfono una columna, en PC (≥900 px) lista + detalle. Botón atrás de Android, `/` buscar, `Esc` volver.

## Seguridad (3 capas)
1. Transporte/cabeceras: HTTPS (en producción), HSTS, CSP, nosniff, DENY.
2. Acceso: claves scrypt, token firmado de 72 h, bloqueo tras 5 fallos, rol leído de la BD en cada petición.
3. Datos: bitácora encadenada por hash, validación en servidor, aislamiento por censista.

## Generar APK y .exe
Sube la carpeta a GitHub: la acción `.github/workflows/build.yml` compila el APK (debug) y el instalador `.exe`. Antes edita `web/config.js` y pon `apiBase` con la URL de tu servidor.

## Servidor
Render/Railway: `npm start`, variable **`SECRET`** obligatoria. Disco gratuito = se pierde al reiniciar (solo demo).

## No incluido aún
Cifrado local con PIN, 2FA, PostgreSQL, Excel, respaldos, 4 niveles de aprobación, catálogo territorial. El APK/.exe **no se han compilado ni probado** (sin SDK en el entorno de desarrollo).
No cargues datos reales hasta tener autorización y un custodio de datos.

## Tipografía
La app incluye la fuente **Inter** (SIL Open Font License 1.1, © The Inter Project Authors) en `web/fonts/`, para que se vea igual sin internet en PC y Android.
