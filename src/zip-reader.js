'use strict';

// Safe in-memory ZIP reader and WhatsApp text backup parser.
// Nothing is written to disk; declared sizes are checked before decompression.

const fs = require('fs');
const zlib = require('zlib');
const { crc32 } = require('./zip');

const MAX_ENTRIES = 10000;
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_BYTES = 512 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** Finds the end of central directory record, allowing for a trailing comment. */
function findEndOfDirectory(buffer) {
    const from = Math.max(0, buffer.length - (0xffff + 22));
    for (let pos = buffer.length - 22; pos >= from; pos--) {
        if (buffer.readUInt32LE(pos) === EOCD_SIGNATURE) {
            if (pos + 22 + buffer.readUInt16LE(pos + 20) === buffer.length) return pos;
        }
    }
    return -1;
}

/**
 * Reads a ZIP fully into memory.
 * Returns [{ name, data }]. Throws on any structural or integrity problem.
 */
function readZip(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('Invalid ZIP: too small');
    const endPos = findEndOfDirectory(buffer);
    if (endPos < 0) throw new Error('Invalid ZIP: end of central directory not found');

    const disk = buffer.readUInt16LE(endPos + 4);
    const centralDisk = buffer.readUInt16LE(endPos + 6);
    const entriesHere = buffer.readUInt16LE(endPos + 8);
    const entriesTotal = buffer.readUInt16LE(endPos + 10);
    const centralSize = buffer.readUInt32LE(endPos + 12);
    const centralOffset = buffer.readUInt32LE(endPos + 16);
    if (disk !== 0 || centralDisk !== 0 || entriesHere !== entriesTotal) {
        throw new Error('Invalid ZIP: multi-disk archives are not supported');
    }
    if (
        entriesTotal === 0xffff ||
        centralSize === 0xffffffff ||
        centralOffset === 0xffffffff
    ) {
        throw new Error('Invalid ZIP: ZIP64 is not supported');
    }
    if (entriesTotal > MAX_ENTRIES) throw new Error(`Invalid ZIP: too many entries (${entriesTotal})`);
    if (centralOffset + centralSize > endPos) throw new Error('Invalid ZIP: central directory out of bounds');

    const entries = [];
    let totalBytes = 0;
    let pos = centralOffset;
    for (let index = 0; index < entriesTotal; index++) {
        if (pos + 46 > centralOffset + centralSize || buffer.readUInt32LE(pos) !== CENTRAL_SIGNATURE) {
            throw new Error('Invalid ZIP: bad central directory signature');
        }
        const flags = buffer.readUInt16LE(pos + 8);
        const method = buffer.readUInt16LE(pos + 10);
        const expectedCrc = buffer.readUInt32LE(pos + 16);
        const compressedSize = buffer.readUInt32LE(pos + 20);
        const uncompressedSize = buffer.readUInt32LE(pos + 24);
        const nameLength = buffer.readUInt16LE(pos + 28);
        const extraLength = buffer.readUInt16LE(pos + 30);
        const commentLength = buffer.readUInt16LE(pos + 32);
        const diskStart = buffer.readUInt16LE(pos + 34);
        const localOffset = buffer.readUInt32LE(pos + 42);
        const name = buffer.toString('utf8', pos + 46, pos + 46 + nameLength);

        if (flags & 0x01) throw new Error(`Invalid ZIP: encrypted entry "${name}"`);
        if (diskStart !== 0) throw new Error('Invalid ZIP: multi-disk archives are not supported');
        if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
            throw new Error('Invalid ZIP: ZIP64 is not supported');
        }
        if (method !== 0 && method !== 8) throw new Error(`Invalid ZIP: unsupported compression for "${name}"`);
        if (!name.endsWith('/')) {
            if (uncompressedSize > MAX_ENTRY_BYTES) throw new Error(`Invalid ZIP: entry "${name}" is too large`);
            totalBytes += uncompressedSize;
            if (totalBytes > MAX_TOTAL_BYTES) throw new Error('Invalid ZIP: total uncompressed size too large');
            entries.push({ name, data: readEntry(buffer, name, { method, compressedSize, uncompressedSize, expectedCrc, localOffset, centralOffset }) });
        }
        pos += 46 + nameLength + extraLength + commentLength;
    }
    if (pos !== centralOffset + centralSize) throw new Error('Invalid ZIP: central directory size mismatch');
    return entries;
}

function readEntry(buffer, name, { method, compressedSize, uncompressedSize, expectedCrc, localOffset, centralOffset }) {
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
        throw new Error(`Invalid ZIP: bad local header for "${name}"`);
    }
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length || dataEnd > centralOffset) {
        throw new Error(`Invalid ZIP: compressed data out of bounds for "${name}"`);
    }
    const compressed = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
        if (compressedSize !== uncompressedSize) throw new Error(`Invalid ZIP: size mismatch for "${name}"`);
        data = Buffer.from(compressed);
    } else {
        try {
            data = zlib.inflateRawSync(compressed, { maxOutputSize: Math.max(uncompressedSize, 1) });
        } catch (err) {
            throw new Error(`Invalid ZIP: corrupted compressed data for "${name}": ${err.message}`);
        }
    }
    if (data.length !== uncompressedSize) throw new Error(`Invalid ZIP: size mismatch for "${name}"`);
    if (crc32(data) !== expectedCrc) throw new Error(`Invalid ZIP: CRC mismatch for "${name}"`);
    return data;
}

// ---------------------------------------------------------------- backup parser

const VALID_ID = /^[^@\s]+@(c\.us|lid|g\.us)$/;
const baseName = (name) => String(name).split(/[\\/]/).pop();

/** Reads progress.json from the entries; returns a map of file basename -> { id, name, isGroup }. */
function progressMap(entries) {
    const found = entries.find((e) => baseName(e.name) === 'progress.json');
    if (!found) return new Map();
    let parsed;
    try {
        parsed = JSON.parse(found.data.toString('utf8'));
    } catch {
        return new Map();
    }
    const chats = parsed && typeof parsed === 'object' ? parsed.chats : null;
    if (!chats || typeof chats !== 'object') return new Map();
    const map = new Map();
    for (const [id, info] of Object.entries(chats)) {
        const file = info && info.file ? baseName(info.file) : null;
        if (file && !map.has(file)) map.set(file, { id, name: info.name, isGroup: info.isGroup });
    }
    return map;
}

/**
 * Turns ZIP entries into restore candidates.
 * Returns { chats, skipped }: each chat is { id, name, isGroup, fileName, content }.
 * Groups are kept (flagged) so the restore engine can report them.
 */
function parseBackup(entries) {
    const progress = progressMap(entries);
    const seen = new Set();
    const chats = [];
    const skipped = [];
    for (const { name, data } of entries) {
        const fileName = baseName(name);
        if (!/\.txt$/i.test(fileName) || fileName.toLowerCase() === 'index.txt') continue;
        const fromProgress = progress.get(fileName);
        let id;
        if (fromProgress) {
            id = fromProgress.id;
        } else {
            const stem = fileName.slice(0, -4);
            id = stem.slice(stem.lastIndexOf('_') + 1);
        }
        if (!VALID_ID.test(id)) {
            skipped.push({ fileName, reason: 'invalid chat id' });
            continue;
        }
        if (seen.has(id)) {
            skipped.push({ fileName, reason: 'duplicate chat id' });
            continue;
        }
        const content = data.toString('utf8');
        const title = content.split(/\r?\n/).find((line) => line.trim());
        if (!title) {
            skipped.push({ fileName, reason: 'malformed file: no title line' });
            continue;
        }
        seen.add(id);
        chats.push({
            id,
            name: title.trim() || (fromProgress && fromProgress.name) || id,
            isGroup: fromProgress && typeof fromProgress.isGroup === 'boolean' ? fromProgress.isGroup : id.endsWith('@g.us'),
            fileName,
            content,
        });
    }
    return { chats, skipped };
}

// ---------------------------------------------------------------- CLI args

/**
 * Parses restore command line arguments.
 * Returns { zipPath, apply, confirm, otherNumber, perfil, help }.
 * Dry-run is the default: without --aplicar and --confirmar-envios nothing is sent.
 * --perfil <id> selects an isolated session (session-<id>), so two restores
 * can run at once without sharing one Chrome profile or QR file.
 */
function parseRestoreArgs(argv) {
    const args = Array.isArray(argv) ? argv : process.argv.slice(2);
    let zipPath = null;
    let apply = false;
    let confirm = false;
    let otherNumber = false;
    let perfil = null;
    let help = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--ayuda' || arg === '-h') {
            help = true;
        } else if (arg === '--aplicar') {
            apply = true;
        } else if (arg === '--confirmar-envios') {
            confirm = true;
        } else if (arg === '--otro-numero') {
            otherNumber = true;
        } else if (arg === '--perfil') {
            const next = args[++i];
            if (!next || !/^[A-Za-z0-9_-]{1,32}$/.test(next)) {
                throw new Error('--perfil necesita un identificador (letras, números, - o _; máx 32)');
            }
            perfil = next;
        } else if (arg.startsWith('-')) {
            throw new Error(`Argumento no reconocido: ${arg}`);
        } else if (zipPath) {
            throw new Error('Solo se acepta un archivo ZIP');
        } else {
            zipPath = arg;
        }
    }
    if (help) return { zipPath, apply, confirm, otherNumber, perfil, help };
    if (!zipPath) throw new Error('Falta el archivo ZIP: npm run restaurar -- <archivo.zip>');
    if (apply !== confirm) {
        throw new Error('Para enviar necesitas ambos: --aplicar --confirmar-envios (sin ellos es solo análisis)');
    }
    return { zipPath, apply, confirm, otherNumber, perfil, help };
}

/** Reads a ZIP file from disk enforcing a size cap before reading it. */
function readZipFile(filePath, maxBytes = MAX_ZIP_BYTES) {
    const stat = fs.statSync(filePath);
    if (stat.size > maxBytes) {
        throw new Error(`El archivo ZIP es demasiado grande (${stat.size} bytes, máximo ${maxBytes} bytes)`);
    }
    const buffer = fs.readFileSync(filePath);
    if (buffer.length > maxBytes) {
        throw new Error(`El archivo ZIP es demasiado grande (${buffer.length} bytes, máximo ${maxBytes} bytes)`);
    }
    return { buffer, entries: readZip(buffer) };
}

module.exports = { readZip, readZipFile, parseBackup, parseRestoreArgs, MAX_ENTRIES, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES, MAX_ZIP_BYTES };
