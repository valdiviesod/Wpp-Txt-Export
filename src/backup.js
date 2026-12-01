'use strict';

// Una carpeta por número y por ejecución: export/<número>_<fecha>/ y su .zip.

const fs = require('fs');
const path = require('path');
const u = require('./export-utils');
const { writeZip } = require('./zip');

const pad = (n) => String(n).padStart(2, '0');

function runStamp(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/**
 * Carpeta para este número. Si la última ejecución no terminó, se retoma;
 * si terminó (o no hay ninguna), se crea una nueva.
 */
function runFolder(exportDir, number, owner) {
    const prefix = `${u.sanitizeName(number)}_`;
    const label = owner ? `${u.sanitizeName(owner, 30)}_` : '';
    fs.mkdirSync(exportDir, { recursive: true });
    const last = fs
        .readdirSync(exportDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith(prefix) && /\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d$/.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => a.slice(-19).localeCompare(b.slice(-19))) // por fecha, aunque cambie el nombre
        .pop();
    if (last) {
        const progress = u.readJson(path.join(exportDir, last, 'progress.json'), null);
        if (!progress?.finishedAt) return { dir: path.join(exportDir, last), resumed: true };
    }
    return { dir: path.join(exportDir, `${prefix}${label}${runStamp()}`), resumed: false };
}

/** Comprime los .txt de la carpeta en <carpeta>.zip, al lado de ella. */
function zipRun(dir) {
    const folder = path.basename(dir);
    const entries = fs
        .readdirSync(dir)
        .filter((file) => file.endsWith('.txt'))
        .sort()
        .map((file) => ({ name: `${folder}/${file}`, file: path.join(dir, file) }));
    const zipFile = `${dir}.zip`;
    writeZip(zipFile, entries);
    return zipFile;
}

module.exports = { runFolder, zipRun, runStamp };
