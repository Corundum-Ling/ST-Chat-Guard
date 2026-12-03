export const marker = '// ST Chat Guard v1';

function replace(source, anchor, value) {
    if (source.split(anchor).length !== 2) throw new Error(`SillyTavern source anchor mismatch: ${anchor.split('\n')[0]}`);
    return source.replace(anchor, () => value);
}

function editFunction(source, declaration, edits) {
    const start = source.indexOf(declaration);
    const end = source.indexOf('\n}', start) + 2;
    if (start < 0 || end <= start) throw new Error(`SillyTavern function not found: ${declaration}`);
    let body = source.slice(start, end);
    for (const [anchor, value] of edits) body = replace(body, anchor, value);
    return source.slice(0, start) + body + source.slice(end);
}

function afterOpen(source, declaration, lines) {
    return replace(source, `${declaration}\n`, `${declaration}\n${lines}\n`);
}

const lease = '    const writeLease = chatGuard.chatWriteLease(getChatGuardKey());\n    if (!writeLease) return;';
const stillWritable = 'if (chatGuard.chatWriteLease(getChatGuardKey()) !== writeLease) return;';
const stillReading = 'if (!chatGuard.isCurrentChatRead(readTicket, getChatGuardKey())) return false;';
const readFailed = `if (chatGuard.failChatRead(readTicket)) {
            console.error('[ST Chat Guard] Chat read failed', error);
            toastr.error('读取聊天失败，已暂停写入。请重新打开或重载当前聊天。', '聊天记录保护');
        }`;

function wrapPost(source, line) {
    const indent = line.match(/^ */)[0];
    const expression = line.trimEnd().slice(line.indexOf('await fetch(') + 'await '.length, -1);
    return replace(source, line, `${indent}${stillWritable}\n${line.slice(0, line.indexOf('await fetch('))}await chatGuard.trackedChatSave(() => ${expression});`);
}

function protectClearCallers(source) {
    return source.replaceAll('await clearChat({ clearData: true });', 'if (!await clearChat({ clearData: true })) return;');
}

function patchMain(source) {
    source = `${marker}\nimport * as chatGuard from './scripts/st-chat-guard.js';\n${source}`;
    source = replace(source, 'export function getCurrentChatId() {', `export function getChatGuardKey() {
    const chatId = getCurrentChatId();
    if (chatId == null || chatId === '') return null;
    return selected_group ? JSON.stringify(['group', String(selected_group), String(chatId)])
        : JSON.stringify(['character', characters[this_chid]?.avatar, String(chatId)]);
}

export function getCurrentChatId() {`);

    source = replace(source, 'export function getChatGuardKey() {', `export function showChatGuardBackupError(data) {
    if (data?.error !== 'st_chat_guard_backup_failed') return false;
    toastr.error('无法保留聊天原档，已取消本次操作。请检查备份目录的权限或剩余空间。', '聊天记录保护');
    return true;
}

export async function reportChatGuardBackupFailure(response) {
    if (response.status === 503) return showChatGuardBackupError(await response.clone().json().catch(() => null));
    return false;
}

export function getChatGuardKey() {`);

    source = editFunction(source, 'export async function clearChat(', [
        ['    cancelDebouncedChatSave();', '    const transition = clearData ? chatGuard.suspendChatWrites(getChatGuardKey()) : null;\n    cancelDebouncedChatSave();'],
        ['    itemizedPrompts.length = 0;', '    if (transition && !chatGuard.isCurrentChatTransition(transition)) return false;\n    itemizedPrompts.length = 0;'],
        ['    if (clearData) chat.length = 0;', '    if (clearData) chat.length = 0;\n    return true;'],
    ]);
    source = protectClearCallers(source);
    source = afterOpen(source, 'export async function sendTextareaMessage() {',
        `    if (!chatGuard.chatWriteLease(getChatGuardKey())) {
        toastr.info('聊天还不可写入，草稿已保留。请等待加载成功。', '聊天记录保护', { preventDuplicates: true });
        return;
    }`);
    source = replace(source, "    console.log('Generate entered');", "    if (!chatGuard.chatWriteLease(getChatGuardKey())) return;\n    console.log('Generate entered');");
    source = afterOpen(source, 'export async function sendMessageAsUser(messageText, messageBias, insertAt = null, compact = false, name = name1, avatar = user_avatar) {',
        lease);
    source = editFunction(source, 'export async function sendMessageAsUser(', [
        ['    await populateFileAttachment(message);', `    await populateFileAttachment(message);\n    ${stillWritable}`],
        ['        await saveChatConditional();\n        await eventSource.emit(event_types.MESSAGE_SENT, insertAt);\n        await reloadCurrentChat();',
            `        await saveChatConditional();\n        ${stillWritable}\n        await eventSource.emit(event_types.MESSAGE_SENT, insertAt);\n        ${stillWritable}\n        await reloadCurrentChat();`],
        ['        await saveChatConditional();\n        const chat_id = (chat.length - 1);',
            `        await saveChatConditional();\n        ${stillWritable}\n        const chat_id = (chat.length - 1);`],
    ]);
    source = afterOpen(source, 'export async function deleteLastMessage() {', '    if (!chatGuard.chatWriteLease(getChatGuardKey())) return;');
    source = afterOpen(source, 'export async function deleteMessage(id, swipeDeletionIndex = undefined, askConfirmation = false) {', lease);
    source = editFunction(source, 'export async function deleteMessage(', [
        ['    if (deleteOnlySwipe) {', `    ${stillWritable}\n    if (deleteOnlySwipe) {`],
    ]);
    source = afterOpen(source, 'async function messageEditDone(div) {', lease);
    source = editFunction(source, 'async function messageEditDone(', [
        ['    await eventSource.emit(event_types.MESSAGE_EDITED, this_edit_mes_id);',
            `    await eventSource.emit(event_types.MESSAGE_EDITED, this_edit_mes_id);\n    ${stillWritable}`],
        ['    await eventSource.emit(event_types.MESSAGE_UPDATED, this_edit_mes_id);',
            `    await eventSource.emit(event_types.MESSAGE_UPDATED, this_edit_mes_id);\n    ${stillWritable}`],
    ]);
    source = replace(source, "    $('#dialogue_del_mes_ok').on('click', async function () {\n",
        "    $('#dialogue_del_mes_ok').on('click', async function () {\n        if (!chatGuard.chatWriteLease(getChatGuardKey())) return;\n");

    source = afterOpen(source, 'export function resetChatState() {', '    chatGuard.enableTemporaryChat();');
    source = editFunction(source, 'export async function closeCurrentChat()', [
        ['        if (!await clearChat({ clearData: true })) return;', '        if (!await clearChat({ clearData: true })) return false;'],
        ["        setCharacterName('');", "        setCharacterName('');\n        chatGuard.enableTemporaryChat();"],
    ]);

    source = afterOpen(source, 'export function saveChatDebounced() {', lease);
    source = editFunction(source, 'export function saveChatDebounced()', [
        ['    chatSaveTimeout = setTimeout(async () => {', `    chatSaveTimeout = setTimeout(async () => {\n        ${stillWritable}`],
    ]);
    source = afterOpen(source, 'export async function saveChatConditional() {', lease);
    source = editFunction(source, 'export async function saveChatConditional()', [
        ['    try {\n        cancelDebouncedChatSave();', `    ${stillWritable}\n    try {\n        cancelDebouncedChatSave();`],
    ]);
    source = afterOpen(source, 'export async function saveChat({ chatName, withMetadata, mesId, force = false, chatData = undefined } = {}) {', lease);
    source = wrapPost(source, "        const result = await fetch('/api/chats/save', saveChatRequest);");
    source = editFunction(source, 'export async function saveChat(', [
        ['        const errorData = await result.json();', '        const errorData = await result.json();\n        if (showChatGuardBackupError(errorData)) return;'],
    ]);
    source = replace(source, '        await saveChat({ chatName, withMetadata, mesId, force: true });',
        `        ${stillWritable}\n        await saveChat({ chatName, withMetadata, mesId, force: true, chatData });`);

    source = afterOpen(source, 'export async function getChat() {',
        '    const readTicket = chatGuard.beginChatRead(getChatGuardKey());');
    source = editFunction(source, 'export async function getChat()', [
        ['        await unshallowCharacter(this_chid);', `        await unshallowCharacter(this_chid);\n        await chatGuard.waitForChatSaves();\n        ${stillReading}`],
        ['            headers: getRequestHeaders(),', '            headers: { ...getRequestHeaders(), ...chatGuard.guardReadHeaders },'],
        ["        if (!response.ok) {\n            throw new Error('Chat could not be loaded');\n        }\n\n        const data = await response.json();",
            `        const data = await chatGuard.readGuardedChat(response);\n        ${stillReading}`],
        ['            // An empty/corrupted chat file', '            // The server confirmed that this chat has no file yet.'],
        ['        await getChatResult();\n        eventSource.emit',
            `        if (!chatGuard.completeChatRead(readTicket, getChatGuardKey())) return false;\n        await getChatResult();\n        ${stillReading}\n        eventSource.emit`],
        ['        });\n    } catch (error) {\n        await getChatResult();\n        console.log(error);',
            `        });\n        return true;\n    } catch (error) {\n        ${readFailed}\n        return false;`],
    ]);
    source = editFunction(source, 'export async function openCharacterChat(', [
        ['    await getChat();', '    if (!await getChat()) return;'],
    ]);
    source = editFunction(source, 'async function delChat(', [
        ['    if (response.ok === true) {', '    if (await reportChatGuardBackupFailure(response)) return;\n    if (response.ok === true) {'],
    ]);
    source = editFunction(source, 'export async function deleteCharacterChatByName(', [
        ['    if (!response.ok) {', '    if (!response.ok) {\n        if (await reportChatGuardBackupFailure(response)) return;'],
    ]);
    source = editFunction(source, 'export async function doNewChat(', [
        ['    // Make it easier to find in backups\n    if (deleteCurrentChat) {\n        await saveChatConditional();\n    }\n\n',
            '    // The server preserves the original before an explicit chat-file deletion.\n'],
        ['        await createNewGroupChat(selected_group);', '        if (!await createNewGroupChat(selected_group)) return;'],
        ['        await getChat();', '        if (!await getChat()) return;'],
    ]);
    return source;
}

function patchGroup(source) {
    source = `${marker}\nimport * as chatGuard from './st-chat-guard.js';\nimport { getChatGuardKey, reportChatGuardBackupFailure, showChatGuardBackupError } from '../script.js';\n${source}`;
    source = protectClearCallers(source);
    source = editFunction(source, 'async function loadGroupChat(', [
        ['async function loadGroupChat(chatId)', 'async function loadGroupChat(chatId, guarded = false)'],
        ['        headers: getRequestHeaders(),', '        headers: guarded ? { ...getRequestHeaders(), ...chatGuard.guardReadHeaders } : getRequestHeaders(),'],
        ['    if (response.ok) {', '    if (guarded) return await chatGuard.readGuardedChat(response);\n    if (response.ok) {'],
    ]);
    source = editFunction(source, 'export async function getGroupChat(', [
        ['    // Run validation before any loading\n    await validateGroup(group);\n    await unshallowGroupMembers(groupId);\n\n    const chat_id = group.chat_id;\n    const data = await loadGroupChat(chat_id);',
            `    if (String(groupId) !== String(selected_group)) return false;
    const readTicket = chatGuard.beginChatRead(getChatGuardKey());
    const chat_id = group.chat_id;
    let data;
    try {
        await validateGroup(group);
        await unshallowGroupMembers(groupId);
        await chatGuard.waitForChatSaves();
        ${stillReading}
        data = await loadGroupChat(chat_id, true);
    } catch (error) {
        ${readFailed}
        return false;
    }
    ${stillReading}`],
        ['    await loadItemizedPrompts(getCurrentChatId());', `    await loadItemizedPrompts(getCurrentChatId());\n    ${stillReading}`],
        ['            const mes = await getFirstCharacterMessage(character);', `            const mes = await getFirstCharacterMessage(character);\n            ${stillReading}`],
        ['            addOneMessage(mes);', `            ${stillReading}\n            addOneMessage(mes);`],
        ["            await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, (chat.length - 1), 'first_message');",
            `            await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, (chat.length - 1), 'first_message');\n            ${stillReading}`],
        ['        await saveGroupChat(groupId, false);\n    } else if (Array.isArray(data) && data.length) {', '    } else {'],
        ['    updateChatMetadata(metadata, true);',
            `    ${stillReading}\n    updateChatMetadata(metadata, true);\n    if (!chatGuard.completeChatRead(readTicket, getChatGuardKey())) return false;\n    if (freshChat) await saveGroupChat(groupId, false);\n    ${stillReading}`],
        ['    if (freshChat) await eventSource.emit(event_types.GROUP_CHAT_CREATED);',
            '    if (freshChat) await eventSource.emit(event_types.GROUP_CHAT_CREATED);\n    return chatGuard.isCurrentChatRead(readTicket, getChatGuardKey());'],
    ]);
    source = editFunction(source, 'export async function createNewGroupChat(', [
        ['    await getGroupChat(group.id);', '    return await getGroupChat(group.id);'],
    ]);
    source = afterOpen(source, 'async function saveGroupChat(groupId, shouldSaveGroup, force = false) {',
        `${lease}\n    if (String(groupId) !== String(selected_group)) return;`);
    source = wrapPost(source, "    const response = await fetch('/api/chats/group/save', saveGroupChatRequest);");
    source = editFunction(source, 'async function saveGroupChat(', [
        ['        const errorData = await response.json();', '        const errorData = await response.json();\n        if (showChatGuardBackupError(errorData)) return;'],
    ]);
    source = replace(source, '        await saveGroupChat(groupId, shouldSaveGroup, true);',
        `        ${stillWritable}\n        await saveGroupChat(groupId, shouldSaveGroup, true);`);
    source = afterOpen(source, 'async function generateGroupWrapper(byAutoMode, type = null, params = {}) {',
        '    if (!chatGuard.chatWriteLease(getChatGuardKey())) return;');
    source = afterOpen(source, 'export async function saveGroupBookmarkChat(groupId, name, metadata, mesId, chatData = undefined) {',
        `${lease}\n    if (String(groupId) !== String(selected_group)) return;`);
    source = wrapPost(source, "    const response = await fetch('/api/chats/group/save', saveChatRequest);");
    source = editFunction(source, 'export async function deleteGroupChatByName(', [
        ['    group.chats.splice(group.chats.indexOf(chatName), 1);\n\n', ''],
        ['    if (!response.ok) {', '    if (!response.ok) {\n        if (await reportChatGuardBackupFailure(response)) return;'],
        ['    // If the deleted chat was the current chat,', '    group.chats.splice(group.chats.indexOf(chatName), 1);\n\n    // If the deleted chat was the current chat,'],
    ]);
    source = editFunction(source, 'export async function deleteGroupChat(groupId,', [
        ["    group.chats.splice(group.chats.indexOf(chatId), 1);\n\n    if (group.chat_id === chatId) {\n        group.chat_id = '';\n        updateChatMetadata({}, true);\n    }\n\n", ''],
        ['    if (response.ok) {', `    if (await reportChatGuardBackupFailure(response)) return;
    if (response.ok) {
        group.chats.splice(group.chats.indexOf(chatId), 1);
        if (group.chat_id === chatId) {
            group.chat_id = '';
            updateChatMetadata({}, true);
        }`],
    ]);
    return source;
}

function patchExtensions(source) {
    source = `${marker}\nimport * as chatGuard from './st-chat-guard.js';\nimport { getChatGuardKey } from '../script.js';\n${source}`;
    source = afterOpen(source, 'export function saveMetadataDebounced() {', lease);
    return editFunction(source, 'export function saveMetadataDebounced()', [
        ['    saveMetadataTimeout = setTimeout(async () => {', `    saveMetadataTimeout = setTimeout(async () => {\n        ${stillWritable}`],
    ]);
}

function patchSlashCommands(source) {
    source = `${marker}\nimport * as chatGuard from './st-chat-guard.js';\nimport { getChatGuardKey } from '../script.js';\n${source}`;
    source = afterOpen(source, 'function injectCallback(args, value) {', `    const target = getChatGuardKey();
    if (!chatGuard.chatWriteLease(target)) {
        chatGuard.deferChatOperation(target, () => injectCallback(args, value));
        return String(args?.id ?? '');
    }
    const writeLease = chatGuard.chatWriteLease(target);`);
    source = editFunction(source, 'function injectCallback(', [
        ['            if (deleted) {', `            if (deleted || chatGuard.chatWriteLease(getChatGuardKey()) !== writeLease) {`],
    ]);
    return afterOpen(source, 'function flushInjectsCallback(_, value) {', `    const target = getChatGuardKey();
    if (!chatGuard.chatWriteLease(target)) {
        chatGuard.deferChatOperation(target, () => flushInjectsCallback(_, value));
        return '';
    }`);
}

function patchBookmarks(source) {
    source = `${marker}\nimport * as chatGuard from './st-chat-guard.js';\nimport { getChatGuardKey } from '../script.js';\n${source}`;
    for (const declaration of ['export async function createBranch(mesId, { swipeId = null } = {}) {',
        'export async function createNewBookmark(mesId, { forceName = null } = {}) {']) {
        source = afterOpen(source, declaration, lease);
    }
    source = editFunction(source, 'export async function createBranch(', [
        ['    const existingChats = await getExistingChatNames();', `    const existingChats = await getExistingChatNames();\n    ${stillWritable}`],
    ]);
    source = editFunction(source, 'export async function createNewBookmark(', [
        ['    let name = await getBookmarkName({ isReplace: isReplace, forceName: forceName });',
            `    let name = await getBookmarkName({ isReplace: isReplace, forceName: forceName });\n    ${stillWritable}`],
        ['    await saveItemizedPrompts(name);', `    await saveItemizedPrompts(name);\n    ${stillWritable}`],
        ['    lastMes.extra.bookmark_link = name;', `    ${stillWritable}\n    lastMes.extra.bookmark_link = name;`],
    ]);
    return source;
}

export const browserPatches = new Map([
    ['public/script.js', patchMain],
    ['public/scripts/group-chats.js', patchGroup],
    ['public/scripts/extensions.js', patchExtensions],
    ['public/scripts/slash-commands.js', patchSlashCommands],
    ['public/scripts/bookmarks.js', patchBookmarks],
]);

export function patchSource(source, patch) {
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    return patch(source.replaceAll('\r\n', '\n')).replaceAll('\n', eol);
}
