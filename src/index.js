'use strict';

// Punto de entrada: sesión de WhatsApp, QR, reconexión y cierre ordenado.

const fs = require('fs');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const { Exporter, Store } = require('./exporter');
const { runFolder, zipRun } = require('./backup');
const { fmt } = require('./export-utils');
const { waitForSync, looksEmpty } = require('./sync');
const { createLogger, AbortError, errorText, sleep, withTimeout } = require('./runtime');

const ROOT = path.resolve(__dirname, '..');
const EXPORT_DIR = path.join(ROOT, 'export');
const SESSION_DIR = path.join(ROOT, 'session');
const QR_FILE = path.join(ROOT, 'qr.png');

const READY_TIMEOUT_MS = 10 * 60 * 1000;

const log = createLogger(path.join(EXPORT_DIR, 'log.txt'));
const otherNumber = process.argv.includes('--otro-numero');

let stopping = false;
let activeClient = null;
let activeStore = null;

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

function createClient(executablePath) {
    return new Client({
        authStrategy: new LocalAuth({ dataPath: SESSION_DIR }),
        authTimeoutMs: 120000,
        webVersionCache: { type: 'local', path: path.join(SESSION_DIR, 'web-cache') },
        puppeteer: {
            executablePath,
            headless: true,
            protocolTimeout: 15 * 60 * 1000,
            // El cierre lo gestiona este programa para poder guardar el progreso antes.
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
        log.warn('Al cerrar el navegador: %s', errorText(err));
    }
    try {
        if (browser?.connected) browser.process()?.kill();
    } catch {
        /* ya estaba cerrado */
    }
}

function removeQr() {
    try {
        fs.rmSync(QR_FILE, { force: true });
    } catch (err) {
        log.warn('No se pudo borrar qr.png: %s', errorText(err));
    }
}

/**
 * Una sesión completa. Termina con:
 *   'done'    exportación finalizada
 *   'restart' hay que reconectar
 *   'logout'  la sesión se invalidó: borrar y pedir QR
 */
function runSession(executablePath) {
    const client = createClient(executablePath);
    activeClient = client;

    return new Promise((resolve) => {
        let alive = true;
        let exportPromise = null;
        let watchdog = null;
        const isAlive = () => alive && !stopping;

        const clearWatchdog = () => clearTimeout(watchdog);
        const armWatchdog = () => {
            clearWatchdog();
            watchdog = setTimeout(() => finish('restart', 'WhatsApp no llegó a estar listo a tiempo'), READY_TIMEOUT_MS);
        };

        async function finish(outcome, reason) {
            if (!alive) return;
            alive = false;
            clearWatchdog();
            if (reason) log.warn(reason);
            // Dar tiempo a que la exportación en curso se detenga antes de abrir otra.
            if (exportPromise && outcome !== 'done') {
                await withTimeout(exportPromise, 20000, 'detener exportación').catch(() => {});
            }
            await destroyClient(client);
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
            QRCode.toFile(QR_FILE, qr, { width: 512, margin: 4 })
                .then(() => log.info('QR guardado también en %s', QR_FILE))
                .catch((err) => log.error('No se pudo guardar qr.png: %s', errorText(err)));
        });

        client.on('loading_screen', (percent) => {
            log.info('Cargando WhatsApp: %s%', percent);
            if (!exportPromise) armWatchdog();
        });

        client.on('authenticated', () => {
            log.info('Sesión autenticada');
            removeQr();
            if (!exportPromise) armWatchdog();
        });

        client.on('auth_failure', (message) => finish('logout', `Fallo de autenticación: ${message}`));

        client.on('disconnected', (reason) => finish(reason === 'LOGOUT' ? 'logout' : 'restart', `Desconectado: ${reason}`));

        client.on('ready', () => {
            // La librería puede emitir "ready" más de una vez.
            if (exportPromise || !alive) return;
            clearWatchdog();
            removeQr();
            log.info('WhatsApp listo');
            client.pupBrowser?.once('disconnected', () => finish('restart', 'El navegador se cerró'));
            client.pupPage?.on('error', (err) => finish('restart', `La página falló: ${errorText(err)}`));

            exportPromise = (async () => {
                await waitForSync({ page: client.pupPage, log, isAlive });
                const wid = client.info?.wid;
                const number = wid?.user || String(wid?._serialized || '').split('@')[0] || 'sin_numero';
                const owner = String(client.info?.pushname || '').trim(); // nombre del perfil
                const { dir, resumed } = runFolder(EXPORT_DIR, number, owner);
                const store = new Store(dir, log);
                activeStore = store;
                store.data.owner = { number, name: owner };
                store.save();
                log.info('%s: %s', resumed ? 'Retomando la carpeta' : 'Carpeta nueva', dir);

                const exporter = new Exporter({
                    client,
                    store,
                    log,
                    isAlive,
                    onSessionLost: (reason) => finish('restart', `Se perdió la conexión con el navegador: ${reason}`),
                });
                const stats = await exporter.run();
                printSummary(store, stats);
                try {
                    const zipFile = zipRun(dir);
                    store.data.finishedAt = new Date().toISOString();
                    store.save();
                    log.info('ZIP creado: %s (%s KB)', zipFile, fmt(Math.ceil(fs.statSync(zipFile).size / 1024)));
                } catch (err) {
                    log.error('No se pudo crear el ZIP: %s. Ejecuta "npm start" de nuevo.', errorText(err));
                }
                await finish('done');
            })().catch((err) => {
                if (err instanceof AbortError) return;
                // Sin await: finish espera a esta misma promesa.
                void finish('restart', `Error durante la exportación: ${errorText(err)}`);
            });
        });

        log.info('Iniciando WhatsApp Web...');
        armWatchdog(); // se detiene al mostrar el QR o al quedar listo
        client.initialize().catch((err) => {
            const text = errorText(err);
            if (/already running/i.test(text)) log.error('Hay otro Chrome usando ./session. Cierra la otra ejecución del programa.');
            finish('restart', `No se pudo iniciar: ${text}`);
        });
    });
}

function printSummary(store, stats) {
    const chats = Object.values(store.data.chats);
    const totalMessages = chats.reduce((total, c) => total + (c.messages || 0), 0);
    const pending = chats.filter((c) => c.status !== 'done').length;
    log.info('================ RESUMEN ================');
    log.info('Chats exportados ahora: %s (ya completos y omitidos: %s)', fmt(stats.chats), fmt(stats.skipped));
    log.info('Mensajes exportados ahora: %s', fmt(stats.messages));
    log.info('Errores: %s (chats fallidos: %s)', fmt(stats.errors), fmt(stats.failed));
    log.info('Total acumulado: %s chats, %s mensajes', fmt(chats.length), fmt(totalMessages));
    if (pending) log.info('Quedaron %s chats incompletos o fallidos (ver index.txt).', fmt(pending));
    if (looksEmpty(chats)) {
        log.warn('AVISO: la mayoría de los chats tiene 1 mensaje o ninguno; es posible que el historial no hubiera llegado.');
        log.warn('Deja el celular conectado unos minutos y ejecuta de nuevo SIN --otro-numero.');
    }
    log.info('Resultado en: %s', store.exportDir);
}

function setupProcessHandlers() {
    const shutdown = async (signal) => {
        if (stopping) {
            log.warn('Segunda señal: cierre forzado');
            process.exit(1);
        }
        stopping = true;
        log.info('%s recibido: guardando progreso y cerrando...', signal);
        try {
            activeStore?.save();
            activeStore?.writeIndex();
            log.info('Progreso guardado. Para reanudar: npm start');
        } catch (err) {
            log.error('No se pudo guardar el progreso: %s', errorText(err));
        }
        await destroyClient(activeClient);
        removeQr();
        process.exit(0);
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
        process.on(signal, () => void shutdown(signal));
    }
    // La librería puede lanzar errores sueltos al recargar la página o cerrar sesión.
    process.on('unhandledRejection', (err) => log.warn('Error asíncrono ignorado: %s', errorText(err)));
    process.on('uncaughtException', (err) => log.error('Error no controlado (se continúa): %s', err?.stack || err));
}

async function main() {
    if (Number(process.versions.node.split('.')[0]) < 18) {
        log.error('Se necesita Node.js 18 o superior (tienes %s)', process.versions.node);
        process.exitCode = 1;
        return;
    }
    setupProcessHandlers();

    const executablePath = findBrowser();
    if (!executablePath) {
        log.error('No se encontró Google Chrome. Instálalo o define la variable CHROME_PATH con la ruta de chrome.exe.');
        process.exitCode = 1;
        return;
    }
    log.info('Navegador: %s', executablePath);
    if (otherNumber) {
        log.info('--otro-numero: se borra la sesión guardada y se pedirá un QR nuevo');
        fs.rmSync(path.join(SESSION_DIR, 'session'), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }

    let failures = 0;
    while (!stopping) {
        const startedAt = Date.now();
        let outcome;
        try {
            outcome = await runSession(executablePath);
        } catch (err) {
            log.error('La sesión falló: %s', errorText(err));
            outcome = 'restart';
        }
        if (stopping || outcome === 'done') break;

        failures = Date.now() - startedAt > 10 * 60 * 1000 ? 1 : failures + 1;
        const wait = Math.min(2000 * 2 ** (failures - 1), 5 * 60 * 1000);
        log.info('Reconectando en %d segundos...', Math.round(wait / 1000));
        await sleep(wait, () => !stopping).catch(() => {});

        if (outcome === 'logout' && !stopping) {
            log.warn('La sesión ya no es válida: se borra y se pedirá un QR nuevo');
            try {
                fs.rmSync(path.join(SESSION_DIR, 'session'), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
            } catch (err) {
                log.error('No se pudo borrar la sesión: %s', errorText(err));
            }
        }
    }

    if (!stopping) {
        removeQr();
        log.info('Terminado.');
        // Chrome puede dejar temporizadores internos abiertos.
        setTimeout(() => process.exit(0), 2000).unref();
    }
}

main().catch((err) => {
    log.error('Error fatal: %s', err?.stack || err);
    process.exitCode = 1;
});
