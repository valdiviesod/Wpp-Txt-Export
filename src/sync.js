'use strict';

// Espera corta a que lleguen los chats y el historial antes de exportar. Solo lee.

const { sleep, withTimeout, errorText } = require('./runtime');

const SYNC = { minMs: 20000, maxMs: 60000, pollMs: 3000, stablePolls: 3 };

/** Se ejecuta dentro de WhatsApp Web: cuenta chats y mensajes ya guardados en el navegador. */
async function countInPage() {
    const chats = window.require('WAWebCollections').Chat.getModelsArray().length;
    let messages = -1; // -1: no se pudo contar
    try {
        // Se comprueba que la base exista para no crear una vacía al abrirla.
        const known = await indexedDB.databases();
        if (known.some((d) => d.name === 'model-storage')) {
            messages = await new Promise((resolve) => {
                const request = indexedDB.open('model-storage');
                request.onerror = () => resolve(-1);
                request.onsuccess = () => {
                    const db = request.result;
                    try {
                        const count = db.transaction('message', 'readonly').objectStore('message').count();
                        count.onsuccess = () => resolve(count.result);
                        count.onerror = () => resolve(-1);
                        count.transaction.oncomplete = () => db.close();
                    } catch {
                        db.close();
                        resolve(-1);
                    }
                };
            });
        }
    } catch {
        /* se sigue solo con la cantidad de chats */
    }
    return { chats, messages };
}

/** Termina cuando chats y mensajes dejan de crecer, entre minMs y maxMs. */
async function waitForSync({ page, log, isAlive, options = {} }) {
    const { minMs, maxMs, pollMs, stablePolls } = { ...SYNC, ...options };
    log.info('Esperando a que llegue el historial (máximo %d segundos)...', Math.round(maxMs / 1000));
    const start = Date.now();
    let previous = '';
    let stable = 0;
    let last = { chats: 0, messages: -1 };
    while (Date.now() - start < maxMs) {
        await sleep(pollMs, isAlive);
        try {
            last = await withTimeout(page.evaluate(countInPage), 15000, 'contar mensajes');
        } catch (err) {
            log.warn('Sincronización: %s', errorText(err));
            stable = 0;
            continue;
        }
        const current = `${last.chats}/${last.messages}`;
        stable = last.chats > 0 && current === previous ? stable + 1 : 0;
        previous = current;
        if (stable >= stablePolls && Date.now() - start >= minMs) break;
    }
    log.info(
        'Sincronizado en %d s: %d chats, %s mensajes en el navegador',
        Math.round((Date.now() - start) / 1000),
        last.chats,
        last.messages < 0 ? '?' : last.messages,
    );
    return { ...last, settled: stable >= stablePolls };
}

/** Aviso si la mayoría de los chats quedó con un mensaje o ninguno. */
function looksEmpty(chats) {
    return chats.length >= 20 && chats.filter((c) => (c.messages || 0) <= 1).length > chats.length / 2;
}

module.exports = { waitForSync, looksEmpty, SYNC };
