# Restauración de backups ZIP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restaurar un ZIP del exportador como archivos TXT por chat y contactos válidos en la cuenta de WhatsApp vinculada por QR.

**Architecture:** Un lector ZIP en memoria valida el archivo; un parser convierte los .txt en chats estructurados; un motor resuelve destinos y aplica la restauración con checkpoint; un CLI separado maneja QR, confirmación y resumen. No se modifica el flujo de exportación.

**Tech Stack:** Node.js >=18, CommonJS, whatsapp-web.js 1.34.8, zlib, node:test.

**Spec:** `docs/superpowers/specs/2026-12-01-restauracion-backup-design.md`

## Global Constraints

- Proyecto sin Git. No ejecutar commits, stash, reset ni push.
- No agregar dependencias.
- Código y comentos en inglés; mensajes de CLI y documentación en español.
- Toda entrada externa se valida antes de usarse.
- Límites ZIP: 10.000 entradas, 256 MiB por archivo, 512 MiB descomprimidos en total.
- Rechazar ZIP cifrados, multidisk, ZIP64 y compresión distinta de store/deflate.
- Verificar CRC y tamaños declarados.
- Dry-run y falta de confirmación no deben crear contactos ni enviar mensajes.
- No sobrescribir contactos que ya tengan nombre.
- Los grupos y los @lid no resolubles se omiten con motivo explícito.

## Review Focus

- ZIP corrupto o bomba de descompresión: rechazo antes de abrir WhatsApp.
- @lid sin teléfono en la cuenta destino: omisión, nunca adivinar un número.
- Archivos o IDs duplicados: un solo destino por chat, sin envíos duplicados.
- Reinicio después de un envío: los chats confirmados se omiten; los fallidos se pueden reintentar.
- Ejecución sin --aplicar --confirmar-envios: cero mutaciones en WhatsApp.

---

### Task 1: Lector ZIP seguro

**Files:**
- Create: `src/zip-reader.js`
- Create: `test/restore.test.js`

**Interfaces:**
- Produce: `readZip(buffer) -> Array<{ name: string, data: Buffer }>`

- [ ] Escribir pruebas de round-trip con `writeZip`, CRC inválido, entrada comprimida inválida y límites de tamaño.
- [ ] Ejecutar `node --test test/restore.test.js` y confirmar que falla por módulo ausente.
- [ ] Implementar `readZip(buffer)` leyendo el directorio central y entradas locales; soportar métodos 0 y 8; validar firma, banderas, CRC, tamaños y límites.
- [ ] Ejecutar `node --test test/restore.test.js` y confirmar PASS.

### Task 2: Parser del backup

**Files:**
- Modify: `src/zip-reader.js`
- Modify: `test/restore.test.js`

**Interfaces:**
- Consume: `readZip(buffer)`
- Produce: `parseBackup(entries) -> { chats, skipped }`, donde cada chat es `{ id, name, isGroup, fileName, content }`.
- Produce: `parseRestoreArgs(argv) -> { zipPath, apply, confirm, otherNumber, help }`.

- [ ] Añadir pruebas para .txt válido, línea malformada, ID inválido, duplicado, grupo y argumentos CLI.
- [ ] Ejecutar `node --test test/restore.test.js` y confirmar fallo de funciones ausentes.
- [ ] Implementar `parseBackup(entries)`: usar `progress.json` si existe; si no, derivar ID desde el sufijo del nombre; leer título de la primera línea; conservar el contenido original; deduplicar por ID.
- [ ] Implementar `parseRestoreArgs(argv)` con errores claros para ZIP ausente y flags de aplicación incompletos.
- [ ] Ejecutar `node --test test/restore.test.js` y confirmar PASS.

### Task 3: Motor de restauración

**Files:**
- Create: `src/restore.js`
- Modify: `test/restore.test.js`

**Interfaces:**
- Consume: `parseBackup(entries)`, `parseRestoreArgs(argv)`
- Produce: `class Restorer` con `plan()` y `run({ apply, confirm })`.
- Produce: `resolveDestination(client, chat) -> { chatId, phone } | { skipReason }`.
- Produce: `validContactName(name) -> boolean`.

- [ ] Añadir pruebas con cliente falso: @c.us directo, @lid resuelto, @lid sin resolver, grupo omitido, contacto existente no sobrescrito, dry-run sin mutaciones y envío confirmado.
- [ ] Ejecutar `node --test test/restore.test.js` y confirmar fallo de módulo ausente.
- [ ] Implementar resolución: @c.us directo; @lid mediante `getContactLidAndPhone`; @g.us omitido; validar registro con `getNumberId` cuando haya teléfono.
- [ ] Implementar creación de contacto solo si no tiene nombre actual, usando `saveOrEditAddressbookContact(phone, firstName, lastName, false)`.
- [ ] Implementar envío de `MessageMedia('text/plain', base64, fileName)` con `sendSeen: false` y pausa de 2 a 5 segundos.
- [ ] Implementar checkpoint `progress.json` por hash del ZIP; marcar done solo después de un envío resuelto y conservar failed para reintento.
- [ ] Ejecutar `node --test test/restore.test.js` y confirmar PASS.

### Task 4: CLI, lanzador y documentación

**Files:**
- Create: `src/restore-cli.js`
- Create: `restaurar.cmd`
- Modify: `package.json`
- Modify: `README.md`
- Modify: `DOCUMENTACION.md`

**Interfaces:**
- Consume: `readZip`, `parseBackup`, `parseRestoreArgs`, `Restorer`
- Produce: comando `npm run restaurar -- <zip> [--aplicar --confirmar-envios] [--otro-numero]`.

- [ ] Implementar CLI con sesión `session-restauracion`, QR en `qr-restauracion.png`, cierre ordenado y resumen de chats enviados, contactos creados y omitidos.
- [ ] Añadir script `restaurar` y lanzador `restaurar.cmd` usando el Node portátil si existe.
- [ ] Documentar límites, modo análisis, confirmación, reanudación y riesgo de bloqueo de cuenta.
- [ ] Ejecutar `npm run check` y `npm test`; ambos deben terminar en PASS.
- [ ] Ejecutar una prueba real de solo análisis con un ZIP existente y una cuenta de prueba autorizada, sin enviar datos. Si no hay cuenta disponible, dejar este paso pendiente y no afirmar que se probó contra WhatsApp.
