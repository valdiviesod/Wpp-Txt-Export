# Exportador de chats de WhatsApp (solo texto)

Guarda en tu PC cada chat (personal, grupo o archivado) como un archivo `.txt`, sin
multimedia, usando [whatsapp-web.js](https://github.com/wwebjs/whatsapp-web.js).
La exportación es solo lectura y todo queda en local. La restauración (`restaurar.cmd`)
sí escribe: crea contactos y envía un documento `.txt` por chat.

> **Aviso:** whatsapp-web.js no es oficial. WhatsApp no permite clientes no oficiales y
> podría restringir o bloquear la cuenta. Úsalo con tu propia cuenta y bajo tu responsabilidad.

## Requisitos

- Windows 10/11
- Google Chrome
- Node.js 18 o superior. En esta carpeta ya hay un Node portátil en `runtime\node`.

## Instalar

Las dependencias ya están instaladas. Si copias el proyecto a otro equipo (con Node instalado):

```powershell
npm install
```

## Arrancar

La forma más simple: doble clic en `iniciar.cmd`.

Desde PowerShell, dentro de la carpeta del proyecto:

```powershell
$env:Path = "$PWD\runtime\node;$env:Path"
```

```powershell
npm start
```

La primera línea solo hace falta si usas el Node portátil (una vez por ventana).
Si PowerShell bloquea `npm` por la directiva de ejecución, escribe `npm.cmd start`.

## Vincular el teléfono

1. La terminal muestra un QR y además se guarda en `qr.png` (ábrelo si en la terminal se ve mal).
2. En el teléfono: **WhatsApp > Dispositivos vinculados > Vincular un dispositivo**.
3. Escanea el QR. Cambia cada pocos segundos; usa siempre el último.

La sesión queda en `.\session`, así que la próxima vez no se pide QR. `qr.png` se borra al vincular.

Deja el teléfono encendido y con internet durante la exportación, y evita que el PC entre en suspensión.

## Resultado

```
export\
  log.txt
  <número>_<fecha>\       una carpeta por número vinculado y por ejecución
    <nombre>_<id>.txt     un archivo por chat
    index.txt             lista de chats, mensajes y estado
    progress.json         checkpoint
  <número>_<fecha>.zip    todos los .txt de esa carpeta, comprimidos
```

El ZIP se crea al terminar todos los chats. La carpeta se conserva.

Si el perfil de WhatsApp tiene nombre, la carpeta y el ZIP se llaman `<número>_<nombre>_<fecha>`,
e `index.txt` empieza con el titular y el número.

Cada línea:

```
[2026-11-28 10:15] Nombre: mensaje
```

Los adjuntos no se descargan; quedan señalados como `[imagen]`, `[video]`, `[nota de voz]`,
`[documento: nombre.pdf]`, etc., con su texto si lo tenían. Las respuestas incluyen la cita.
No se guardan las reacciones.

Estados en `index.txt`:

| Estado | Significado |
|---|---|
| `done` | Completo |
| `incomplete` | No se pudo cargar o convertir todo; se reintenta al volver a ejecutar |
| `failed` | No se pudo leer el chat; se reintenta al volver a ejecutar |
| `in_progress` | Se interrumpió; se vuelve a leer al ejecutar de nuevo |

## Detener y reanudar

- **Ctrl+C** guarda el progreso y cierra. Si Windows pregunta "¿Desea terminar el trabajo por lotes?", responde `S`.
- Vuelve a ejecutar `npm start`: si la ejecución anterior no terminó, se retoma en la misma carpeta
  (los chats completos se omiten y el que estaba a medias se lee desde el principio).
- Si la anterior terminó, se crea una carpeta nueva y se exporta todo otra vez.
- Si se cae la conexión, el programa reconecta solo. Si la sesión se invalida (por ejemplo, quitas
  el dispositivo desde el teléfono), la borra y pide un QR nuevo.

## Vincular otro número

La sesión queda guardada, así que `npm start` usa siempre el mismo número. Para borrarla y
escanear con otro teléfono:

```powershell
npm start -- --otro-numero
```

o `iniciar.cmd --otro-numero`. En el teléfono anterior, quita el dispositivo en
**Dispositivos vinculados**.

## Empaquetar una exportación antigua

Si quedaron archivos sueltos directamente en `export\` (versión anterior del programa), espera a
que termine y ejecuta, con el número de ese teléfono (solo dígitos, con código de país):

```powershell
npm run empaquetar -- 593999999999
```

No se conecta a WhatsApp.

## Restaurar un backup

Restaura un ZIP creado por el exportador como archivos `.txt` en otra cuenta. La sesión es
independiente (`session-restauracion`), así que no toca la sesión del exportador. El QR se
muestra en la terminal y se guarda en `qr-restauracion.png`; se borra al vincular.

Analizar (sin enviar nada):

```powershell
npm run restaurar -- .\export\<carpeta>.zip
```

Aplicar (envía un documento `.txt` por chat y crea contactos resolubles):

```powershell
npm run restaurar -- .\export\<carpeta>.zip --aplicar --confirmar-envios
```

o desde CMD: `restaurar.cmd <archivo.zip> --aplicar --confirmar-envios`.

El ZIP se valida antes de abrir WhatsApp. El estado queda en `restore\<sha256>\<numero>\`:
`log.txt` (registro), `reporte.txt` (omitidos con motivo) y `progress.json` dentro de
`restore/<sha256>/<numero>/progress.json` (checkpoint, reanudar = volver a ejecutar).
El checkpoint es por cuenta destino: los envíos de una cuenta no se comparten con otra.
Ctrl+C cierra ordenado.

Para vincular otro número solo en la restauración: `--otro-numero` (borra
`session-restauracion\session`; la sesión del exportador no se toca). Cambia la sesión
de restauración.

Límites del ZIP: 10000 entradas, 256 MiB por entrada, 512 MiB total descomprimido,
512 MiB máximo de archivo ZIP; cifrado, ZIP64 y multidisco no soportados.
Los chats `@lid` se resuelven a teléfono con la cuenta destino; si no se resuelven,
se omiten. Los grupos se omiten (el ZIP no trae participantes). No se recrea historial
nativo, fechas, autores ni multimedia.

> **Aviso:** enviar muchos mensajes con clientes no oficiales puede restringir o bloquear
> la cuenta. Usa una cuenta propia y bajo tu responsabilidad.

## Limitaciones

- **"Todo el historial" significa todo el que WhatsApp Web puede cargar.** Un dispositivo vinculado
  no siempre recibe los mensajes más antiguos que sí están en el teléfono. Para aumentar lo
  disponible: deja el dispositivo vinculado un rato con el teléfono conectado y ejecuta después
  `npm start` (sin `--otro-numero`). El programa no pide historial extra al teléfono.
- Antes de exportar espera entre 20 y 60 segundos a que el historial deje de llegar (`SYNC` en
  `src\sync.js`). Si la mayoría de los chats queda con 1 mensaje o ninguno, lo avisa al final.
- No se exportan estados, canales ni los avisos de sistema (altas y bajas de grupos, etc.).

## Privacidad y seguridad

- La exportación no envía mensajes, no marca como leído, no borra ni modifica nada.
  La restauración sí crea contactos y envía un documento `.txt` por chat cuando se confirma.
  Como en cualquier WhatsApp Web, el teléfono verá un dispositivo vinculado y puede
  que aparezcas "en línea" mientras funciona.
- No se envía información a ningún servidor distinto de WhatsApp.
- `session\` da acceso a tu cuenta y `export\` contiene tus conversaciones sin cifrar: no los
  compartas ni los subas a la nube sin protegerlos. Esta carpeta está dentro de *Documentos*:
  si OneDrive u otro servicio la sincroniza, mueve el proyecto o excluye la carpeta.
- Al terminar puedes desvincular el dispositivo desde el teléfono y borrar `session\`.

## Configuración y pruebas

- Chrome en otra ruta: variable de entorno `CHROME_PATH`.
- Pausas y reintentos: constantes `DEFAULTS` en `src\exporter.js`.

```powershell
npm run check
```

```powershell
npm test
```

`npm test` usa un cliente simulado: no se conecta a WhatsApp.

`npm audit` informa avisos en dependencias internas de Puppeteer (descarga de navegadores,
proxy, validación) que vienen con whatsapp-web.js. No ejecutes `npm audit fix --force`:
instala una versión antigua de la librería.
