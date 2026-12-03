import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';

const guardedRoutes = ['/get', '/group/get', '/save', '/group/save', '/delete', '/group/delete'];
const requestHeader = 'X-ST-Chat-Guard';
const stateHeader = 'X-ST-Chat-State';
const readError = { error: 'st_chat_guard_read_failed', message: '聊天档案无法完整读取，请重试或从备份恢复。' };
const backupError = { error: 'st_chat_guard_backup_failed', message: '无法保存聊天原档，已取消本次操作。' };

function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHeader(row) {
    return record(row) && (Object.hasOwn(row, 'chat_metadata')
        || (!Object.hasOwn(row, 'mes') && (['user_name', 'character_name'].some(key => typeof row[key] === 'string')
            || (typeof row.name === 'string' && !hasMessageFields(row)))));
}

function hasMessageFields(row) {
    return ['is_user', 'is_system', 'send_date', 'extra', 'swipes'].some(key => Object.hasOwn(row, key));
}

function isMessage(row) {
    return record(row) && !isHeader(row)
        && (typeof row.mes === 'string' || (row.mes == null && hasMessageFields(row)));
}

function isArchive(rows) {
    if (!Array.isArray(rows) || !rows.length) return false;
    const first = rows[0];
    return ((isHeader(first) && (first.chat_metadata == null || record(first.chat_metadata))) || isMessage(first))
        && rows.slice(1).every(isMessage);
}

function parseChat(bytes) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const rows = text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
    if (!isArchive(rows)) throw new Error('Invalid chat JSONL');
    const first = rows[0];
    if (!isHeader(first)) rows.unshift({ chat_metadata: {} });
    else if (first.chat_metadata == null) first.chat_metadata = {};
    return rows;
}

function inside(parent, child, allowParent = false) {
    const relative = path.relative(parent, child);
    return (allowParent || relative !== '') && relative !== '..'
        && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveTarget(route, request, sanitize) {
    const group = route.startsWith('/group/');
    const root = request.user?.directories?.[group ? 'groupChats' : 'chats'];
    const body = request.body;
    if (typeof root !== 'string' || !record(body)) return null;

    const id = group ? body.id : (route === '/delete' ? body.chatfile : body.file_name);
    if ((typeof id !== 'string' || !id.trim()) && !(group && id !== 0 && Number.isFinite(id))) return null;
    const avatar = group ? '' : body.avatar_url;
    if (typeof avatar !== 'string' || (!group && !avatar.trim())) return null;

    const archiveName = route === '/delete' && path.extname(id) ? id : `${id}.jsonl`;
    const name = sanitize(archiveName);
    if (!name || name === '.' || name === '..' || path.basename(name) !== name) return null;
    const fullPath = path.resolve(root, avatar.replace('.png', ''), name);
    if (!inside(path.resolve(root), fullPath)) return null;
    return { root: path.resolve(root), fullPath, group };
}

async function lstatIfPresent(file) {
    try {
        return await fs.lstat(file);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
    }
}

async function locate(target) {
    const canonicalRoot = await fs.realpath(target.root);
    const relativeParent = path.dirname(path.relative(target.root, target.fullPath));
    const parent = path.join(canonicalRoot, relativeParent);
    // The stock routes use the account root and, for characters, one avatar directory.
    // Resolve aliases of that directory but keep chat data inside the account root.
    const stat = await lstatIfPresent(parent);
    const directory = stat ? await fs.realpath(parent) : parent;
    if (!inside(canonicalRoot, directory, true)) throw new Error('Chat directory is outside the account');
    return path.join(directory, path.basename(target.fullPath));
}

async function existsAsFile(file) {
    const stat = await lstatIfPresent(file);
    if (!stat) return false;
    if (!stat.isFile()) throw new Error('Chat archive is not a regular file');
    return true;
}

async function syncPath(file, flags) {
    const handle = await fs.open(file, flags);
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function snapshotOriginal(file, target, request, reason) {
    if (!await existsAsFile(file)) return;
    const backupRoot = await fs.realpath(request.user.directories.backups);
    const directory = path.join(backupRoot, 'st-chat-guard');
    await fs.mkdir(directory, { recursive: true });
    if (path.relative(directory, await fs.realpath(directory)) !== '') throw new Error('Snapshot directory is redirected');

    const relative = path.relative(target.root, target.fullPath);
    const reference = createHash('sha256').update(`${target.group ? 'group' : 'character'}:${relative}`).digest('hex').slice(0, 12);
    const label = Array.from(path.parse(file).name).slice(0, 36).join('');
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const filename = `${target.group ? 'group' : 'character'}-${label}-${reference}-${reason}-${stamp}-${randomUUID()}.jsonl`;
    const destination = path.join(directory, filename);
    const staging = `${destination}.partial`;

    await fs.copyFile(file, staging, constants.COPYFILE_EXCL);
    await syncPath(staging, 'r+');
    await fs.rename(staging, destination);
    if (process.platform !== 'win32') {
        await syncPath(directory, 'r');
        await syncPath(backupRoot, 'r');
    }
}

function endpointLayer(router, route) {
    const matches = router.stack.filter(layer => layer.route?.path === route && layer.route.methods?.post);
    const layers = matches[0]?.route.stack;
    const group = route.startsWith('/group/');
    if (matches.length !== 1 || layers?.length !== (group ? 1 : 2)
        || (!group && layers[0].handle?.name !== 'validateAvatarUrlMiddleware')
        || layers.at(-1).method !== 'post' || typeof layers.at(-1).handle !== 'function' || layers.at(-1).handle.length !== 2) {
        throw new Error(`Native chat route has changed: POST ${route}`);
    }
    return layers.at(-1);
}

export function installServerProtection({ chatsRouter, sanitize }) {
    if (!Array.isArray(chatsRouter?.stack) || typeof sanitize !== 'function') {
        throw new TypeError('A SillyTavern chat router and filename sanitizer are required');
    }
    const registrations = guardedRoutes.map(route => ({ route, layer: endpointLayer(chatsRouter, route) }));
    const pending = new Map();

    async function inOrder(file, operation) {
        const key = process.platform === 'win32' ? file.toLowerCase() : file;
        const next = (pending.get(key) ?? Promise.resolve()).then(operation);
        const settled = next.catch(() => {});
        pending.set(key, settled);
        try {
            return await next;
        } finally {
            if (pending.get(key) === settled) pending.delete(key);
        }
    }

    for (const entry of registrations) {
        const { route, layer } = entry;
        const native = layer.handle;
        const reading = route.endsWith('/get');
        const saving = route.endsWith('/save');
        const wrapper = function chatGuard(request, response, next) {
            if (reading && request.get(requestHeader) !== '1') return native(request, response, next);
            return (async () => {
                const target = resolveTarget(route, request, sanitize);
                if (!target) return response.status(400).send({ error: 'st_chat_guard_invalid_target' });

                const chat = request.body.chat;
                if (saving && !isArchive(chat)) {
                    return response.status(400).send({ error: 'st_chat_guard_invalid_chat' });
                }

                const file = await locate(target);
                return await inOrder(file, async () => {
                    if (reading) {
                        if (!await existsAsFile(file)) return response.set(stateHeader, 'missing').send([]);
                        const rows = parseChat(await fs.readFile(file));
                        return response.set(stateHeader, 'loaded').send(rows);
                    }

                    // Match the native truthy force handling, including old API clients.
                    const reason = !saving ? 'delete' : request.body.force ? 'overwrite'
                        : chat.length === 1 && isHeader(chat[0]) ? 'clear' : '';
                    if (reason) await snapshotOriginal(file, target, request, reason);
                    return await native(request, response, next);
                });
            })().catch(error => {
                if (response.headersSent) return next(error);
                if (reading) return response.set(stateHeader, 'error').status(422).send(readError);
                console.warn(`[st-chat-guard] POST ${route} was stopped before completion (${error.code ?? error.name}).`);
                return response.status(503).send(backupError);
            });
        };
        entry.native = native;
        entry.wrapper = wrapper;
        layer.handle = wrapper;
    }

    return {
        coverage: guardedRoutes.slice(),
        restore() {
            for (const { layer, native, wrapper } of registrations) {
                if (layer.handle === wrapper) layer.handle = native;
            }
        },
    };
}
