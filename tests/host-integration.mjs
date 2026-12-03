import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// A fresh stock SillyTavern copy with temporary files owned by this test. Its
// only access to the existing installation is reading source and dependencies.
const args = process.argv.slice(2);
const stock = args.includes('--stock');
const browser = args.includes('--browser');
const source = args.find(argument => !argument.startsWith('--'));
const plugin = fileURLToPath(new URL('..', import.meta.url));
const work = path.resolve(process.env.ST_CHAT_GUARD_TEST_DIR || path.join(tmpdir(), 'st-chat-guard-tests'));
const dependencyOption = '--dependency-parent=';
const dependencyParent = args.find(argument => argument.startsWith(dependencyOption))?.slice(dependencyOption.length);
const root = path.join(dependencyParent ? path.resolve(dependencyParent) : work,
    `host-${stock ? 'stock' : 'protected'}-${randomUUID()}`);
const userData = path.join(root, 'data', 'default-user');
const backupDirectory = path.join(userData, 'backups', 'st-chat-guard');
const headers = { 'X-ST-Chat-Guard': '1' };

async function prepare() {
    const pkg = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.18.0', 'Use a SillyTavern 1.18.0 installation for this fixture');
    if (dependencyParent) {
        const parent = await fs.realpath(dependencyParent);
        const relative = path.relative(await fs.realpath(work), parent);
        assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
            'Dependency parent must be a retained fixture under this test workspace');
        await fs.access(path.join(parent, 'node_modules', 'express', 'package.json'));
    }
    await fs.mkdir(root, { recursive: true });
    const stockEntries = ['server.js', 'webpack.config.js', 'package.json', 'src', 'public', 'default'];
    await Promise.all(stockEntries.map(entry => fs.cp(path.join(source, entry), path.join(root, entry), {
        recursive: true,
        filter: file => !path.relative(source, file).split(path.sep).includes('third-party'),
    })));
    if (!dependencyParent) {
        // Reuse copied dependencies on the next run by nesting a new fixture
        // under this directory. Neither mode requires Windows reparse points.
        await fs.cp(path.join(source, 'node_modules'), path.join(root, 'node_modules'), { recursive: true,
            filter: file => !path.relative(source, file).split(path.sep).includes('.cache'),
        });
    }
    const config = `dataRoot: ./data
listen: false
protocol:
  ipv4: true
  ipv6: false
browserLaunch:
  enabled: false
thumbnails:
  enabled: false
extensions:
  autoUpdate: false
  models:
    autoDownload: false
enableServerPlugins: ${!stock}
enableServerPluginsAutoUpdate: false
`;
    await fs.writeFile(path.join(root, 'config.yaml'), config, { flag: 'wx' });
    if (!stock) {
        const target = path.join(root, 'plugins', 'st-chat-guard');
        await fs.mkdir(target, { recursive: true });
        const files = (await fs.readdir(plugin, { withFileTypes: true })).filter(entry => entry.isFile()
            && (entry.name === 'package.json' || /\.(?:m?js)$/.test(entry.name)));
        assert.ok(files.some(entry => entry.name === 'index.mjs'), 'plugin entrypoint missing');
        await Promise.all(files.map(entry => fs.copyFile(path.join(plugin, entry.name), path.join(target, entry.name))));
    }
}

async function loopbackPort() {
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    const closed = once(listener, 'close');
    listener.close();
    await closed;
    return port;
}

async function connect(server, origin) {
    const deadline = Date.now() + 90_000;
    for (; Date.now() < deadline; await delay(100)) {
        if (server.exitCode !== null || server.signalCode !== null) throw Error('Fixture exited before it started listening');
        let response;
        try {
            response = await fetch(`${origin}/csrf-token`, { signal: AbortSignal.timeout(800) });
        } catch (error) {
            if (['EACCES', 'EPERM'].includes(error.cause?.code)) throw error;
            continue;
        }
        if (!response.ok) continue;
        const { token } = await response.json();
        const cookies = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
        assert.ok(token && cookies, 'stock CSRF session setup should work');
        return (pathname, payload, extra = {}, compress = false) => {
            const body = payload === undefined ? undefined : JSON.stringify(payload);
            return fetch(`${origin}${pathname}`, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    cookie: cookies,
                    'x-csrf-token': token,
                    'content-type': 'application/json',
                    ...extra,
                    ...(compress ? { 'content-encoding': 'gzip' } : {}),
                },
                body: compress ? gzipSync(body) : body,
                signal: AbortSignal.timeout(10_000),
            });
        };
    }
    throw Error('Fixture took more than 90 seconds to start');
}

async function expectOk(result) {
    if (!result.ok) assert.fail(`HTTP ${result.status} for ${result.url}: ${await result.text()}`);
    return result;
}

async function snapshots(directory = backupDirectory) {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const collected = await Promise.all(entries.map(async entry => {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) return await snapshots(file);
        return entry.name.endsWith('.jsonl') ? [await fs.readFile(file, 'utf8')] : [];
    }));
    return collected.flat();
}

const header = { chat_metadata: { integrity: 'fixture-integrity' }, character_name: 'Fixture', user_name: 'Fixture' };
const old = { name: 'Fixture', mes: 'previous message', is_user: true };
const next = { name: 'Fixture', mes: 'saved message', is_user: true };
const wire = rows => rows.map(row => JSON.stringify(row)).join('\n');

async function exercise(request) {
    if (!stock) {
        const status = await expectOk(await request('/api/plugins/st-chat-guard/status'));
        const health = await status.json();
        assert.equal(health.ok, true);
        assert.equal(health.active, true);
        assert.equal(health.supportedVersion, '1.18.0');
        const frontend = ['script.js', 'scripts/extensions.js', 'scripts/group-chats.js', 'scripts/slash-commands.js', 'scripts/bookmarks.js'];
        await Promise.all(frontend.map(async file => {
            const patched = await expectOk(await request(`/${file}`));
            assert.match(await patched.text(), /ST Chat Guard v1/, file);
        }));
        await expectOk(await request('/scripts/st-chat-guard.js'));
    }

    const character = { avatar_url: 'fixture.png', file_name: 'character-fixture' };
    const group = { id: 'group-fixture' };
    const charDirectory = path.join(userData, 'chats', 'fixture');
    const charFile = path.join(charDirectory, 'character-fixture.jsonl');
    const groupFile = path.join(userData, 'group chats', 'group-fixture.jsonl');
    if (stock) await fs.mkdir(charDirectory, { recursive: true });

    const targets = [
        { get: '/api/chats/get', save: '/api/chats/save', body: character, file: charFile },
        { get: '/api/chats/group/get', save: '/api/chats/group/save', body: group, file: groupFile },
    ];
    for (const target of targets) {
        const absent = await expectOk(await request(target.get, target.body, headers));
        assert.equal(absent.headers.get('X-ST-Chat-State'), stock ? null : 'missing');
        assert.deepEqual(await absent.json(), []);

        const first = [header, old];
        const appended = [header, old, next];
        await expectOk(await request(target.save, { ...target.body, chat: first }));
        const read = await expectOk(await request(target.get, target.body, headers));
        assert.equal(read.headers.get('X-ST-Chat-State'), stock ? null : 'loaded');
        assert.deepEqual(await read.json(), first);
        const previousSnapshots = (await snapshots()).length;
        await expectOk(await request(target.save, { ...target.body, chat: appended }, {}, true));
        assert.equal(await fs.readFile(target.file, 'utf8'), wire(appended));
        assert.equal((await snapshots()).length, previousSnapshots, 'normal saves must use stock backups only');

        if (!stock) {
            const force = [header, next];
            await expectOk(await request(target.save, { ...target.body, chat: force, force: true }, {}, true));
            assert.equal(await fs.readFile(target.file, 'utf8'), wire(force));
            assert.equal((await snapshots()).length, previousSnapshots + 1);
            assert.ok((await snapshots()).includes(wire(appended)), 'forced save must snapshot the exact previous archive');

            await expectOk(await request(target.save, { ...target.body, chat: [header] }));
            assert.equal(await fs.readFile(target.file, 'utf8'), wire([header]));
            assert.equal((await snapshots()).length, previousSnapshots + 2, 'explicit clear must snapshot before write');
            assert.ok((await snapshots()).includes(wire(force)));

            const damaged = `${wire(appended)}\n{invalid json`;
            await fs.writeFile(target.file, damaged, 'utf8');
            const failed = await request(target.get, target.body, headers);
            assert.ok(!failed.ok, 'managed read must reject truncated JSONL');
            assert.equal(await fs.readFile(target.file, 'utf8'), damaged);
            const legacy = await expectOk(await request(target.get, target.body));
            assert.deepEqual(await legacy.json(), appended, 'legacy requests retain stock behavior');
        }
        console.log(`${target.get}: ${stock ? 'stock read and gzip write' : 'managed read, gzip write, exact pre-overwrite snapshots and read failure'} passed`);
    }
}

async function exerciseBrowser(origin) {
    const script = fileURLToPath(new URL('browser-e2e.py', import.meta.url));
    const processUnderTest = spawn(process.env.ST_CHAT_GUARD_PYTHON || 'python', ['-B', script, origin], {
        cwd: root,
        env: { ...process.env, ST_CHAT_GUARD_TEST_ROOT: root },
        windowsHide: true,
        stdio: 'inherit',
    });
    const [code, signal] = await once(processUnderTest, 'close');
    assert.equal(code, 0, `Browser verification did not pass${signal ? ` (${signal})` : ''}`);
}

async function runHost(logName, tasks) {
    const port = await loopbackPort();
    const server = spawn(process.execPath, ['server.js', `--port=${port}`, '--listen=false', '--browserLaunchEnabled=false'], {
        cwd: root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logs = [];
    const closed = once(server, 'close');
    for (const stream of [server.stdout, server.stderr]) stream.setEncoding('utf8').on('data', chunk => logs.push(chunk));
    try {
        const origin = `http://127.0.0.1:${port}`;
        const request = await connect(server, origin);
        await tasks(request, origin);
    } catch (error) {
        console.error(logs.join('').slice(-8_000));
        throw error;
    } finally {
        if (server.exitCode === null && server.signalCode === null) server.kill();
        await closed;
        await fs.writeFile(path.join(root, logName), logs.join(''), { flag: 'wx' });
    }
}

async function exerciseToggle() {
    const config = path.join(root, 'plugins', 'st-chat-guard', 'config.json');
    const readTarget = { id: 'st-chat-guard-toggle-absent-fixture' };
    await fs.writeFile(config, '{"enabled":false}', { flag: 'wx' });
    await runHost('host-rollback.log', async request => {
        const state = await (await expectOk(await request('/api/plugins/st-chat-guard/status'))).json();
        assert.equal(state.active, false);
        for (const file of ['public/script.js', 'public/scripts/group-chats.js', 'public/scripts/extensions.js',
            'public/scripts/slash-commands.js', 'public/scripts/bookmarks.js']) {
            assert.deepEqual(await fs.readFile(path.join(root, file)), await fs.readFile(path.join(source, file)));
        }
        const read = await expectOk(await request('/api/chats/group/get', readTarget, headers));
        assert.equal(read.headers.get('X-ST-Chat-State'), null);
    });
    await fs.writeFile(config, '{"enabled":true}');
    await runHost('host-reenabled.log', async request => {
        const state = await (await expectOk(await request('/api/plugins/st-chat-guard/status'))).json();
        assert.equal(state.active, true);
        assert.match(await (await expectOk(await request('/script.js'))).text(), /ST Chat Guard v1/);
        const read = await expectOk(await request('/api/chats/group/get', readTarget, headers));
        assert.equal(read.headers.get('X-ST-Chat-State'), 'missing');
    });
    console.log('Rollback and re-enable passed on the same host instance. All five restored sources matched byte-for-byte.');
}

async function main() {
    assert.ok(source, 'Usage: node tests/host-integration.mjs <SillyTavern directory> [--browser] [--rollback]');
    const rollback = args.includes('--rollback');
    assert.ok(!(stock && (browser || rollback)), 'Browser and rollback tests require the protected host');
    console.log(`Fixture: ${root}`);
    await prepare();
    await runHost('host-test.log', async (request, origin) => {
        await exercise(request);
        if (browser) await exerciseBrowser(origin);
    });
    if (rollback) await exerciseToggle();
    console.log('Loopback integration passed. The fixture was retained.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
