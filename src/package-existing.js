'use strict';

// Ordena una exportación antigua (archivos sueltos en export/) en export/<número>_<fecha>/
// y crea su .zip. No se conecta a WhatsApp.
//   npm run empaquetar -- 593999999999

const fs = require('fs');
const path = require('path');
const u = require('./export-utils');
const { zipRun, runStamp } = require('./backup');

function packageExisting(exportDir, number) {
    const progress = u.readJson(path.join(exportDir, 'progress.json'), null);
    if (!progress?.chats) throw new Error('No hay archivos sueltos que empaquetar en export');

    // Solo se actúa si el programa anterior ya mostró su resumen final.
    const log = fs.readFileSync(path.join(exportDir, 'log.txt'), 'utf8');
    if (log.lastIndexOf(' RESUMEN ') < log.lastIndexOf(' Navegador: ')) {
        throw new Error('La última exportación no ha terminado. Espera al resumen final antes de empaquetar.');
    }

    const dir = path.join(exportDir, `${u.sanitizeName(number)}_${runStamp()}`);
    fs.mkdirSync(dir);
    const files = [...Object.values(progress.chats).map((c) => c.file), 'index.txt', 'progress.json'];
    for (const file of new Set(files.filter(Boolean))) {
        const from = path.join(exportDir, file);
        if (fs.existsSync(from)) u.renameWithRetry(from, path.join(dir, file));
    }
    u.writeFileAtomic(path.join(dir, 'progress.json'), JSON.stringify({ ...progress, finishedAt: new Date().toISOString() }, null, 1));
    return zipRun(dir);
}

if (require.main === module) {
    const number = (process.argv[2] || '').replace(/\D/g, '');
    if (!number) {
        console.error('Indica el número vinculado, solo dígitos con código de país: npm run empaquetar -- 593999999999');
        process.exit(1);
    }
    try {
        console.log('ZIP creado: %s', packageExisting(path.resolve(__dirname, '..', 'export'), number));
    } catch (err) {
        console.error(err.message);
        process.exit(1);
    }
}

module.exports = { packageExisting };
