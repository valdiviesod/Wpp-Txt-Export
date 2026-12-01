# Restauración de backups ZIP de WhatsApp

Fecha: 2026-12-01

## Objetivo

Leer un ZIP generado por el exportador y restaurar su contenido en la cuenta de WhatsApp vinculada por QR, usando un archivo .txt por chat y creando contactos resolubles.

## Decisiones aprobadas

- Modo por archivo TXT por chat. No se reenvía cada mensaje como mensaje nuevo.
- Una sesión independiente para no reutilizar ni borrar la sesión del exportador.
- Modo análisis por defecto. Los envíos requieren --aplicar --confirmar-envios.
- Los chats @lid se intentan resolver a teléfono con la cuenta destino. Si no se resuelven, se omiten.
- Los grupos se omiten porque el ZIP no contiene participantes.
- No se promete restaurar fechas, autores, multimedia ni historial nativo.

## Alcance

- Nuevo comando npm run restaurar -- <zip>.
- Nuevo lanzador restaurar.cmd.
- Lectura ZIP en memoria, sin extracción ni dependencias nuevas.
- Parser del formato de texto existente.
- Creación de contactos solo cuando hay teléfono y nombre válido, sin sobrescribir nombres existentes.
- Envío de un documento .txt por chat, con pausas y checkpoint reanudable.
- Pruebas sin conexión y documentación actualizada.

## Fuera de alcance

- Reconstrucción de grupos.
- Restauración de multimedia.
- Inserción de mensajes con fecha o autor original.
- Uso de APIs no oficiales distintas de whatsapp-web.js ya instalado.
