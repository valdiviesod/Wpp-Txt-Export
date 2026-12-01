'use strict';

// Exportación de chats a texto plano, sin multimedia. SOLO LECTURA: aquí no se envía,
// no se marca como leído, no se borra ni se modifica nada en la cuenta.

const fs = require('fs');
const path = require('path');
const { Chat } = require('whatsapp-web.js');
const u = require('./export-utils');
const { AbortError, errorText, isSessionLost, sleep, withTimeout, retry } = require('./runtime');

const DEFAULTS = {
    pauseMin: 50,
    pauseMax: 200,
    fetchAttempts: 4,
    retryBaseDelay: 1000,
    historyStepTimeout: 30000, // un lote de historial que no responde en este tiempo se reintenta
    historyAttempts: 2,
};

/** Estado persistente: export/progress.json */
class Store {
    constructor(exportDir, log) {
        this.exportDir = exportDir;
        this.file = path.join(exportDir, 'progress.json');
        fs.mkdirSync(exportDir, { recursive: true });
        this.data = u.readJson(this.file, null, (backup) => log.warn('progress.json estaba dañado; copia en %s', backup)) || {};
        this.data.version = 1;
        this.data.chats ||= {};
    }

    entry(chatId) {
        return (this.data.chats[chatId] ||= { status: 'pending', messages: 0, errors: 0, crashes: 0 });
    }

    save() {
        const chats = Object.values(this.data.chats);
        this.data.completedChats = chats.filter((c) => c.status === 'done').length;
        this.data.processedMessages = chats.reduce((sum, c) => sum + (c.messages || 0), 0);
        this.data.updatedAt = new Date().toISOString();
        u.writeFileAtomic(this.file, JSON.stringify(this.data, null, 1));
    }

    writeIndex() {
        const lines = Object.values(this.data.chats)
            .filter((c) => c.name !== undefined)
            .sort((a, b) => a.name.localeCompare(b.name, 'es'))
            .map(
                (c) =>
                    `${c.name} | ${c.isGroup ? 'grupo' : 'personal'}${c.archived ? ', archivado' : ''} | ${u.fmt(c.messages)} mensajes | ${c.status} | ${c.file || '-'}`,
            );
        const owner = this.data.owner;
        const header = owner ? `Titular: ${owner.name || '(sin nombre)'}\r\nNúmero: +${owner.number}\r\n` : '';
        u.writeFileAtomic(path.join(this.exportDir, 'index.txt'), `${header}Chats: ${lines.length}\r\n\r\n${lines.join('\r\n')}\r\n`);
    }
}

class Exporter {
    constructor({ client, store, log, isAlive, onSessionLost, options = {} }) {
        this.client = client;
        this.store = store;
        this.log = log;
        this.isAlive = isAlive;
        this.onSessionLost = onSessionLost || (() => {});
        this.options = { ...DEFAULTS, ...options };
        this.names = new Map();
        this.current = null; // entrada del chat en curso
        this.stats = { chats: 0, skipped: 0, failed: 0, messages: 0, errors: 0 };
    }

    check() {
        if (!this.isAlive()) throw new AbortError();
    }

    /** Convierte la pérdida del navegador en una interrupción (no en un error del chat). */
    rethrowIfInterrupted(err) {
        if (err instanceof AbortError) throw err;
        if (isSessionLost(err) || !this.isAlive()) {
            if (this.isAlive() && this.current) {
                this.current.crashes++;
                this.store.save();
            }
            this.onSessionLost(errorText(err));
            throw new AbortError();
        }
    }

    recordError(entry, context, err) {
        this.stats.errors++;
        if (entry) entry.errors++;
        this.log.error('%s: %s', context, errorText(err));
    }

    retry(task, attempts, label) {
        return retry(task, {
            attempts,
            baseDelay: this.options.retryBaseDelay,
            isAlive: this.isAlive,
            onRetry: (err, n) => this.log.warn('%s: intento %d de %d falló (%s)', label, n, attempts, errorText(err)),
        });
    }

    // ------------------------------------------------------------ lista de chats

    async listChats() {
        let chats;
        try {
            chats = await this.retry(() => withTimeout(this.client.getChats(), 300000, 'getChats'), 3, 'Lista de chats');
        } catch (err) {
            this.rethrowIfInterrupted(err);
            // Un solo chat defectuoso hace fallar getChats entero: se lee la lista básica.
            this.log.warn('getChats falló (%s); se usa la lista básica de chats', errorText(err));
            const basic = await this.client.pupPage.evaluate(() =>
                window
                    .require('WAWebCollections')
                    .Chat.getModelsArray()
                    .map((c) => ({
                        id: { _serialized: c.id._serialized || c.id.$1 },
                        formattedTitle: c.formattedTitle,
                        isGroup: !!c.groupMetadata,
                        archive: !!c.archive,
                        t: c.t,
                    })),
            );
            chats = basic.map((data) => new Chat(this.client, data));
        }

        const unique = new Map();
        for (const chat of chats) {
            const id = chat?.id?._serialized;
            if (!id || id === 'status@broadcast' || /@\w*newsletter$/.test(id) || chat.isChannel) continue;
            unique.set(id, chat);
        }
        return [...unique.values()];
    }

    // ------------------------------------------------------------ historial

    /** Carga el historial por lotes dentro de WhatsApp Web, antes de leerlo. */
    async preloadHistory(chat, label) {
        let total = 0;
        let stalled = 0;
        let failures = 0;
        let lastReport = Date.now();
        while (stalled < 3) {
            this.check();
            let step;
            try {
                step = await withTimeout(
                    this.client.pupPage.evaluate(async (chatId) => {
                        const model = await window.WWebJS.getChat(chatId, { getAsModel: false });
                        const loaded = await window.require('WAWebChatLoadMessages').loadEarlierMsgs({ chat: model });
                        return { got: loaded?.length || 0, total: model.msgs.length };
                    }, chat.id._serialized),
                    this.options.historyStepTimeout,
                    'cargar historial',
                );
            } catch (err) {
                this.rethrowIfInterrupted(err);
                if (++failures >= this.options.historyAttempts) {
                    this.log.warn('%s: no se pudo cargar más historial (%s)', label, errorText(err));
                    return { loaded: total, complete: false };
                }
                await sleep(this.options.retryBaseDelay * 2 ** (failures - 1), this.isAlive);
                continue;
            }
            failures = 0;
            if (!step.got) return { loaded: step.total, complete: true };
            stalled = step.total > total ? 0 : stalled + 1;
            total = step.total;
            if (Date.now() - lastReport > 5000) {
                lastReport = Date.now();
                this.log.info('%s: cargando historial, %s mensajes...', label, u.fmt(total));
            }
            await sleep(10, this.isAlive);
        }
        return { loaded: total, complete: true };
    }

    async fetchAll(chat, entry, label) {
        // Si este chat ya tumbó el navegador varias veces, se pide cada vez menos.
        let preload = { loaded: 0, complete: false };
        let limits = [1000, 200];
        if (entry.crashes < 2) {
            preload = await this.preloadHistory(chat, label);
            // Si la carga se estancó, un límite finito evita que fetchMessages siga insistiendo.
            limits = [preload.complete ? Infinity : preload.loaded || 5000, 5000, 1000, 200];
        }
        let lastError;
        for (const [index, limit] of [...new Set(limits)].entries()) {
            try {
                const messages = await this.retry(
                    () => withTimeout(chat.fetchMessages({ limit }), 180000, 'fetchMessages'),
                    index === 0 ? this.options.fetchAttempts : 2,
                    `${label}: fetchMessages(${limit})`,
                );
                return { messages, complete: preload.complete && index === 0 };
            } catch (err) {
                this.rethrowIfInterrupted(err);
                lastError = err;
            }
        }
        throw lastError;
    }

    // ------------------------------------------------------------ nombres

    async contactName(id, fallback) {
        if (!id) return fallback || 'Desconocido';
        if (!this.names.has(id)) {
            let name = null;
            try {
                const c = await withTimeout(this.client.getContactById(id), 20000, 'contacto');
                name = c?.name || c?.pushname || c?.verifiedName || c?.shortName || (c?.number ? `+${c.number}` : null);
            } catch (err) {
                this.rethrowIfInterrupted(err); // un contacto sin datos no es un error
            }
            this.names.set(id, name);
        }
        return this.names.get(id) || fallback || `+${String(id).split('@')[0]}`;
    }

    async line(msg, chat) {
        const raw = msg.rawData || {};
        const idText = (value) => (typeof value === 'object' && value ? value._serialized || value.$1 : value) || undefined;
        const sender = msg.fromMe ? 'Yo' : await this.contactName(msg.author || msg.from || chat.id._serialized, raw.notifyName);
        let quotedName;
        if (msg.hasQuotedMsg) {
            const quotedId = idText(raw.quotedParticipant) || idText(raw.quotedMsg?.author);
            if (quotedId) quotedName = quotedId === this.client.info?.wid?._serialized ? 'Yo' : await this.contactName(quotedId);
        }
        return u.formatLine(msg, sender, quotedName);
    }

    // ------------------------------------------------------------ un chat

    fileFor(chatId, name, entry) {
        if (entry.file) return entry.file;
        const suffix = `_${u.sanitizeName(chatId, 60)}.txt`;
        const found = fs.readdirSync(this.store.exportDir).find((file) => file.endsWith(suffix));
        return found || `${u.sanitizeName(name)}${suffix}`;
    }

    async exportChat(chat, label) {
        const id = chat.id._serialized;
        const entry = this.store.entry(id);
        const name = chat.name || (await this.contactName(id));
        entry.name = name;
        entry.isGroup = !!chat.isGroup;
        entry.archived = !!chat.archived;
        entry.file = this.fileFor(id, name, entry);
        entry.status = 'in_progress';
        entry.errors = 0;
        this.current = entry;
        this.store.save();

        this.log.info('%s "%s": leyendo mensajes...', label, name);
        const { messages, complete } = await this.fetchAll(chat, entry, label);
        messages.sort((a, b) => a.timestamp - b.timestamp);

        const lines = [];
        let lastReport = Date.now();
        for (const msg of messages) {
            this.check();
            try {
                lines.push(await this.line(msg, chat));
            } catch (err) {
                this.rethrowIfInterrupted(err);
                this.recordError(entry, `Mensaje ${msg.id?._serialized} de "${name}"`, err);
            }
            if (Date.now() - lastReport > 5000) {
                lastReport = Date.now();
                this.log.info('%s - %s de %s mensajes', label, u.fmt(lines.length), u.fmt(messages.length));
            }
        }

        u.writeFileAtomic(path.join(this.store.exportDir, entry.file), `${name}\r\n\r\n${lines.join('\r\n')}\r\n`);

        // "incomplete" se vuelve a intentar en la próxima ejecución.
        entry.status = entry.errors || !complete ? 'incomplete' : 'done';
        entry.messages = lines.length;
        entry.crashes = 0;
        entry.updatedAt = new Date().toISOString();
        this.current = null;
        this.stats.chats++;
        this.stats.messages += lines.length;
        this.log.info('%s - %s mensajes%s', label, u.fmt(lines.length), entry.status === 'done' ? '' : ' (incompleto, se reintentará)');
    }

    // ------------------------------------------------------------ todo

    async run() {
        const chats = await this.listChats();
        this.log.info('%d chats encontrados (sin estados ni canales)', chats.length);

        for (const [index, chat] of chats.entries()) {
            this.check();
            const id = chat.id._serialized;
            const label = `Chat ${index + 1}/${chats.length}`;
            const entry = this.store.entry(id);
            if (entry.status === 'done') {
                this.stats.skipped++;
                continue;
            }
            try {
                if (entry.crashes >= 5) throw new Error('este chat cerró el navegador demasiadas veces; se omite en esta carpeta');
                await this.exportChat(chat, label);
            } catch (err) {
                this.rethrowIfInterrupted(err);
                this.recordError(entry, `${label} "${entry.name || chat.name || id}"`, err);
                entry.status = 'failed';
                entry.name ||= chat.name || id;
                this.stats.failed++;
                this.current = null;
            }
            try {
                this.store.save();
                this.store.writeIndex();
            } catch (err) {
                this.recordError(null, 'No se pudo guardar el progreso', err);
            }
            await sleep(this.options.pauseMin + Math.random() * (this.options.pauseMax - this.options.pauseMin), this.isAlive);
        }

        this.store.writeIndex();
        return this.stats;
    }
}

module.exports = { Exporter, Store, DEFAULTS };
