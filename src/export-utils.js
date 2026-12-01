'use strict';

// Funciones auxiliares sin dependencia de WhatsApp: nombres, formato de texto y disco.

const fs = require('fs');

const pad = (n) => String(n).padStart(2, '0');

/** "2026-11-28 10:15" en hora local, a partir de segundos Unix. */
function localStamp(ts) {
    let d = new Date(Number(ts) * 1000);
    if (!Number.isFinite(d.getTime())) d = new Date(0);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const numberFormat = new Intl.NumberFormat('de-DE'); // separador de miles con punto
const fmt = (n) => numberFormat.format(n || 0);

// ---------------------------------------------------------------- nombres de archivo

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Nombre válido en Windows. Recorta por caracteres completos (no parte emojis). */
function sanitizeName(name, maxLength = 40) {
    const clean = String(name ?? '')
        .normalize('NFC')
        // caracteres prohibidos, de control, de dirección de texto y sustitutos sueltos
        .replace(/[<>:"/\\|?*\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, '_')
        .replace(/\p{Surrogate}/gu, '_')
        .replace(/\s+/g, ' ')
        .trim();

    let out = '';
    for (const ch of clean) {
        if (out.length + ch.length > maxLength) break;
        out += ch;
    }
    out = out.replace(/[. ]+$/g, '').trim();
    if (!out) out = 'sin_nombre';
    if (RESERVED.test(out)) out = `_${out}`;
    return out;
}

// ---------------------------------------------------------------- texto del chat

const LABELS = {
    image: 'imagen',
    video: 'video',
    ptv: 'video',
    audio: 'audio',
    ptt: 'nota de voz',
    document: 'documento',
    sticker: 'sticker',
};

const oneLine = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Contenido en texto de un mensaje. Los adjuntos solo se mencionan: su "body" interno
 * puede ser una miniatura en base64 y nunca se copia.
 */
function contentText(msg) {
    const raw = msg.rawData || {};
    if (LABELS[msg.type]) {
        const file = msg.type === 'document' && raw.filename ? `: ${oneLine(raw.filename, 120)}` : '';
        const caption = msg.hasMedia ? msg.body : raw.caption;
        return [`[${LABELS[msg.type]}${file}]`, caption].filter(Boolean).join(' ');
    }
    switch (msg.type) {
        case 'location': {
            const { latitude, longitude, name, address } = msg.location || {};
            const place = [name, address, raw.comment].filter(Boolean).join(', ');
            return `[ubicación] ${place ? `${place} ` : ''}https://maps.google.com/?q=${latitude},${longitude}`;
        }
        case 'vcard':
        case 'multi_vcard': {
            const names = (msg.vCards || []).map((card) => /^FN:(.*)$/m.exec(card)?.[1]?.trim()).filter(Boolean);
            return `[contacto${names.length ? `: ${names.join(', ')}` : ''}]`;
        }
        case 'poll_creation':
            return `[encuesta] ${msg.body} (${(msg.pollOptions || []).map((o) => o?.name ?? String(o)).join(' | ')})`;
        case 'revoked':
            return '[mensaje eliminado]';
        case 'ciphertext':
            return '[mensaje no disponible]';
        case 'call_log':
            return '[llamada]';
        default:
            return msg.body || `[${msg.type}]`;
    }
}

/** "[2026-11-28 10:15] Nombre: mensaje", con la cita si es una respuesta. */
function formatLine(msg, senderName, quotedName) {
    let quote = '';
    const quoted = msg.rawData?.quotedMsg;
    if (msg.hasQuotedMsg && quoted) {
        const text = LABELS[quoted.type]
            ? `[${LABELS[quoted.type]}] ${quoted.caption || ''}`
            : quoted.type === 'location'
              ? '[ubicación]'
              : quoted.body || quoted.caption || `[${quoted.type}]`;
        quote = `(respondiendo a ${quotedName || '?'}: "${oneLine(text, 60)}") `;
    }
    return `[${localStamp(msg.timestamp)}] ${senderName}: ${quote}${contentText(msg)}`;
}

// ---------------------------------------------------------------- disco

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Renombra reintentando: en Windows el antivirus o el indexador bloquean archivos un instante. */
function renameWithRetry(from, to) {
    for (let attempt = 1; ; attempt++) {
        try {
            fs.renameSync(from, to);
            return;
        } catch (err) {
            if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
            sleepSync(100 * attempt);
        }
    }
}

/** Escritura atómica: nunca deja un archivo a medias aunque se cierre el programa. */
function writeFileAtomic(file, data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, data);
    renameWithRetry(tmp, file);
}

/** Lee JSON. Si está dañado, lo aparta como .corrupto-<fecha> y devuelve el valor por defecto. */
function readJson(file, fallback, onCorrupt) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return fallback;
        throw err;
    }
    try {
        return JSON.parse(text);
    } catch (err) {
        const backup = `${file}.corrupto-${Date.now()}`;
        renameWithRetry(file, backup);
        onCorrupt?.(backup, err);
        return fallback;
    }
}

module.exports = { localStamp, fmt, sanitizeName, contentText, formatLine, renameWithRetry, writeFileAtomic, readJson };
