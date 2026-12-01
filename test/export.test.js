'use strict';

// Pruebas sin conexión: un cliente simulado recorre la exportación completa.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const u = require('../src/export-utils');
const { runFolder, zipRun } = require('../src/backup');
const { packageExisting } = require('../src/package-existing');
const { Exporter, Store } = require('../src/exporter');
const { waitForSync, looksEmpty } = require('../src/sync');

const silent = { info() {}, warn() {}, error() {} };
const fast = { pauseMin: 0, pauseMax: 1, retryBaseDelay: 1 };
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'));

function message(n, extra = {}) {
    return {
        id: { _serialized: `false_593999@c.us_ABC${n}`, id: `ABC${n}` },
        timestamp: 1795000000 + n,
        type: 'chat',
        body: `hola ${n}`,
        from: '593999@c.us',
        fromMe: false,
        hasMedia: false,
        rawData: { notifyName: 'Ana' },
        ...extra,
    };
}

function fakeClient(chats) {
    return {
        info: { wid: { _serialized: '593000@c.us' } },
        getChats: async () => chats,
        getContactById: async () => ({ pushname: 'Ana 🌸' }),
        pupPage: { evaluate: async () => ({ got: 0, total: 0 }) },
    };
}

const chat = (id, name, messages, extra = {}) => ({
    id: { _serialized: id },
    name,
    fetchMessages: async () => [...messages],
    ...extra,
});

const failing = (error) => async () => {
    throw new Error(error);
};

const run = async (dir, chats, more = {}) => {
    const store = new Store(dir, silent);
    const exporter = new Exporter({ client: fakeClient(chats), store, log: silent, isAlive: () => true, options: fast, ...more });
    return { stats: await exporter.run(), store };
};

const read = (dir, store, id) => fs.readFileSync(path.join(dir, store.data.chats[id].file), 'utf8');

test('nombres válidos en Windows', () => {
    assert.strictEqual(u.sanitizeName('a<b>:c"/\\|?*'), 'a_b__c______');
    assert.strictEqual(u.sanitizeName('CON'), '_CON');
    assert.strictEqual(u.sanitizeName('fin... '), 'fin');
    assert.strictEqual(u.sanitizeName(''), 'sin_nombre');
    assert.strictEqual(u.sanitizeName('😀'.repeat(50), 7), '😀😀😀'); // no parte pares sustitutos
});

test('los adjuntos se mencionan sin copiar datos binarios', () => {
    assert.strictEqual(u.contentText(message(1, { type: 'image', hasMedia: true, body: 'pie' })), '[imagen] pie');
    assert.strictEqual(u.contentText(message(1, { type: 'image', body: 'BASE64', rawData: {} })), '[imagen]');
    assert.strictEqual(u.contentText(message(1, { type: 'document', body: '', rawData: { filename: 'a.pdf' } })), '[documento: a.pdf]');
    const location = u.contentText(message(1, { type: 'location', body: 'BASE64', location: { latitude: 1, longitude: 2 } }));
    assert.strictEqual(location, '[ubicación] https://maps.google.com/?q=1,2');
});

test('exporta a texto, aísla errores y omite lo ya completo', async () => {
    const dir = tempDir();
    const mustNotDownload = () => assert.fail('no debe descargar multimedia');
    const chats = [
        chat('593999@c.us', 'Ana: 🌸 / <test>', [
            message(2, { type: 'ptt', hasMedia: true, body: '', downloadMedia: mustNotDownload }),
            message(1),
            message(3, { hasQuotedMsg: true, rawData: { quotedMsg: { type: 'chat', body: 'antes' }, quotedParticipant: '593000@c.us' } }),
        ]),
        chat('roto@c.us', 'Roto', [], { fetchMessages: failing('fallo simulado') }),
        chat('status@broadcast', 'Estado', [message(9)]),
        chat('123@newsletter', 'Canal', [message(10)]),
    ];

    const first = await run(dir, chats);
    assert.strictEqual(first.stats.chats, 1);
    assert.strictEqual(first.stats.failed, 1);
    assert.strictEqual(first.store.data.chats['593999@c.us'].status, 'done');
    assert.strictEqual(first.store.data.chats['roto@c.us'].status, 'failed');
    assert.ok(!first.store.data.chats['status@broadcast']);
    assert.ok(!first.store.data.chats['123@newsletter']);

    const text = read(dir, first.store, '593999@c.us');
    assert.match(text, /\[\d{4}-\d\d-\d\d \d\d:\d\d\] Ana 🌸: hola 1\r\n.*\[nota de voz\]\r\n/);
    assert.match(text, /\(respondiendo a Yo: "antes"\) hola 3/);
    assert.match(fs.readFileSync(path.join(dir, 'index.txt'), 'utf8'), /3 mensajes \| done/);

    const second = await run(dir, chats);
    assert.strictEqual(second.stats.skipped, 1);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('una desconexión deja el chat pendiente y luego se reanuda', async () => {
    const dir = tempDir();
    let lost = null;
    const broken = [chat('1@c.us', 'Uno', [], { fetchMessages: failing('Protocol error: Target closed') })];

    await assert.rejects(run(dir, broken, { onSessionLost: (reason) => (lost = reason) }), { name: 'AbortError' });
    assert.match(lost, /Target closed/);
    const saved = new Store(dir, silent).data.chats['1@c.us'];
    assert.strictEqual(saved.status, 'in_progress');
    assert.strictEqual(saved.crashes, 1);

    const resumed = await run(dir, [chat('1@c.us', 'Uno', [message(1)])]);
    assert.strictEqual(resumed.store.data.chats['1@c.us'].status, 'done');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('una carpeta por número: se retoma si no terminó y se crea otra si terminó', () => {
    const dir = tempDir();
    const first = runFolder(dir, '593111');
    fs.mkdirSync(first.dir);
    const again = runFolder(dir, '593111');
    assert.deepStrictEqual([again.dir, again.resumed], [first.dir, true]);
    assert.match(path.basename(runFolder(dir, '593222', 'Ana / Pérez').dir), /^593222_Ana _ Pérez_\d{4}-/);
    assert.strictEqual(runFolder(dir, '593111', 'Otro nombre').dir, first.dir);

    const store = new Store(first.dir, silent);
    store.data.owner = { number: '593111', name: 'Ana' };
    store.writeIndex();
    assert.match(fs.readFileSync(path.join(first.dir, 'index.txt'), 'utf8'), /^Titular: Ana\r\nNúmero: \+593111\r\nChats: 0/);

    const old = path.join(dir, '593111_2020-01-01_00-00-00');
    fs.renameSync(first.dir, old);
    fs.writeFileSync(path.join(old, 'progress.json'), '{"finishedAt":"2020-01-01"}');
    const next = runFolder(dir, '593111');
    assert.strictEqual(next.resumed, false);
    assert.notStrictEqual(next.dir, old);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('el ZIP se abre con Windows y conserva nombres con emojis', () => {
    const dir = tempDir();
    const folder = path.join(dir, '593111_x');
    fs.mkdirSync(folder);
    const content = 'hola ñandú 🌸\r\n'.repeat(500);
    fs.writeFileSync(path.join(folder, 'Ana 🌸_1.txt'), content);
    fs.writeFileSync(path.join(folder, 'progress.json'), '{}');
    const zipFile = zipRun(folder);
    assert.ok(fs.statSync(zipFile).size < Buffer.byteLength(content) / 5);

    const out = path.join(dir, 'out');
    execFileSync('powershell', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:ZIP -DestinationPath $env:OUT'], {
        env: { ...process.env, ZIP: zipFile, OUT: out },
    });
    assert.strictEqual(fs.readFileSync(path.join(out, '593111_x', 'Ana 🌸_1.txt'), 'utf8'), content);
    assert.ok(!fs.existsSync(path.join(out, '593111_x', 'progress.json')));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('empaquetar espera al resumen y luego ordena los archivos sueltos', async () => {
    const dir = tempDir();
    await run(dir, [chat('2@c.us', 'Dos', [message(1)])]);
    const log = path.join(dir, 'log.txt');
    fs.writeFileSync(log, 'x INFO  Navegador: chrome\n');
    assert.throws(() => packageExisting(dir, '593111'), /no ha terminado/);
    fs.appendFileSync(log, 'x INFO  ===== RESUMEN =====\n');
    const zipFile = packageExisting(dir, '593111');
    assert.ok(fs.existsSync(zipFile));
    assert.deepStrictEqual(fs.readdirSync(zipFile.replace(/\.zip$/, '')).sort(), ['Dos_2@c.us.txt', 'index.txt', 'progress.json']);
    assert.ok(!fs.existsSync(path.join(dir, 'index.txt')));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('fetchMessages se reintenta y, si hace falta, baja el límite', async () => {
    const dir = tempDir();
    const limits = [];
    const { store } = await run(dir, [
        chat('3@c.us', 'Tres', [], {
            fetchMessages: async ({ limit }) => {
                limits.push(limit);
                if (limit === Infinity) throw new Error('demasiado grande');
                return [message(1)];
            },
        }),
    ]);
    assert.deepStrictEqual(limits, [Infinity, Infinity, Infinity, Infinity, 5000]);
    assert.strictEqual(store.data.chats['3@c.us'].status, 'incomplete');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('progress.json dañado no impide arrancar', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'progress.json'), '{roto');
    assert.deepStrictEqual(new Store(dir, silent).data.chats, {});
    fs.rmSync(dir, { recursive: true, force: true });
});

test('el código no usa operaciones de escritura sobre la cuenta ni descarga multimedia', () => {
    const source = ['index.js', 'exporter.js', 'runtime.js', 'export-utils.js', 'backup.js', 'zip.js', 'package-existing.js', 'sync.js']
        .map((file) => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8'))
        .join('\n');
    const forbidden =
        /\.(sendMessage|reply|react|forward|sendSeen|markUnread|markChatUnread|clearMessages|archive|unarchive|pin|mute|logout|leave|setStatus|sendPresence\w*|sendStateTyping|syncHistory|block|unblock|acceptInvite|createGroup|edit|star|downloadMedia\w*)\s*\(/;
    assert.doesNotMatch(source, forbidden);
});

test('espera a que el historial deje de crecer, con tope', async () => {
    const options = { minMs: 0, maxMs: 2000, pollMs: 1, stablePolls: 3 };
    const wait = (next, more = {}) =>
        waitForSync({ page: { evaluate: async () => next() }, log: silent, isAlive: () => true, options: { ...options, ...more } });
    let n = 0;
    const settled = await wait(() => ({ chats: 5, messages: Math.min(++n * 10, 50) }));
    assert.deepStrictEqual([settled.messages, settled.settled], [50, true]);
    const capped = await wait(() => ({ chats: 5, messages: ++n }), { maxMs: 40 });
    assert.strictEqual(capped.settled, false);
    assert.strictEqual(looksEmpty(Array(30).fill({ messages: 1 })), true);
    assert.strictEqual(looksEmpty(Array(30).fill({ messages: 9 })), false);
});