'use strict';

// Escritor ZIP mínimo (formato estándar con compresión máxima), solo con módulos de Node.

const fs = require('fs');
const zlib = require('zlib');
const { renameWithRetry } = require('./export-utils');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});

function crc32(buffer) {
    let crc = 0xffffffff;
    for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
    return {
        time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
        date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
}

/** entries: [{ name: 'carpeta/archivo.txt', file: ruta en disco }] */
function writeZip(zipFile, entries) {
    if (entries.length > 65535) throw new Error('Demasiados archivos para un ZIP');
    const tmp = `${zipFile}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    const central = [];
    let offset = 0;
    const write = (buffer) => {
        fs.writeSync(fd, buffer);
        offset += buffer.length;
        if (offset > 0xffffffff) throw new Error('El ZIP superaría 4 GB');
    };

    try {
        for (const entry of entries) {
            const data = fs.readFileSync(entry.file);
            const compressed = zlib.deflateRawSync(data, { level: 9 });
            const name = Buffer.from(entry.name, 'utf8');
            const { time, date } = dosDateTime(fs.statSync(entry.file).mtime);

            // Campos comunes: versión, UTF-8, deflate, fecha, CRC, tamaños y longitud del nombre.
            const common = Buffer.alloc(26);
            common.writeUInt16LE(20, 0);
            common.writeUInt16LE(0x0800, 2);
            common.writeUInt16LE(8, 4);
            common.writeUInt16LE(time, 6);
            common.writeUInt16LE(date, 8);
            common.writeUInt32LE(crc32(data), 10);
            common.writeUInt32LE(compressed.length, 14);
            common.writeUInt32LE(data.length, 18);
            common.writeUInt16LE(name.length, 22);

            const start = offset;
            const localSignature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
            write(Buffer.concat([localSignature, common, name, compressed]));

            const header = Buffer.alloc(46);
            header.writeUInt32LE(0x02014b50, 0);
            header.writeUInt16LE(20, 4);
            common.copy(header, 6);
            header.writeUInt32LE(start, 42);
            central.push(Buffer.concat([header, name]));
        }

        const directory = Buffer.concat(central);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(entries.length, 8);
        end.writeUInt16LE(entries.length, 10);
        end.writeUInt32LE(directory.length, 12);
        end.writeUInt32LE(offset, 16);
        write(directory);
        write(end);
    } catch (err) {
        fs.closeSync(fd);
        fs.rmSync(tmp, { force: true });
        throw err;
    }
    fs.closeSync(fd);
    renameWithRetry(tmp, zipFile);
}

module.exports = { writeZip, crc32 };
