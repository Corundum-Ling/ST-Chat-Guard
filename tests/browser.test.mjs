import assert from 'node:assert/strict';
import test from 'node:test';
import {
    beginChatRead, chatWriteLease, completeChatRead, deferChatOperation,
    enableTemporaryChat, failChatRead, isCurrentChatRead, readGuardedChat,
    suspendChatWrites, trackedChatSave, waitForChatSaves,
} from '../browser.mjs';

test('reload closes writes at once and replays only operations for the verified archive', () => {
    enableTemporaryChat();
    assert.ok(chatWriteLease(null));
    const opening = suspendChatWrites('character:A');
    assert.equal(chatWriteLease('character:A'), null);
    let operations = 0;
    deferChatOperation('character:A', () => operations++);
    deferChatOperation('character:B', () => assert.fail('operation for another archive'));
    assert.equal(beginChatRead('character:A'), opening);
    assert.ok(completeChatRead(opening, 'character:A'));
    assert.equal(chatWriteLease('character:A'), opening);
    assert.equal(operations, 1);
});

test('failed and superseded reads never unlock writes or replay pending work', () => {
    const first = beginChatRead('character:A');
    deferChatOperation('character:A', () => assert.fail('superseded operation ran'));
    const second = beginChatRead('group:B');
    assert.equal(isCurrentChatRead(first, 'character:A'), false);
    assert.equal(completeChatRead(first, 'character:A'), false);
    deferChatOperation('group:B', () => assert.fail('failed operation ran'));
    assert.ok(failChatRead(second));
    assert.equal(chatWriteLease('group:B'), null);
    const retry = beginChatRead('group:B');
    assert.ok(completeChatRead(retry, 'group:B'));
});

test('a reload waits for saves that have already been dispatched', async () => {
    let finish;
    const sent = trackedChatSave(() => new Promise(resolve => { finish = resolve; }));
    let drained = false;
    const reload = waitForChatSaves().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    finish({ ok: true });
    await sent;
    await reload;
    assert.equal(drained, true);
});

test('browser distinguishes a verified archive, a verified missing file and a failed read', async () => {
    const rows = [{ chat_metadata: {} }, { mes: 'history' }];
    const response = (body, status, state) => new Response(JSON.stringify(body), {
        status,
        headers: state ? { 'X-ST-Chat-State': state } : undefined,
    });
    assert.deepEqual(await readGuardedChat(response(rows, 200, 'loaded')), rows);
    assert.deepEqual(await readGuardedChat(response([], 200, 'missing')), []);
    await assert.rejects(readGuardedChat(response([], 200)), /not verified/);
    await assert.rejects(readGuardedChat(response([], 422, 'error')), /not verified/);
    await assert.rejects(readGuardedChat(response({}, 200, 'loaded')), /unexpected archive/);
});
