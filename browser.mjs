export const guardReadHeaders = Object.freeze({ 'X-ST-Chat-Guard': '1' });

let state = { key: null, phase: 'idle' };
const savesInFlight = new Set();

export function suspendChatWrites(key) {
    state = { key, phase: 'opening', deferred: [] };
    return state;
}

export function beginChatRead(key) {
    if (state.phase !== 'opening' || state.key !== key) suspendChatWrites(key);
    state.phase = 'reading';
    return state;
}

export function isCurrentChatTransition(ticket) {
    return state === ticket;
}

export function isCurrentChatRead(ticket, key) {
    return state === ticket && ticket.key === key;
}

export function completeChatRead(ticket, key) {
    if (!isCurrentChatRead(ticket, key)) return false;
    ticket.phase = 'ready';
    for (const operation of ticket.deferred.splice(0)) {
        if (state !== ticket) break;
        try { operation(); }
        catch (error) { console.error('[ST Chat Guard] Deferred chat operation failed', error); }
    }
    return state === ticket;
}

export function failChatRead(ticket) {
    if (state !== ticket) return false;
    state = { key: ticket.key, phase: 'failed' };
    return true;
}

export function enableTemporaryChat() {
    state = { key: null, phase: 'idle' };
}

export function chatWriteLease(key) {
    if (state.key !== key) return null;
    return state.phase === 'ready' || (key === null && state.phase === 'idle') ? state : null;
}

export function deferChatOperation(key, operation) {
    if (key !== null && state.key === key && (state.phase === 'opening' || state.phase === 'reading')) {
        state.deferred.push(operation);
    }
}

export async function trackedChatSave(send) {
    const request = send();
    savesInFlight.add(request);
    try { return await request; }
    finally { savesInFlight.delete(request); }
}

export async function waitForChatSaves() {
    await Promise.allSettled(savesInFlight);
}

export async function readGuardedChat(response) {
    const status = response.headers.get('X-ST-Chat-State');
    if (!response.ok || (status !== 'loaded' && status !== 'missing')) {
        throw new Error(`Chat read was not verified (HTTP ${response.status})`);
    }
    const rows = await response.json();
    if (status === 'missing' && Array.isArray(rows) && rows.length === 0) return rows;
    if (status === 'loaded' && Array.isArray(rows) && rows[0] && Object.hasOwn(rows[0], 'chat_metadata')) return rows;
    throw new Error('Chat read returned an unexpected archive');
}
