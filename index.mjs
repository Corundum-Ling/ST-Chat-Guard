import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserPatches, marker, patchSource } from './patches.mjs';
import { installServerProtection } from './server.mjs';

const pluginDirectory = path.dirname(fileURLToPath(import.meta.url));
const supportedVersion = '1.18.0';
const browserModule = 'public/scripts/st-chat-guard.js';

export const info = {
    id: 'st-chat-guard',
    name: 'ST Chat Guard',
    description: 'Pause chat writes until history has loaded and preserve the previous archive before destructive actions.',
};

function readOptional(file) {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function verifyHost(root) {
    const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (version !== supportedVersion) throw new Error(`Expected SillyTavern ${supportedVersion}, found ${version}`);
}

function planSourceChanges(root, originalsDirectory, restoring) {
    return [...browserPatches].map(([relative, patch]) => {
        const target = path.join(root, relative);
        const saved = path.join(originalsDirectory, relative);
        const current = fs.readFileSync(target, 'utf8');
        const savedSource = readOptional(saved);
        const isPatched = current.startsWith(marker);
        if ((restoring || isPatched) && savedSource === null) throw new Error(`Missing original source for ${relative}`);
        const original = savedSource ?? current;
        const patched = patchSource(original, patch);
        if (current !== original && current !== patched) {
            throw new Error(`Source changed since original was saved: ${relative}`);
        }
        return { target, saved, original, current, next: restoring ? original : patched, saveOriginal: savedSource === null };
    });
}

function applySourceChanges(plan, writeAtomic) {
    const changed = [];
    try {
        for (const entry of plan) {
            if (entry.next === entry.current) continue;
            if (readOptional(entry.target) !== entry.current) throw new Error(`Source changed during install: ${entry.target}`);
            writeAtomic(entry.target, entry.next, { encoding: 'utf8' });
            changed.push(entry);
        }
    } catch (error) {
        const failures = [];
        for (const entry of changed.reverse()) {
            try {
                if (readOptional(entry.target) !== entry.next) throw new Error(`Source changed during rollback: ${entry.target}`);
                if (entry.current !== null) writeAtomic(entry.target, entry.current, { encoding: 'utf8' });
            } catch (rollbackError) { failures.push(rollbackError); }
        }
        if (failures.length) throw new AggregateError([error, ...failures], 'Could not finish or fully roll back source changes');
        throw error;
    }
}

export async function init(router) {
    const root = path.resolve(pluginDirectory, '..', '..');
    const config = readOptional(path.join(pluginDirectory, 'config.json'));
    const enabled = config === null ? true : JSON.parse(config)?.enabled;
    if (typeof enabled !== 'boolean') throw new Error('config.json must set enabled to true or false');
    if (!enabled) {
        if ([...browserPatches.keys()].some(relative => readOptional(path.join(root, relative))?.startsWith(marker))) {
            restore(root);
        }
        router.get('/status', (_request, response) => response.json({ ok: true, active: false, supportedVersion, coverage: [] }));
        console.log('[ST Chat Guard] Disabled by config.json. Native chat sources are in use.');
        return;
    }

    verifyHost(root);
    const requireFromHost = createRequire(path.join(root, 'package.json'));
    const writeAtomic = requireFromHost('write-file-atomic').sync;
    const originals = path.join(pluginDirectory, 'source-backups');
    const changes = planSourceChanges(root, originals, false);
    const modulePath = path.join(root, browserModule);
    const moduleCurrent = readOptional(modulePath);
    const moduleNext = `${marker}\n${fs.readFileSync(path.join(pluginDirectory, 'browser.mjs'), 'utf8')}`;
    if (moduleCurrent !== null && !moduleCurrent.startsWith(marker)) {
        throw new Error(`Existing file is not owned by ST Chat Guard: ${browserModule}`);
    }
    const { router: chatsRouter } = await import(pathToFileURL(path.join(root, 'src', 'endpoints', 'chats.js')).href);
    const protection = installServerProtection({ chatsRouter, sanitize: requireFromHost('sanitize-filename') });

    try {
        for (const entry of changes.filter(entry => entry.saveOriginal)) {
            fs.mkdirSync(path.dirname(entry.saved), { recursive: true });
            fs.writeFileSync(entry.saved, entry.original, { encoding: 'utf8', flag: 'wx' });
        }
        applySourceChanges([{ target: modulePath, current: moduleCurrent, next: moduleNext }, ...changes], writeAtomic);
    } catch (error) {
        protection.restore();
        throw error;
    }

    router.get('/status', (_request, response) => response.json({ ok: true, active: true, supportedVersion, coverage: protection.coverage }));
    console.log(`[ST Chat Guard] Active for SillyTavern ${supportedVersion}`);
}

function restore(root = path.resolve(pluginDirectory, '..', '..')) {
    verifyHost(root);
    const requireFromHost = createRequire(path.join(root, 'package.json'));
    applySourceChanges(planSourceChanges(root, path.join(pluginDirectory, 'source-backups'), true), requireFromHost('write-file-atomic').sync);
    console.log('[ST Chat Guard] Original browser sources restored.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        if (process.argv.length !== 3 || process.argv[2] !== 'restore') throw new Error('Usage: node index.mjs restore (with SillyTavern stopped)');
        restore();
    } catch (error) {
        console.error('[ST Chat Guard]', error);
        process.exitCode = 1;
    }
}
