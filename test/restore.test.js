'use strict';

// Offline tests for the safe ZIP reader and the WhatsApp text backup parser.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeZip, crc32 } = require('../src/zip');
const { readZip, readZipFile, MAX_ZIP_BYTES, parseBackup, parseRestoreArgs } = require('../src/zip-reader');

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-restore-test-'));

function makeZip(dir, files) {
    const zipFile = path.join(dir, 'backup.zip');
    writeZip(
        zipFile,
        files.map(({ name, content }, i) => {
            const file = path.join(dir, `src-${i}.txt`);
            fs.writeFileSync(file, content);
            return { name, file };
        }),
    );
    return fs.readFileSync(zipFile);
}

// Builds a minimal ZIP with stored (method 0) entries, which writeZip never emits.
function storedZip(entries) {
    const local = [];
    const central = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name, 'utf8');
        const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50, 0);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(0x0800, 6);
        header.writeUInt16LE(0, 8);
        header.writeUInt32LE(crc32(body), 14);
        header.writeUInt32LE(body.length, 18);
        header.writeUInt32LE(body.length, 22);
        header.writeUInt16LE(nameBuf.length, 26);
        local.push(Buffer.concat([header, nameBuf, body]));
        const dir = Buffer.alloc(46);
        dir.writeUInt32LE(0x02014b50, 0);
        dir.writeUInt16LE(20, 4);
        dir.writeUInt16LE(20, 6);
        dir.writeUInt16LE(0x0800, 8);
        dir.writeUInt16LE(0, 10);
        dir.writeUInt32LE(crc32(body), 16);
        dir.writeUInt32LE(body.length, 20);
        dir.writeUInt32LE(body.length, 24);
        dir.writeUInt16LE(nameBuf.length, 28);
        dir.writeUInt32LE(offset, 42);
        central.push(Buffer.concat([dir, nameBuf]));
        offset += 30 + nameBuf.length + body.length;
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, directory, end]);
}

const entry = (name, content) => ({ name, data: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8') });
const chatFile = (name) => `${name}\r\n\r\n[2026-11-28 10:15] A: hola\r\n`;

test('round-trip with the existing writeZip writer', () => {
    const dir = tempDir();
    const files = [
        { name: '593111_x/Ana 🌸_593999@c.us.txt', content: chatFile('Ana 🌸') },
        { name: '593111_x/Grupo_12036@g.us.txt', content: chatFile('Grupo') },
    ];
    const buffer = makeZip(dir, files);
    const entries = readZip(buffer);
    assert.deepStrictEqual(
        entries.map((e) => e.name),
        files.map((f) => f.name),
    );
    for (const e of entries) assert.strictEqual(e.data.toString('utf8'), files.find((f) => f.name === e.name).content);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('reads stored (method 0) entries', () => {
    const entries = readZip(storedZip([{ name: 'a.txt', data: 'hola' }]));
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, 'a.txt');
    assert.strictEqual(entries[0].data.toString('utf8'), 'hola');
});

test('rejects a corrupted CRC', () => {
    const dir = tempDir();
    const buffer = Buffer.from(makeZip(dir, [{ name: 'a_1@c.us.txt', content: 'hola' }]));
    const idx = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(idx >= 0);
    buffer[idx + 16] ^= 0xff; // CRC field of the central directory entry
    assert.throws(() => readZip(buffer), /CRC/i);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('rejects corrupted compressed data', () => {
    const dir = tempDir();
    const buffer = Buffer.from(makeZip(dir, [{ name: 'a_1@c.us.txt', content: 'hola mundo '.repeat(100) }]));
    const nameLen = Buffer.from('a_1@c.us.txt', 'utf8').length;
    const dataStart = 30 + nameLen;
    buffer[dataStart + 4] ^= 0xff;
    assert.throws(() => readZip(buffer));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('rejects non-ZIP input', () => {
    assert.throws(() => readZip(Buffer.from('no es un zip')), /ZIP/i);
});

test('parses chats and keeps groups flagged', () => {
    const { chats, skipped } = parseBackup([
        entry('folder/Ana_593999@c.us.txt', chatFile('Ana 🌸')),
        entry('folder/Grupo_120363@g.us.txt', chatFile('Grupo')),
    ]);
    assert.strictEqual(skipped.length, 0);
    assert.strictEqual(chats.length, 2);
    const ana = chats.find((c) => c.id === '593999@c.us');
    assert.strictEqual(ana.name, 'Ana 🌸');
    assert.strictEqual(ana.isGroup, false);
    assert.strictEqual(ana.fileName, 'Ana_593999@c.us.txt');
    assert.strictEqual(ana.content, chatFile('Ana 🌸'));
    assert.strictEqual(chats.find((c) => c.id === '120363@g.us').isGroup, true);
});

test('uses progress.json when present and valid', () => {
    const progress = {
        chats: {
            '593999@c.us': { file: 'Cosa_111@c.us.txt', name: 'Cosa', isGroup: false },
            '12036@g.us': { file: 'Otro_222@c.us.txt', name: 'Otro', isGroup: true },
        },
    };
    const { chats, skipped } = parseBackup([
        entry('folder/progress.json', JSON.stringify(progress)),
        entry('folder/Cosa_111@c.us.txt', chatFile('Cosa')),
        entry('folder/Otro_222@c.us.txt', chatFile('Otro')),
    ]);
    assert.strictEqual(skipped.length, 0);
    assert.strictEqual(chats.find((c) => c.id === '12036@g.us').isGroup, true);
});

test('falls back to the filename when progress.json is malformed', () => {
    const { chats } = parseBackup([
        entry('folder/progress.json', '{roto'),
        entry('folder/Ana_593999@c.us.txt', chatFile('Ana')),
    ]);
    assert.strictEqual(chats.length, 1);
    assert.strictEqual(chats[0].id, '593999@c.us');
});

test('deduplicates by chat id', () => {
    const { chats, skipped } = parseBackup([
        entry('folder/Ana_593999@c.us.txt', chatFile('Ana')),
        entry('folder/otra_593999@c.us.txt', chatFile('Ana')),
    ]);
    assert.strictEqual(chats.length, 1);
    assert.strictEqual(skipped.length, 1);
});

test('skips invalid ids and malformed files', () => {
    const { chats, skipped } = parseBackup([
        entry('folder/index.txt', 'Chats: 1\r\n'),
        entry('folder/x_123@newsletter.txt', chatFile('Canal')),
        entry('folder/vacio_593999@c.us.txt', '   \r\n\r\n'),
    ]);
    assert.strictEqual(chats.length, 0);
    assert.strictEqual(skipped.length, 2);
    assert.ok(skipped.every((item) => item.fileName !== 'index.txt'));
});

test('CLI validation and dry-run defaults', () => {
    assert.throws(() => parseRestoreArgs([]), /ZIP/i);
    assert.throws(() => parseRestoreArgs(['a.zip', '--aplicar']), /--confirmar-envios/);
    assert.throws(() => parseRestoreArgs(['a.zip', '--confirmar-envios']), /--aplicar/);
    assert.throws(() => parseRestoreArgs(['a.zip', '--desconocido']), /no reconocido/i);

    assert.strictEqual(parseRestoreArgs(['a.zip', '--otro-numero']).otherNumber, true);
    assert.strictEqual(parseRestoreArgs(['a.zip']).perfil, null);
    assert.strictEqual(parseRestoreArgs(['a.zip', '--perfil', '2']).perfil, '2');
    assert.strictEqual(parseRestoreArgs(['a.zip', '--perfil', 'cuenta-b']).perfil, 'cuenta-b');
    assert.throws(() => parseRestoreArgs(['a.zip', '--perfil']), /--perfil/);
    assert.throws(() => parseRestoreArgs(['a.zip', '--perfil', '../mala']), /--perfil/);

    const dry = parseRestoreArgs(['backup.zip']);
    assert.strictEqual(dry.zipPath, 'backup.zip');
    assert.strictEqual(dry.apply, false);
    assert.strictEqual(dry.confirm, false);
    assert.strictEqual(dry.otherNumber, false);
    assert.strictEqual(dry.help, false);

    const full = parseRestoreArgs(['backup.zip', '--aplicar', '--confirmar-envios', '--otro-numero']);
    assert.deepStrictEqual([full.apply, full.confirm, full.otherNumber], [true, true, true]);

    const help = parseRestoreArgs(['--ayuda']);
    assert.strictEqual(help.help, true);
});

// ---------------------------------------------------------------- restore engine

const { extractPhoneFromName, validContactName, resolveDestination, Restorer } = require('../src/restore');

const PHONE = '593999999999';
const CUS = `${PHONE}@c.us`;
const noopLog = () => ({ info() {}, warn() {}, error() {} });
const mkChat = (id, name = 'Ana María', content = null) => ({
    id,
    name,
    isGroup: id.endsWith('@g.us'),
    fileName: 'x.txt',
    content: content ?? `Title ${name}\r\n\r\n[2026-11-28 10:15] A: hola\r\n`,
});
const stateDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-restore-state-'));

function fakeClient({ contacts = {}, unregistered = new Set(), lidPhone = {}, sendBehavior = null } = {}) {
    const calls = { save: [], send: [] };
    return {
        calls,
        async getNumberId(phone) {
            const digits = String(phone).replace(/\D/g, '');
            if (unregistered.has(digits)) return null;
            return { _serialized: `${digits}@c.us` };
        },
        async getContactLidAndPhone(ids) {
            return ids.map((id) => lidPhone[id] ?? { lid: id, pn: '' });
        },
        async getContactById(id) {
            return contacts[id] ?? { name: '' };
        },
        async saveOrEditAddressbookContact(phone, firstName, lastName, syncToAddressbook) {
            calls.save.push([phone, firstName, lastName, syncToAddressbook]);
            return {};
        },
        async sendMessage(chatId, media, options) {
            calls.send.push({ chatId, media, options });
            if (sendBehavior) return sendBehavior(chatId);
            return { id: 'sent' };
        },
    };
}

function makeRestorer(client, chats, dir = stateDir()) {
    return new Restorer({ client, backup: { chats, skipped: [] }, log: noopLog(), stateDir: dir, pauseMs: [0, 0] });
}

test('validContactName rejects placeholders, phones and ids, requires two letters', () => {
    assert.strictEqual(validContactName(''), false);
    assert.strictEqual(validContactName('12345678901'), false);
    assert.strictEqual(validContactName('yo'), false);
    assert.strictEqual(validContactName('sin nombre'), false);
    assert.strictEqual(validContactName('desconocido'), false);
    assert.strictEqual(validContactName('unknown'), false);
    assert.strictEqual(validContactName('A'), false);
    assert.strictEqual(validContactName(CUS, { id: CUS }), false);
    assert.strictEqual(validContactName(PHONE, { id: CUS }), false);
    assert.strictEqual(validContactName('Ana'), true);
    assert.strictEqual(validContactName('Ana María'), true);
});

test('resolveDestination resolves a direct @c.us chat', async () => {
    const dest = await resolveDestination(fakeClient(), mkChat(CUS));
    assert.strictEqual(dest.chatId, CUS);
    assert.strictEqual(dest.phone, PHONE);
});

test('resolveDestination resolves @lid through the account phone', async () => {
    const lid = '123456@lid';
    const client = fakeClient({ lidPhone: { [lid]: { lid, pn: CUS } } });
    const dest = await resolveDestination(client, mkChat(lid));
    assert.strictEqual(dest.chatId, CUS);
    assert.strictEqual(dest.phone, PHONE);
});

test('resolveDestination skips an unresolved @lid and never guesses', async () => {
    const lid = '123456@lid';
    const dest = await resolveDestination(fakeClient(), mkChat(lid));
    assert.ok(dest.skipReason);
    assert.ok(!dest.chatId);
});

test('resolveDestination skips @g.us with an explicit reason', async () => {
    const dest = await resolveDestination(fakeClient(), mkChat('120363@g.us', 'Grupo'));
    assert.strictEqual(dest.skipReason, 'el ZIP no contiene participantes del grupo');
});

test('plan skips groups, empty chats and unregistered numbers', async () => {
    const client = fakeClient({ unregistered: new Set(['593111111111']) });
    const restorer = makeRestorer(client, [
        mkChat('120363@g.us', 'Grupo'),
        mkChat('593222222222@c.us', 'Vacío', '   \r\n'),
        mkChat('593111111111@c.us', 'Luis'),
        mkChat(CUS),
    ]);
    const { items, skipped } = await restorer.plan();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(skipped.length, 3);
    assert.ok(skipped.some((s) => s.reason === 'el ZIP no contiene participantes del grupo'));
    assert.ok(skipped.some((s) => s.reason === 'el número no está registrado en WhatsApp'));
});

test('dry-run performs zero mutations', async () => {
    const client = fakeClient();
    const restorer = makeRestorer(client, [mkChat(CUS)]);
    const stats = await restorer.run({ apply: false, confirm: false });
    assert.strictEqual(client.calls.save.length, 0);
    assert.strictEqual(client.calls.send.length, 0);
    assert.strictEqual(stats.planned, 1);
    assert.strictEqual(stats.sent, 0);
});

test('apply without confirmation throws', async () => {
    const restorer = makeRestorer(fakeClient(), [mkChat(CUS)]);
    await assert.rejects(() => restorer.run({ apply: true, confirm: false }), /--confirmar-envios/);
});

test('confirmed send uses text/plain and sendSeen:false', async () => {
    const client = fakeClient();
    const chat = mkChat(CUS);
    const stats = await makeRestorer(client, [chat]).run({ apply: true, confirm: true });
    assert.strictEqual(stats.sent, 1);
    assert.strictEqual(client.calls.send.length, 1);
    const sent = client.calls.send[0];
    assert.strictEqual(sent.chatId, CUS);
    assert.strictEqual(sent.media.mimetype, 'text/plain');
    assert.strictEqual(sent.options.sendSeen, false);
    assert.strictEqual(Buffer.from(sent.media.data, 'base64').toString('utf8'), chat.content);
    assert.ok(sent.media.filename.endsWith('.txt'));
});

test('creates a valid contact and never overwrites an existing name', async () => {
    const client = fakeClient({ contacts: { [CUS]: { name: 'Existing' } } });
    await makeRestorer(client, [mkChat(CUS, 'Ana María')]).run({ apply: true, confirm: true });
    assert.strictEqual(client.calls.save.length, 0);
    assert.strictEqual(client.calls.send.length, 1);

    const fresh = fakeClient();
    const stats = await makeRestorer(fresh, [mkChat(CUS, 'Ana María')]).run({ apply: true, confirm: true });
    assert.strictEqual(stats.contactsCreated, 1);
    assert.deepStrictEqual(fresh.calls.save, [[PHONE, 'Ana', 'María', false]]);
});

test('checkpoint resume skips chats already done', async () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ chats: { [CUS]: { status: 'done' } } }));
    const client = fakeClient();
    const stats = await makeRestorer(client, [mkChat(CUS), mkChat('593222222222@c.us', 'Luis')], dir)
        .run({ apply: true, confirm: true });
    assert.strictEqual(client.calls.send.length, 1);
    assert.strictEqual(stats.sent, 1);
    assert.strictEqual(stats.skipped, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'progress.json'), 'utf8'));
    assert.strictEqual(saved.chats[CUS].status, 'done');
});

test('duplicate destination ids send only once', async () => {
    const lid = '123456@lid';
    const client = fakeClient({ lidPhone: { [lid]: { lid, pn: CUS } } });
    const stats = await makeRestorer(client, [mkChat(CUS), mkChat(lid, 'Luis')])
        .run({ apply: true, confirm: true });
    assert.strictEqual(client.calls.send.length, 1);
    assert.strictEqual(stats.sent, 1);
    assert.strictEqual(stats.skipped, 1);
});

test('title-only file is skipped as chat vacío', async () => {
    const client = fakeClient();
    const restorer = makeRestorer(client, [mkChat(CUS, 'Solo Título', 'Solo Título\r\n')]);
    const { items, skipped } = await restorer.plan();
    assert.strictEqual(items.length, 0);
    assert.strictEqual(skipped.length, 1);
    assert.strictEqual(skipped[0].reason, 'chat vacío');
});

test('plan tolerates a getContactById failure and continues', async () => {
    const client = fakeClient();
    const baseGetContact = client.getContactById.bind(client);
    client.getContactById = async (id) => {
        if (id === CUS) throw new Error('contact boom');
        return baseGetContact(id);
    };
    const warnings = [];
    const log = { info() {}, warn(msg) { warnings.push(msg); }, error() {} };
    const restorer = new Restorer({
        client,
        backup: { chats: [mkChat(CUS), mkChat('593222222222@c.us', 'Luis')], skipped: [] },
        log,
        stateDir: stateDir(),
        pauseMs: [0, 0],
    });
    const { items, skipped } = await restorer.plan();
    assert.strictEqual(skipped.length, 0);
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].contact, null);
    assert.ok(items[1].contact);
    assert.strictEqual(warnings.length, 1);
});

test('run returns skippedItems from plan', async () => {
    const client = fakeClient();
    const restorer = makeRestorer(client, [mkChat('120363@g.us', 'Grupo'), mkChat(CUS)]);
    const stats = await restorer.run({ apply: false, confirm: false });
    assert.strictEqual(stats.planned, 1);
    assert.strictEqual(stats.skipped, 1);
    assert.ok(Array.isArray(stats.skippedItems));
    assert.strictEqual(stats.skippedItems.length, 1);
    assert.strictEqual(stats.skippedItems[0].chat.id, '120363@g.us');
    assert.strictEqual(stats.skippedItems[0].reason, 'el ZIP no contiene participantes del grupo');
});

test('done chat blocks second id resolving to same destination', async () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ chats: { [CUS]: { status: 'done' } } }));
    const lid = '123456@lid';
    const client = fakeClient({ lidPhone: { [lid]: { lid, pn: CUS } } });
    const stats = await makeRestorer(client, [mkChat(CUS), mkChat(lid, 'Luis')], dir)
        .run({ apply: true, confirm: true });
    assert.strictEqual(client.calls.send.length, 0);
    assert.strictEqual(stats.sent, 0);
    assert.ok(stats.skippedItems.some((s) => s.chat.id === lid && s.reason === 'destino duplicado'));
});

test('resolveDestination error skips one chat and plans the next', async () => {
    const client = fakeClient();
    const base = client.getNumberId.bind(client);
    client.getNumberId = async (phone) => {
        if (String(phone).replace(/\D/g, '') === '593111111111') throw new Error('boom destino');
        return base(phone);
    };
    const warnings = [];
    const log = { info() {}, warn(msg) { warnings.push(msg); }, error() {} };
    const restorer = new Restorer({
        client,
        backup: { chats: [mkChat('593111111111@c.us', 'Malo'), mkChat(CUS)], skipped: [] },
        log,
        stateDir: stateDir(),
        pauseMs: [0, 0],
    });
    const { items, skipped } = await restorer.plan();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].chat.id, CUS);
    assert.strictEqual(skipped.length, 1);
    assert.strictEqual(skipped[0].chat.id, '593111111111@c.us');
    assert.strictEqual(skipped[0].reason, 'no se pudo resolver el destino: boom destino');
    assert.strictEqual(warnings.length, 1);
});

test('transient send failure retries once and succeeds', async () => {
    let n = 0;
    const client = fakeClient({ sendBehavior: () => { n++; if (n === 1) throw new Error('media entry was not created'); return { id: 'sent' }; } });
    const stats = await makeRestorer(client, [mkChat(CUS)]).run({ apply: true, confirm: true });
    assert.strictEqual(stats.sent, 1);
    assert.strictEqual(stats.failed, 0);
    assert.strictEqual(client.calls.send.length, 2);
});

test('failed send is kept for retry and undefined result counts as failure', async () => {
    const dir = stateDir();
    const client = fakeClient({ sendBehavior: () => undefined });
    const stats = await makeRestorer(client, [mkChat(CUS)], dir).run({ apply: true, confirm: true });
    assert.strictEqual(stats.failed, 1);
    assert.strictEqual(stats.sent, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'progress.json'), 'utf8'));
    assert.strictEqual(saved.chats[CUS].status, 'failed');
});

test('reversed order: done checkpoint via direct id blocks @lid resolving to same destination', async () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ chats: { [CUS]: { status: 'done', destination: CUS } } }));
    const lid = '123456@lid';
    const client = fakeClient({ lidPhone: { [lid]: { lid, pn: CUS } } });
    // backup order is @lid first, direct second (reversed vs direct-first case)
    const stats = await makeRestorer(client, [mkChat(lid, 'Luis'), mkChat(CUS)], dir)
        .run({ apply: true, confirm: true });
    assert.strictEqual(client.calls.send.length, 0);
    assert.strictEqual(stats.sent, 0);
});

test('contact lookup error skips contact creation but still sends the TXT', async () => {
    const client = fakeClient();
    client.getContactById = async () => { throw new Error('contact boom'); };
    const stats = await makeRestorer(client, [mkChat(CUS, 'Ana María')]).run({ apply: true, confirm: true });
    assert.strictEqual(client.calls.save.length, 0);
    assert.strictEqual(client.calls.send.length, 1);
    assert.strictEqual(stats.sent, 1);
});

test('readZipFile rejects oversized ZIP before reading', () => {
    const dir = tempDir();
    const fp = path.join(dir, 'tiny.zip');
    fs.writeFileSync(fp, Buffer.from('hola'));
    assert.strictEqual(MAX_ZIP_BYTES, 512 * 1024 * 1024);
    assert.throws(() => readZipFile(fp, 1), /demasiado grande/i);
    // also rejects when file exceeds default cap via maxBytes param
    assert.throws(() => readZipFile(fp, 3), /demasiado grande/i);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('account-scoped checkpoint: done for A does not skip B', async () => {
    const base = stateDir();
    const clientA = fakeClient();
    const clientB = fakeClient();
    const chat = mkChat(CUS);
    const restorerA = new Restorer({ client: clientA, backup: { chats: [chat], skipped: [] }, log: noopLog(), stateDir: base, accountId: '593111111111', pauseMs: [0, 0] });
    const restorerB = new Restorer({ client: clientB, backup: { chats: [chat], skipped: [] }, log: noopLog(), stateDir: base, accountId: '593222222222', pauseMs: [0, 0] });
    // A plans and sends
    const planA = await restorerA.plan();
    assert.strictEqual(planA.items.length, 1);
    const statsA = await restorerA.run({ apply: true, confirm: true });
    assert.strictEqual(statsA.sent, 1);
    assert.strictEqual(clientA.calls.send.length, 1);
    // B must still plan and send the same chat
    const planB = await restorerB.plan();
    assert.strictEqual(planB.items.length, 1);
    assert.strictEqual(planB.skipped.length, 0);
    const statsB = await restorerB.run({ apply: true, confirm: true });
    assert.strictEqual(statsB.sent, 1);
    assert.strictEqual(clientB.calls.send.length, 1);
    // checkpoint paths are distinct
    const pathA = restorerA.checkpointPath();
    const pathB = restorerB.checkpointPath();
    assert.notStrictEqual(pathA, pathB);
    assert.ok(pathA.endsWith(path.join('593111111111', 'progress.json')));
    assert.ok(pathB.endsWith(path.join('593222222222', 'progress.json')));
    // backward compatibility: no accountId still uses base/progress.json
    const legacy = new Restorer({ client: fakeClient(), backup: { chats: [], skipped: [] }, log: noopLog(), stateDir: base, pauseMs: [0, 0] });
    assert.strictEqual(legacy.checkpointPath(), path.join(base, 'progress.json'));
});

test('corrupt checkpoint aborts run and never sends', async () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, 'progress.json'), '{roto');
    const client = fakeClient();
    const restorer = makeRestorer(client, [mkChat(CUS)], dir);
    await assert.rejects(() => restorer.run({ apply: true, confirm: true }), /dañad|corrupt/i);
    assert.strictEqual(client.calls.send.length, 0);
    assert.strictEqual(client.calls.save.length, 0);
});

test('extractPhoneFromName accepts only whole-number titles', () => {
    assert.strictEqual(extractPhoneFromName('+57 301 6804329'), '573016804329');
    assert.strictEqual(extractPhoneFromName('573016804329'), '573016804329');
    assert.strictEqual(extractPhoneFromName('Ana María'), null);
    assert.strictEqual(extractPhoneFromName('Ana 573016804329'), null);
    assert.strictEqual(extractPhoneFromName('123'), null);
    assert.strictEqual(extractPhoneFromName(''), null);
});

test('resolveDestination falls back to phone-number title for unresolved @lid', async () => {
    const lid = '198007270183068@lid';
    const dest = await resolveDestination(fakeClient(), mkChat(lid, '+57 301 6804329'));
    assert.strictEqual(dest.chatId, '573016804329@c.us');
    assert.strictEqual(dest.phone, '573016804329');
});

test('resolveDestination still skips unresolved @lid with human name', async () => {
    const lid = '999000@lid';
    const dest = await resolveDestination(fakeClient(), mkChat(lid, 'Ana María'));
    assert.strictEqual(dest.skipReason, 'no se pudo resolver el @lid a un número de teléfono');
});

test('unresolved @lid with phone title that is unregistered is skipped as unregistered', async () => {
    const lid = '999001@lid';
    const client = fakeClient({ unregistered: new Set(['573016804329']) });
    const dest = await resolveDestination(client, mkChat(lid, '+57 301 6804329'));
    assert.strictEqual(dest.skipReason, 'el número no está registrado en WhatsApp');
});
