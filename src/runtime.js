'use strict';

// Registro, pausas, tiempos límite y reintentos.

const fs = require('fs');
const path = require('path');
const util = require('util');

const pad = (n) => String(n).padStart(2, '0');

function createLogger(logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const write = (level, args) => {
        const d = new Date();
        const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        const line = `[${stamp}] ${level} ${util.format(...args)}`;
        try {
            (level === 'ERROR' ? console.error : console.log)(line);
        } catch {
            /* consola cerrada */
        }
        try {
            fs.appendFileSync(logFile, `${line}\r\n`);
        } catch {
            /* el registro nunca debe detener el programa */
        }
    };
    return {
        info: (...args) => write('INFO ', args),
        warn: (...args) => write('WARN ', args),
        error: (...args) => write('ERROR', args),
    };
}

/** La exportación se interrumpió (Ctrl+C o desconexión): no es un fallo del chat. */
class AbortError extends Error {
    constructor(message = 'Exportación interrumpida') {
        super(message);
        this.name = 'AbortError';
    }
}

const errorText = (err) => String(err?.message || err).split('\n')[0].slice(0, 300);

/** Errores que indican que el navegador o la página ya no existen. */
const isSessionLost = (err) =>
    /Target closed|Session closed|detached Frame|Execution context was destroyed|Connection closed|Browser (has )?disconnected|browser has disconnected|Page crashed/i.test(
        String(err?.message || err),
    );

async function sleep(ms, isAlive = () => true) {
    const end = Date.now() + ms;
    for (;;) {
        if (!isAlive()) throw new AbortError();
        const left = end - Date.now();
        if (left <= 0) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(left, 200)));
    }
}

function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Tiempo de espera agotado: ${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Reintentos con espera exponencial (base, 2×base, 4×base...). */
async function retry(task, { attempts, baseDelay, isAlive, onRetry }) {
    for (let attempt = 1; ; attempt++) {
        if (!isAlive()) throw new AbortError();
        try {
            return await task(attempt);
        } catch (err) {
            if (err instanceof AbortError || isSessionLost(err) || attempt >= attempts) throw err;
            const delay = baseDelay * 2 ** (attempt - 1) + Math.random() * baseDelay * 0.25;
            onRetry?.(err, attempt, delay);
            await sleep(delay, isAlive);
        }
    }
}

module.exports = { createLogger, AbortError, errorText, isSessionLost, sleep, withTimeout, retry };
