'use strict';

// Restore engine: resolves destinations, creates contacts and sends one
// TXT document per chat. Dry-run is the default; only an explicit
// apply+confirm pair mutates the account.

const path = require('path');
const { MessageMedia } = require('whatsapp-web.js');
const { AbortError, errorText, isSessionLost, sleep, withTimeout } = require('./runtime');
const { readJson, sanitizeName, writeFileAtomic } = require('./export-utils');

const GROUP_REASON = 'el ZIP no contiene participantes del grupo';
const UNREGISTERED_REASON = 'el número no está registrado en WhatsApp';
const LID_REASON = 'no se pudo resolver el @lid a un número de teléfono';
const EMPTY_REASON = 'chat vacío';
const DONE_REASON = 'ya enviado';
const DUPLICATE_REASON = 'destino duplicado';
const MESSAGE_LINE_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/m;

const REJECTED_NAMES = new Set(['yo', 'sin nombre', 'sin_nombre', 'sin-nombre', 'desconocido', 'unknown']);

/**
 * Phone digits when the whole chat title IS a phone number (e.g. "+57 301 6804329").
 * Strict on purpose: mixed names ("Ana 123...") return null — @lid only falls back
 * to the title when the title is exactly a number, never a substring guess.
 */
function extractPhoneFromName(name) {
    const text = String(name ?? '').trim();
    if (!text || !/^\+?[\d\s()\-–.]{7,}$/.test(text)) return null;
    const digits = text.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return null;
    return digits;
}

/** Phone digits from a chat id (user part before @ and before any device suffix). */
function digitsOf(id) {
    return String(id ?? '')
        .split('@')[0]
        .split(':')[0]
        .replace(/\D/g, '');
}

/** Serialized chat id from a getNumberId result, whatever shape it has. */
function serializedOf(wid) {
    if (!wid) return null;
    if (typeof wid === 'string') return wid;
    return wid._serialized || wid.$1 || null;
}

function validContactName(name, chat, phone) {
    const text = String(name ?? '').trim();
    if (!text) return false;
    if (REJECTED_NAMES.has(text.toLowerCase())) return false;
    const digits = text.replace(/\D/g, '');
    if (!/\p{L}/u.test(text) && digits.length > 0) return false;
    const id = chat && chat.id ? String(chat.id) : '';
    if (id && text === id) return false;
    const known = phone || (id ? digitsOf(id) : '');
    if (known && (text === known || text === `${known}@c.us`)) return false;
    return (text.match(/\p{L}/gu) || []).length >= 2;
}

async function resolveDestination(client, chat) {
    const id = String(chat && chat.id ? chat.id : '');
    if (id.endsWith('@g.us')) return { skipReason: GROUP_REASON };
    let digits;
    if (id.endsWith('@c.us')) {
        digits = digitsOf(id);
    } else if (id.endsWith('@lid')) {
        const rows = await client.getContactLidAndPhone([id]);
        const pn = Array.isArray(rows) && rows.length ? rows[0] && rows[0].pn : null;
        digits = pn ? String(pn).replace(/\D/g, '') : '';
        if (!digits || digits.length < 7) {
            // Many backups title @lid chats with the phone number itself.
            // Only the exact-number title is trusted (verified below with getNumberId).
            digits = extractPhoneFromName(chat && chat.name) || '';
            if (!digits) return { skipReason: LID_REASON };
        }
    } else {
        return { skipReason: 'destino inválido' };
    }
    if (!digits) return { skipReason: 'destino inválido' };
    const wid = await client.getNumberId(digits);
    if (wid == null) return { skipReason: UNREGISTERED_REASON };
    return { chatId: serializedOf(wid) || `${digits}@c.us`, phone: digits };
}

function safeFileName(chat, destination) {
    const digits = (destination && destination.phone) || digitsOf(chat.id) || 'sin_numero';
    return `${sanitizeName(chat.name)}_${digits}.txt`;
}

class Restorer {
    constructor({ client, backup, log, stateDir, accountId, isAlive = () => true, pauseMs = [5000, 12000] }) {
        this.client = client;
        this.backup = backup;
        this.log = log || { info() {}, warn() {}, error() {} };
        this.stateDir = stateDir;
        this.accountId = accountId;
        this.isAlive = isAlive;
        this.pauseMs = pauseMs;
    }

    checkpointPath() {
        if (this.accountId == null || this.accountId === '') {
            return path.join(this.stateDir, 'progress.json');
        }
        return path.join(this.stateDir, sanitizeName(String(this.accountId)), 'progress.json');
    }

    loadCheckpoint() {
        let corruptBackup = null;
        const state = readJson(this.checkpointPath(), { chats: {} }, (backup, err) => {
            corruptBackup = backup;
            this.log.error(`Checkpoint dañado (${backup}): ${errorText(err)}`);
        });
        if (corruptBackup) {
            throw new Error(`El checkpoint de progreso está dañado y fue apartado (${corruptBackup}); no se puede continuar sin el progreso previo. Revisa el respaldo y restaura el archivo si hace falta.`);
        }
        if (!state || typeof state !== 'object') return { chats: {} };
        if (!state.chats || typeof state.chats !== 'object') state.chats = {};
        return state;
    }

    saveCheckpoint(state) {
        const file = this.checkpointPath();
        const dir = path.dirname(file);
        try { require('fs').mkdirSync(dir, { recursive: true }); } catch {}
        writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\r\n`);
    }

    /** Read-only: resolves destinations and loads contacts without mutating anything. */
    async plan() {
        const chats = (this.backup && this.backup.chats) || [];
        const done = this.loadCheckpoint().chats;
        const doneDestinations = new Set(
            Object.values(done || {})
                .filter((entry) => entry && entry.status === 'done' && entry.destination)
                .map((entry) => entry.destination),
        );
        const items = [];
        const skipped = [];
        const seenDestinations = new Set();
        for (const chat of chats) {
            if (chat.isGroup || String(chat.id).endsWith('@g.us')) {
                skipped.push({ chat, reason: GROUP_REASON });
                continue;
            }
            if (!MESSAGE_LINE_RE.test(String(chat.content ?? ''))) {
                skipped.push({ chat, reason: EMPTY_REASON });
                continue;
            }
            let destination;
            try {
                destination = await resolveDestination(this.client, chat);
            } catch (err) {
                if (isSessionLost(err) || !this.isAlive()) {
                    throw new AbortError(errorText(err) || 'Restauración interrumpida');
                }
                this.log.warn(`No se pudo resolver el destino ${chat.id}: ${errorText(err)}`);
                skipped.push({ chat, reason: `no se pudo resolver el destino: ${errorText(err)}` });
                continue;
            }
            if (destination.skipReason) {
                skipped.push({ chat, reason: destination.skipReason });
                continue;
            }
            if (seenDestinations.has(destination.chatId)) {
                skipped.push({ chat, reason: DUPLICATE_REASON });
                continue;
            }
            seenDestinations.add(destination.chatId);
            if ((done[chat.id] && done[chat.id].status === 'done') || doneDestinations.has(destination.chatId)) {
                skipped.push({ chat, reason: DONE_REASON });
                continue;
            }
            let contact = null;
            let contactError = false;
            try {
                contact = await this.client.getContactById(destination.chatId);
            } catch (err) {
                contactError = true;
                this.log.warn(`No se pudo leer el contacto ${chat.id}: ${errorText(err)}`);
            }
            items.push({ chat, destination, contact, contactError });
            // Throttle resolution: hundreds of unpaused calls make WhatsApp Web
            // reload and drop the session (LOGOUT/UNPAIRED). Tests use pauseMs [0,0].
            if ((this.pauseMs && this.pauseMs[1]) > 0) await sleep(300 + Math.random() * 300, this.isAlive);
        }
        return { items, skipped };
    }

    async run({ apply = false, confirm = false } = {}) {
        if (apply && !confirm) {
            throw new Error('Para enviar necesitas ambos: --aplicar --confirmar-envios (sin ellos es solo análisis)');
        }
        const [minSettle, maxSettle] = Array.isArray(this.pauseMs) ? this.pauseMs : [5000, 12000];
        // Settle after linking: fresh sessions drop within ~2 min if hit with a
        // burst of calls. Analysis-only runs skip this (apply=false skips too).
        if (apply && maxSettle > 0) await sleep(15000, this.isAlive);
        const { items, skipped } = await this.plan();
        const stats = { planned: items.length, sent: 0, contactsCreated: 0, contactErrors: 0, failed: 0, skipped: skipped.length, skippedItems: skipped };
        if (!apply) return stats;

        const checkpoint = this.loadCheckpoint();
        const [min, max] = Array.isArray(this.pauseMs) ? this.pauseMs : [5000, 12000];
        for (let i = 0; i < items.length; i++) {
            if (!this.isAlive()) throw new AbortError('Restauración interrumpida');
            // Pause before every send (also the first: lets WhatsApp Web settle
            // after linking instead of blasting immediately).
            await sleep(min + Math.random() * (max - min), this.isAlive);
            const { chat, destination, contact, contactError } = items[i];
            const hasName = contact && String(contact.name ?? '').trim();
            if (!contactError && validContactName(chat.name, chat, destination.phone) && !hasName) {
                const words = String(chat.name).trim().split(/\s+/);
                const firstName = words[0] || '';
                const lastName = words.slice(1).join(' ');
                try {
                    await this.client.saveOrEditAddressbookContact(destination.phone, firstName, lastName, false);
                    stats.contactsCreated++;
                    this.log.info(`Contacto creado: ${firstName} (${destination.phone})`);
                } catch (err) {
                    stats.contactErrors++;
                    this.log.error(`No se pudo crear el contacto ${chat.name}: ${errorText(err)}`);
                }
            }
            const media = new MessageMedia(
                'text/plain',
                Buffer.from(String(chat.content ?? ''), 'utf8').toString('base64'),
                safeFileName(chat, destination),
            );
            let failed = false;
            for (let attempt = 1; attempt <= 2; attempt++) {
                if (attempt > 1) await sleep(max > 0 ? 8000 : 0, this.isAlive);
                try {
                    const sendPromise = this.client.sendMessage(destination.chatId, media, { sendSeen: false });
                    // A frozen page makes Puppeteer wait its full protocol timeout
                    // (15 min). A 90 s deadline fails fast; a timeout is ambiguous
                    // (maybe sent) so it is never retried in this run.
                    const result = max > 0 ? await withTimeout(sendPromise, 90000, 'enviar mensaje') : await sendPromise;
                    if (result === undefined) {
                        failed = true;
                        continue;
                    }
                    failed = false;
                    break;
                } catch (err) {
                    if (isSessionLost(err) || !this.isAlive()) {
                        throw new AbortError(errorText(err) || 'Restauración interrumpida');
                    }
                    failed = true;
                    const timedOut = /Tiempo de espera agotado/.test(errorText(err));
                    this.log.error(`No se pudo enviar ${chat.fileName || chat.id} (intento ${attempt}): ${errorText(err)}`);
                    if (timedOut) break;
                }
            }
            if (failed) {
                stats.failed++;
                checkpoint.chats[chat.id] = { status: 'failed', destination: destination.chatId };
            } else {
                stats.sent++;
                checkpoint.chats[chat.id] = { status: 'done', destination: destination.chatId, sentAt: new Date().toISOString() };
            }
            this.saveCheckpoint(checkpoint);
        }
        return stats;
    }
}

module.exports = { extractPhoneFromName, validContactName, resolveDestination, Restorer };
