# Exportador de chats de WhatsApp: documentación

Estado al 2026-12-01. Para el uso diario basta con [README.md](README.md).

## 1. Qué hace

Exporta a texto plano los chats personales, de grupo y archivados de una cuenta de WhatsApp
vinculada por QR, con una carpeta y un `.zip` por número. No descarga multimedia. No exporta
estados ni canales. Usa `whatsapp-web.js` 1.34.8, que **no es oficial**: WhatsApp puede
restringir la cuenta.

Reglas del proyecto:

- Exportación solo lectura: no envía, no marca como leído, no borra ni modifica nada.
- Restauración: escribe contactos y envía un documento `.txt` por chat solo con
  `--aplicar --confirmar-envios`; sin ellos solo analiza.
- Todo se procesa en local; solo hay conexión con WhatsApp.
- Sin dependencias innecesarias.

## 2. Uso

Requisitos: Windows 10/11, Google Chrome (o Edge) y Node 18 o superior. Hay un Node portátil en
`runtime\node`.

| Tarea | Comando |
|---|---|
| Exportar (o retomar) con la sesión guardada | `.\iniciar.cmd` |
| Vincular otro número | `.\iniciar.cmd --otro-numero` |
| Empaquetar una exportación antigua suelta | `npm run empaquetar -- <número>` |
| Analizar un backup (sin enviar) | `npm run restaurar -- <zip>` |
| Restaurar un backup (envía `.txt` por chat) | `npm run restaurar -- <zip> --aplicar --confirmar-envios` |
| Analizar con otro número | `.\restaurar.cmd <zip> --otro-numero` |
| Revisar sintaxis | `npm run check` |
| Pruebas sin conexión | `npm test` |

Los comandos `npm` necesitan antes, una vez por ventana:

```powershell
$env:Path = "$PWD\runtime\node;$env:Path"
```

Vincular: **WhatsApp > Dispositivos vinculados > Vincular un dispositivo** y escanear el QR de
la terminal o de `qr.png`. Ctrl+C guarda el progreso y cierra.

`--otro-numero` borra la sesión guardada: para volver al número anterior hay que escanear otra vez.

## 3. Resultado

```
export\
  log.txt
  <número>_<nombre>_<fecha>\
    <chat>_<id>.txt
    index.txt          titular, número, chats, mensajes y estado
    progress.json      checkpoint
  <número>_<nombre>_<fecha>.zip
```

Línea de ejemplo: `[2026-11-28 10:15] Nombre: mensaje`. Los adjuntos aparecen como `[imagen]`,
`[nota de voz]`, `[documento: x.pdf]`, etc.

| Estado | Significado |
|---|---|
| `done` | Se leyó todo lo que WhatsApp Web entregó |
| `incomplete` | Faltó cargar o convertir algo |
| `failed` | No se pudo leer |
| `in_progress` | Interrumpido |

Si la última ejecución de un número no terminó, se retoma en la misma carpeta. Si terminó, se
crea una nueva y se exporta todo.

**`done` no garantiza que el historial esté completo** (ver sección 6).

## 4. Código

| Archivo | Contenido |
|---|---|
| `src\index.js` | Sesión, QR, reconexión, resumen y cierre |
| `src\sync.js` | Espera del historial y aviso de copia vacía |
| `src\exporter.js` | Lista de chats, carga de historial, escritura, checkpoint |
| `src\export-utils.js` | Formato de líneas, nombres válidos en Windows, escritura atómica |
| `src\runtime.js` | Registro, reintentos, tiempos límite |
| `src\backup.js` | Carpeta por número y ZIP |
| `src\zip.js` | Escritor ZIP propio |
| `src\package-existing.js` | Empaquetado de exportaciones antiguas |
| `src\zip-reader.js` | Lector ZIP en memoria y parser del backup |
| `src\restore.js` | Motor de restauración (resolución, contactos, envío, checkpoint) |
| `src\restore-cli.js` | CLI de restauración: sesión propia, QR, resumen y reporte |
| `restaurar.cmd` | Lanzador de restauración (Node portátil si existe) |
| `test\export.test.js` | Pruebas con cliente simulado |
| `test\restore.test.js` | Pruebas del lector, parser y motor sin WhatsApp |

La sesión se guarda en `session\`; la restauración usa `session-restauracion\`.
El QR del exportador es `qr.png`; el de restauración es `qr-restauracion.png`.

Flujo exportador: abrir WhatsApp Web, autenticar, esperar el historial, listar chats, cargar
y escribir cada uno, resumen y ZIP.

Flujo restauración: validar el ZIP y parsear sin abrir WhatsApp; vincular la cuenta destino;
anotar número, planificar (resolver destinos sin mutar); si se confirmó, crear contactos sin
nombre y enviar un `.txt` por chat con checkpoint, resumen y `reporte.txt`.

```
restore\
  <sha256>\<numero>\     hash del ZIP + cuenta destino
    log.txt
    reporte.txt          omitidos con motivo
    <numero>\progress.json (en la práctica: restore/<sha256>/<numero>/progress.json)
```
El checkpoint vive en `restore/<sha256>/<numero>/progress.json`: es por cuenta destino,
los `done` de una cuenta no ocultan los chats de otra. Reanudar es volver a ejecutar:
los `done` se omiten y los `failed` se reintentan.

Límites del lector ZIP: 10000 entradas, 256 MiB por entrada, 512 MiB total
descomprimido, 512 MiB máximo de archivo ZIP. No se soportan entradas cifradas,
ZIP64 ni archivos multidisco.

Sin `--aplicar --confirmar-envios` no se crean contactos ni se envía nada. Reanudar es
volver a ejecutar: los `done` se omiten y los `failed` se reintentan. `--otro-numero`
cambia la sesión de restauración; el historial nativo, las fechas, los autores y la
multimedia no se recrean.

## 5. Ajustes

| Ajuste | Valor | Dónde |
|---|---|---|
| Pausa entre chats | 50 a 200 ms | `DEFAULTS`, `src\exporter.js` |
| Intentos de lectura por chat | 4 | `DEFAULTS` |
| Tiempo por lote de historial | 30 s, 2 intentos | `DEFAULTS` |
| Tiempo de lectura de un chat | 180 s | `src\exporter.js` |
| Espera del historial | 20 a 60 s | `SYNC`, `src\sync.js` |
| Reconexión | desde 2 s, se duplica hasta 5 min | `src\index.js` |
| Chrome en otra ruta | variable `CHROME_PATH` | entorno |

La especificación original pedía pausas de 300 a 1500 ms. Se redujeron para ir más rápido, lo
que puede aumentar el riesgo de restricción de la cuenta.

## 6. Problemas conocidos

**Muchos chats con 1 mensaje.** Se observó en exportaciones hechas segundos después de vincular:
en las peores, la mayoría de los chats tenía un solo mensaje y el total rondaba los 1.000, frente
a más de 12.000 en las primeras. La causa probable es que el historial aún no había llegado del
celular. La reducción de la espera inicial pudo empeorarlo. No está demostrado.
Se añadió la espera de 20 a 60 s y un aviso, **sin probar todavía con un WhatsApp real**.
Qué hacer: dejar el celular conectado unos minutos y ejecutar `.\iniciar.cmd`. Las copias
afectadas hay que repetirlas.

**"No se pudo vincular el dispositivo" (en el celular).** Revisar fecha y hora automáticas,
versión de WhatsApp, red y límite de dispositivos vinculados. Probar una vez en
`web.whatsapp.com`: si tampoco vincula, es la cuenta o el celular. No insistir; puede ser un
bloqueo temporal.

**Corte a los pocos minutos** (`Execution context was destroyed`). WhatsApp Web recarga la
página. El programa reconecta y retoma. La causa no está eliminada.

**Historial antiguo ausente.** Un dispositivo vinculado no siempre recibe todo lo que hay en el
teléfono. El programa no lo solicita.

**La ventana parece congelada.** Un clic dentro de la consola de Windows puede pausarla; pulsar
`Enter`.

**`npm audit`.** Avisa sobre dependencias internas de Puppeteer. No ejecutar
`npm audit fix --force`.

## 7. Historial de cambios

1. Exportador inicial con sesión local, QR, reintentos y reanudación.
2. Solo texto, sin multimedia.
3. Carpeta por número y ZIP.
4. Nombre del titular en la carpeta y en `index.txt`.
5. Opción `--otro-numero`.
6. Optimización: pausas, espera inicial, reconexión y chats trabados.
7. Espera del historial y aviso de copia vacía.
8. Restauración de backups ZIP: análisis por defecto, envío confirmado, sesión propia,
   checkpoint por hash y reporte de omitidos.

Última verificación: `npm run check` y `npm test` (export + restore, sin WhatsApp real).

## 8. Seguridad y privacidad

- `session\` y `session-restauracion\` dan acceso a las cuentas; `export\` y `restore\`
  contienen conversaciones sin cifrar.
- No subirlas ni compartirlas sin protección. La carpeta está en *Documentos*: revisar que
  OneDrive u otro servicio no la sincronice.
- Al terminar: desvincular el dispositivo desde el teléfono y borrar `session\` y
  `session-restauracion\`.
- Exportar o restaurar solo cuentas propias o con autorización expresa de su titular. Las
  conversaciones contienen datos de terceros, sujetos a las normas de protección de datos.
- Enviar muchos mensajes a la vez con clientes no oficiales puede restringir o bloquear la
  cuenta destino: las pausas (5 a 12 s por envío, con pausa también antes del primero) y el checkpoint reducen el riesgo sin eliminarlo. Evitar más de dos restauraciones simultáneas.
