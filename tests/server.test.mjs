import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installServerProtection } from '../server.mjs';

const work = path.resolve(process.env.ST_CHAT_GUARD_TEST_DIR || path.join(tmpdir(), 'st-chat-guard-tests'));
const fixtureRoot = path.join(work, 'server-fixtures');
const routes = ['/get', '/group/get', '/save', '/group/save', '/delete', '/group/delete'];
const header = { chat_metadata: { integrity: 'fixture' }, user_name: 'unused', character_name: 'unused' };
const message = { name: 'Fixture', mes: '消息 🐱' };
const original = Buffer.from(`\ufeff${JSON.stringify(header)}\r\n${JSON.stringify(message)}\r\n`, 'utf8');
const characterBody = { avatar_url: 'Fixture.png', file_name: 'Example', chatfile: 'Example', chat: [header, message] };
const groupBody = { id: 'Example', chat: [header, message] };

function sanitize(value) {
    return value.replace(/[\\/:*?"<>|]/g, '');
}

function makeRouter(handler) {
    function validateAvatarUrlMiddleware(_request, _response, next) { next(); }
    return { stack: routes.map(route => {
        const middleware = route.startsWith('/group/') ? [] : [{ method: 'post', handle: validateAvatarUrlMiddleware }];
        return { route: { path: route, methods: { post: true }, stack: [...middleware, { method: 'post',
            handle: function native(request, response) { return handler(route, request, response); } }] } };
    }) };
}

async function fixture({ beforeNative } = {}) {
    const base = path.join(fixtureRoot, randomUUID());
    const directories = {
        chats: path.join(base, 'chats'),
        groupChats: path.join(base, 'group chats'),
        backups: path.join(base, 'backups'),
    };
    const files = {
        character: path.join(directories.chats, 'Fixture', 'Example.jsonl'),
        group: path.join(directories.groupChats, 'Example.jsonl'),
    };
    await fs.mkdir(base, { recursive: true });
    await Promise.all([path.dirname(files.character), directories.groupChats, directories.backups]
        .map(directory => fs.mkdir(directory, { recursive: true })));
    await Promise.all(Object.values(files).map(file => fs.writeFile(file, original)));

    const calls = [];
    const chatsRouter = makeRouter(async (route, request, response) => {
        const body = structuredClone(request.body);
        calls.push({ route, body });
        await beforeNative?.(route, body);
        if (route.endsWith('/save')) {
            const file = files[route.startsWith('/group/') ? 'group' : 'character'];
            await fs.writeFile(file, body.chat.map(row => JSON.stringify(row)).join('\n'));
        }
        // The native delete is stubbed so no fixture is removed.
        return response.send({ native: true });
    });
    const protection = installServerProtection({ chatsRouter, sanitize });

    async function call(route, body, guarded = true) {
        const request = { user: { directories }, body: structuredClone(body), get: name => name === 'X-ST-Chat-Guard' && guarded ? '1' : undefined };
        const response = {
            code: 200,
            headers: new Map(),
            headersSent: false,
            set(name, value) { this.headers.set(name, value); return this; },
            status(code) { this.code = code; return this; },
            send(payload) { this.body = payload; this.headersSent = true; return this; },
        };
        const endpoint = chatsRouter.stack.find(layer => layer.route.path === route).route.stack.at(-1);
        await endpoint.handle(request, response, error => { throw error; });
        return response;
    }

    const snapshotDir = path.join(directories.backups, 'st-chat-guard');
    async function snapshots() {
        try { return await fs.readdir(snapshotDir); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    }
    return { call, calls, files, snapshotDir, snapshots, protection };
}

test('guarded reads distinguish loaded, absent and damaged archives; old clients retain native reads', async () => {
    const f = await fixture();
    const loaded = await f.call('/get', characterBody);
    assert.equal(loaded.code, 200);
    assert.equal(loaded.headers.get('X-ST-Chat-State'), 'loaded');
    assert.deepEqual(loaded.body, [header, message]);

    const missing = await f.call('/get', { ...characterBody, avatar_url: 'New.png' });
    assert.equal(missing.code, 200);
    assert.equal(missing.headers.get('X-ST-Chat-State'), 'missing');
    assert.deepEqual(missing.body, []);

    await fs.writeFile(f.files.character, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n{cut`);
    const damaged = await f.call('/get', characterBody);
    assert.equal(damaged.code, 422);
    assert.equal(damaged.headers.get('X-ST-Chat-State'), 'error');
    assert.deepEqual(damaged.body.error, 'st_chat_guard_read_failed');
    await fs.writeFile(f.files.character, '');
    assert.equal((await f.call('/get', characterBody)).code, 422);

    await fs.writeFile(f.files.group, JSON.stringify(message));
    const legacy = await f.call('/group/get', groupBody);
    assert.equal(legacy.headers.get('X-ST-Chat-State'), 'loaded');
    assert.deepEqual(legacy.body, [{ chat_metadata: {} }, message]);
    await fs.writeFile(f.files.group, JSON.stringify({ user_name: 'Old', character_name: 'Old' }));
    const headerOnly = await f.call('/group/get', groupBody);
    assert.equal(headerOnly.headers.get('X-ST-Chat-State'), 'loaded');
    assert.deepEqual(headerOnly.body, [{ user_name: 'Old', character_name: 'Old', chat_metadata: {} }]);
    assert.deepEqual((await f.call('/group/get', groupBody, false)).body, { native: true });
    assert.equal(f.calls.length, 1);
});

test('native normal saving stays direct; clear, force and deletion first preserve exact original bytes', async () => {
    const f = await fixture();
    const normal = await f.call('/save', characterBody);
    assert.deepEqual(normal.body, { native: true });
    assert.deepEqual(await f.snapshots(), []);

    await fs.writeFile(f.files.character, original);
    assert.equal((await f.call('/save', { ...characterBody, chat: [header] })).code, 200);
    assert.equal((await f.call('/group/save', { ...groupBody, force: true })).code, 200);
    await fs.writeFile(f.files.character, original);
    await fs.writeFile(f.files.group, original);
    assert.deepEqual((await f.call('/delete', characterBody)).body, { native: true });
    assert.deepEqual((await f.call('/group/delete', groupBody)).body, { native: true });

    const names = await f.snapshots();
    assert.equal(names.length, 4);
    assert.equal(new Set(names).size, names.length);
    assert.equal(names.filter(name => name.includes('-delete-')).length, 2);
    assert.ok(names.some(name => name.includes('-overwrite-')));
    assert.ok(names.some(name => name.includes('-clear-')));
    for (const name of names) assert.deepEqual(await fs.readFile(path.join(f.snapshotDir, name)), original);

    const priorCalls = f.calls.length;
    assert.equal((await f.call('/save', { ...characterBody, chat: [] })).code, 400);
    assert.equal(f.calls.length, priorCalls);
});

test('snapshot failures prevent destructive operations', async () => {
    const f = await fixture();
    await fs.writeFile(f.snapshotDir, 'obstructed');
    const result = await f.call('/group/delete', groupBody);
    assert.equal(result.code, 503);
    assert.equal(result.body.error, 'st_chat_guard_backup_failed');
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await fs.readFile(f.files.group), original);
});

test('a destructive save waits for an earlier native write to finish before taking its snapshot', async () => {
    let releaseSave;
    const delayedSave = new Promise(resolve => { releaseSave = resolve; });
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const edited = { ...message, mes: 'Earlier write' };
    const f = await fixture({ beforeNative: async (_route, body) => {
        if (body.chat.at(-1).mes === edited.mes) { entered(); await delayedSave; }
    } });
    const ordinary = f.call('/save', { ...characterBody, chat: [header, edited] });
    await started;
    const forced = f.call('/save', { ...characterBody, force: true });
    releaseSave();
    assert.equal((await ordinary).code, 200);
    assert.equal((await forced).code, 200);
    const names = await f.snapshots();
    assert.equal(names.length, 1);
    const previous = `${JSON.stringify(header)}\n${JSON.stringify(edited)}`;
    assert.equal(await fs.readFile(path.join(f.snapshotDir, names[0]), 'utf8'), previous);
});

test('route shape verification is all-or-nothing, and installed handlers can be restored', () => {
    const chatsRouter = makeRouter(() => {});
    const layers = chatsRouter.stack.map(layer => layer.route.stack.at(-1));
    const originals = layers.map(layer => layer.handle);
    layers.at(-1).method = 'get';
    assert.throws(() => installServerProtection({ chatsRouter, sanitize }), /route has changed/);
    assert.deepEqual(layers.map(layer => layer.handle), originals);
    layers.at(-1).method = 'post';
    const { restore, coverage } = installServerProtection({ chatsRouter, sanitize });
    assert.deepEqual(coverage, routes);
    assert.ok(layers.every((layer, index) => layer.handle !== originals[index]));
    restore();
    assert.deepEqual(layers.map(layer => layer.handle), originals);
});
