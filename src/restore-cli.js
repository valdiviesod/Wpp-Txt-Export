'use strict';

// Restore CLI: separate session, analysis by default, explicit apply+confirm to send.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const { readZipFile, parseBackup, parseRestoreArgs } = require('./zip-reader');
const { Restorer } = require('./restore');
const { createLogger, AbortError, errorText, withTimeout } = require('./runtime');

const ROOT = path.resolve(__dirname, '..');
const RESTORE_DIR = path.join(ROOT, 'restore');
const SESSION_DIR = path.join(ROOT, 'session-restauracion');
const QR_FILE = path.join(ROOT, 'qr-restauracion.png');

const READY_TIMEOUT_MS = 10 * 60 * 1000;

let stopping = false;
let activeClient = null;
let log = null;

function findBrowser() {
    const { CHROME_PATH, PROGRAMFILES, LOCALAPPDATA } = process.env;
    const programFilesX86 = process.env['PROGRAMFILES(X86)'];
    const candidates = [
        CHROME_PATH,
        ...[PROGRAMFILES, programFilesX86, LOCALAPPDATA].filter(Boolean).map((base) => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe')),
        ...[programFilesX86, PROGRAMFILES].filter(Boolean).map((base) => path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    ];
    return candidates.find((file) => file && fs.existsSync(file));
}

function createClient(executablePath, perfil) {
    return new Client({
        authStrategy: new LocalAuth({ dataPath: SESSION_DIR, clientId: perfil || undefined }),
        authTimeoutMs: 120000,
        webVersionCache: { type: 'local', path: path.join(SESSION_DIR, perfil ? `web-cache-${perfil}` : 'web-cache') },
        puppeteer: {
            executablePath,
            headless: true,
            protocolTimeout: 15 * 60 * 1000,
            handleSIGINT: false,
            handleSIGTERM: false,
            handleSIGHUP: false,
            args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions'],
        },
    });
}

async function destroyClient(client) {
    if (!client) return;
    const browser = client.pupBrowser;
    try {
        await withTimeout(client.destroy(), 15000, 'cerrar navegador');
    } catch (err) {
        if (log) log.warn('Al cerrar el navegador: %s', errorText(err));
    }
    try {
        if (browser?.connected) browser.process()?.kill();
    } catch {
        /* ya estaba cerrado */
    }
}

function removeQr(qrFile) {
    try {
        fs.rmSync(qrFile || QR_FILE, { force: true });
    } catch (err) {
        if (log) log.warn('No se pudo borrar %s: %s', qrFile || QR_FILE, errorText(err));
    }
}

function printHelp() {
    console.log([
        'Restauración de backup ZIP de WhatsApp',
        '',
        'Uso: npm run restaurar -- <archivo.zip> [opciones]',
        '',
        'Por defecto solo analiza: no crea contactos ni envía mensajes.',
        'Para enviar exactamente un documento .txt por chat usa ambas:',
        '  --aplicar --confirmar-envios',
        '',
        'Opciones:',
        '  --aplicar           Enviar los documentos (requiere --confirmar-envios)',
        '  --confirmar-envios  Confirma los envíos (requiere --aplicar)',
        '  --otro-numero       Borra la sesión de restauración y pide QR nuevo',
        '  --perfil <id>       Sesión aislada session-<id> + QR propio (permite 2 a la vez)',
        '  --ayuda, -h         Muestra esta ayuda',
        '',
        'Ejemplos:',
        '  npm run restaurar -- backup.zip',
        '  npm run restaurar -- backup.zip --aplicar --confirmar-envios',
        '  restaurar.cmd backup.zip --aplicar --confirmar-envios --perfil 2',
    ].join('\n'));
}

// Writes restore/<sha256>/reporte.txt with every skipped chat and its reason.
function writeReport(stateDir, analysis, parseSkipped, restoreSkipped) {
    const lines = [];
    lines.push('Reporte de restauración');
    lines.push('');
    if (analysis) {
        lines.push('Modo: análisis (no se crearon contactos ni se enviaron mensajes)');
    } else {
        lines.push('Modo: envío');
    }
    lines.push('');
    lines.push(`Omitidos por el lector (${parseSkipped.length}):`);
    for (const item of parseSkipped) {
        lines.push(`- ${item.fileName || 'archivo'}: ${item.reason}`);
    }
    lines.push('');
    lines.push(`Omitidos por la restauración (${restoreSkipped.length}):`);
    for (const item of restoreSkipped) {
        const chat = item.chat || {};
        const label = chat.name ? `${chat.name} (${chat.id})` : String(chat.id || 'desconocido');
        lines.push(`- ${label}: ${item.reason}`);
    }
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'reporte.txt'), `${lines.join('\r\n')}\r\n`, 'utf8');
    log.info('Reporte guardado en %s', path.join(stateDir, 'reporte.txt'));
}

function printSummary(stats, analysis) {
    log.info('================ RESUMEN ================');
    if (analysis) log.info('Modo: análisis (no se crearon contactos ni se enviaron mensajes)');
    log.info('Planificados: %s', stats.planned);
    log.info('Enviados: %s', stats.sent);
    log.info('Contactos creados: %s', stats.contactsCreated);
    log.info('Errores de contacto: %s', stats.contactErrors);
    log.info('Fallidos: %s', stats.failed);
    log.info('Omitidos: %s', stats.skipped);
}

async function main() {
    // Parse args first: help never needs a ZIP or WhatsApp.
    const args = parseRestoreArgs(process.argv.slice(2));
    if (args.help) {
        printHelp();
        return;
    }
    if (Number(process.versions.node.split('.')[0]) < 18) {
        console.error(`Se necesita Node.js 18 o superior (tienes ${process.versions.node})`);
        process.exitCode = 1;
        return;
    }

    // Validate ZIP and parse the backup before opening WhatsApp.
    const zipPath = path.resolve(args.zipPath);
    if (!fs.existsSync(zipPath)) {
        console.error(`No se encontró el archivo ZIP: ${args.zipPath}`);
        process.exitCode = 1;
        return;
    }
    let zipBytes;
    let backup;
    try {
        const loaded = readZipFile(zipPath);
        zipBytes = loaded.buffer;
        const entries = loaded.entries;
        backup = parseBackup(entries);
    } catch (err) {
        console.error(`ZIP inválido: ${errorText(err)}`);
        process.exitCode = 1;
        return;
    }

    const sha = crypto.createHash('sha256').update(zipBytes).digest('hex');
    const stateDir = path.join(RESTORE_DIR, sha);
    fs.mkdirSync(stateDir, { recursive: true });
    log = createLogger(path.join(stateDir, 'log.txt'));
    const analysis = !args.apply;

    // Open WhatsApp only after validation.
    const executablePath = findBrowser();
    if (!executablePath) {
        log.error('No se encontró Google Chrome. Instálalo o define la variable CHROME_PATH con la ruta de chrome.exe.');
        process.exitCode = 1;
        return;
    }
    log.info('Navegador: %s', executablePath);
    const qrFile = args.perfil ? path.join(ROOT, `qr-restauracion-${args.perfil}.png`) : QR_FILE;
    const savedSession = path.join(SESSION_DIR, args.perfil ? `session-${args.perfil}` : 'session');
    if (!args.otherNumber && fs.existsSync(savedSession)) {
        log.info('Sesión guardada encontrada: se reutiliza sin QR (sin --otro-numero nunca se borra)');
    }
    if (args.otherNumber) {
        log.info('--otro-numero: se borra la sesión de restauración y se pedirá un QR nuevo');
        const sessionName = args.perfil ? `session-${args.perfil}` : 'session';
        fs.rmSync(path.join(SESSION_DIR, sessionName), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }

    const client = createClient(executablePath, args.perfil);
    activeClient = client;
    let outcome = 'failed';
    let fatalError = false;

    const done = new Promise((resolve) => {
        let alive = true;
        let watchdog = null;
        let restorePromise = null;
        const isAlive = () => alive && !stopping;
        const clearWatchdog = () => clearTimeout(watchdog);
        const armWatchdog = () => {
            clearWatchdog();
            watchdog = setTimeout(() => {
                log.warn('WhatsApp no llegó a estar listo a tiempo');
                finish('failed');
            }, READY_TIMEOUT_MS);
        };

        async function finish(outcome) {
            if (!alive) return;
            alive = false;
            clearWatchdog();
            await destroyClient(client);
            removeQr(qrFile);
            resolve(outcome);
        }

        client.on('qr', (qr) => {
            clearWatchdog();
            log.info('Escanea el QR: WhatsApp > Dispositivos vinculados > Vincular un dispositivo');
            try {
                qrcodeTerminal.generate(qr, { small: true });
            } catch (err) {
                log.error('No se pudo dibujar el QR: %s', errorText(err));
            }
            QRCode.toFile(qrFile, qr, { width: 512, margin: 4 })
                .then(() => log.info('QR guardado también en %s', qrFile))
                .catch((err) => log.error('No se pudo guardar qr-restauracion.png: %s', errorText(err)));
        });

        client.on('loading_screen', (percent) => {
            log.info('Cargando WhatsApp: %s%', percent);
            if (!restorePromise) armWatchdog();
        });

        client.on('authenticated', () => {
            log.info('Sesión autenticada');
            removeQr(qrFile);
            if (!restorePromise) armWatchdog();
        });

        client.on('auth_failure', (message) => {
            log.error('Fallo de autenticación: %s', message);
            fatalError = true;
            void finish('failed');
        });

        client.on('disconnected', (reason) => {
            log.warn('Desconectado: %s', reason);
            if (/UNPAIRED|LOGOUT/i.test(String(reason))) {
                log.error('El teléfono desvinculó el dispositivo: re-escanea el QR con el mismo comando; el progreso guardado se retoma solo.');
            }
            void finish('failed');
        });

        client.on('ready', () => {
            if (restorePromise || !alive) return;
            clearWatchdog();
            removeQr(qrFile);
            log.info('WhatsApp listo');
            client.pupBrowser?.once('disconnected', () => {
                log.warn('El navegador se cerró');
                void finish('failed');
            });
            client.pupPage?.on('error', (err) => {
                log.warn('La página falló: %s', errorText(err));
                void finish('failed');
            });

            restorePromise = (async () => {
                const wid = client.info?.wid;
                const number = wid?.user || String(wid?._serialized || '').split('@')[0] || 'sin_numero';
                log.info('Cuenta destino: %s', number);
                const restorer = new Restorer({ client, backup, log, stateDir, accountId: number, isAlive });
                const stats = await restorer.run({ apply: args.apply, confirm: args.confirm });
                printSummary(stats, analysis);
                writeReport(stateDir, analysis, backup.skipped || [], stats.skippedItems || []);
                outcome = stats.failed > 0 ? 'failed' : 'done';
                if (stats.failed > 0) fatalError = true;
                await finish(outcome);
            })().catch((err) => {
                if (err instanceof AbortError) { void finish('failed'); return; }
                log.error('Error durante la restauración: %s', errorText(err));
                fatalError = true;
                void finish('failed');
            });
        });

        log.info('Iniciando WhatsApp Web...');
        armWatchdog();
        client.initialize().catch((err) => {
            const text = errorText(err);
            if (/already running/i.test(text)) log.error('Hay otro Chrome usando esta sesión de restauración. Usa --perfil <id> distinto para correr dos a la vez.');
            log.error('No se pudo iniciar: %s', text);
            fatalError = true;
            void finish('failed');
        });
    });

    const shutdown = async (signal) => {
        if (stopping) {
            log.warn('Segunda señal: cierre forzado');
            process.exit(1);
        }
        stopping = true;
        log.info('%s recibido: cerrando...', signal);
        await destroyClient(activeClient);
        removeQr(qrFile);
        process.exit(0);
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
        process.on(signal, () => void shutdown(signal));
    }
    process.on('unhandledRejection', (err) => log.warn('Error asíncrono ignorado: %s', errorText(err)));
    process.on('uncaughtException', (err) => log.error('Error no controlado (se continúa): %s', err?.stack || err));

    outcome = await done;
    if (outcome !== 'done' || fatalError) process.exitCode = 1;
}

main().catch((err) => {
    if (log) log.error('Error fatal: %s', err?.stack || err);
    else console.error(`Error fatal: ${err?.stack || err}`);
    process.exitCode = 1;
});

