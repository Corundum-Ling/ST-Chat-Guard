import gzip
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


origin = sys.argv[1]
chat_a = "guard-browser-A"
chat_b = "guard-browser-B"
group_chat = "guard-browser-group"

fixture = Path(os.environ["ST_CHAT_GUARD_TEST_ROOT"]).resolve()
if not fixture.name.startswith("host-protected-") or not (fixture / "plugins/st-chat-guard/index.mjs").is_file():
    raise RuntimeError("Browser tests require an isolated protected host fixture")
settings_path = fixture / "data/default-user/settings.json"
settings = json.loads(settings_path.read_text(encoding="utf-8"))
settings["firstRun"] = False
settings_path.write_text(json.dumps(settings, ensure_ascii=False), encoding="utf-8")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page()
        page.set_default_timeout(15_000)
        page.context.route("**/*", lambda route: route.continue_()
                           if route.request.url.startswith(origin + "/") else route.abort())
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda msg: print("Browser error:", msg.text, flush=True) if msg.type == "error" else None)
        page.goto(origin + "/", wait_until="networkidle")
        page.wait_for_function("typeof window.SillyTavern?.getContext === 'function'")
        assert page.locator("#send_textarea").count() == 1, errors
        assert page.locator("#chat").count() == 1, errors

        try:
            page.wait_for_function("""() => {
                const ctx = SillyTavern.getContext();
                return ctx.eventSource.autoFireLastArgs.has(ctx.eventTypes.APP_READY);
            }""", timeout=25_000)
        except Exception:
            print("Browser startup errors:", errors, flush=True)
            raise
        avatar = page.evaluate("""async ([chatA, chatB]) => {
            const ctx = SillyTavern.getContext();
            const post = (path, body) => fetch(path, {
                method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify(body),
            });
            const created = await post('/api/characters/create', {
                ch_name: 'Chat Guard Browser Fixture', file_name: 'chat-guard-browser-fixture',
                first_mes: 'fixture greeting', fav: 'false',
            });
            if (!created.ok) throw Error('Could not create fixture character: ' + await created.text());
            const avatar = await created.text();
            for (const file of [chatA, chatB]) {
                const history = [{ chat_metadata: { integrity: file, script_injects: { legacy: { value: 'old', position: 1, depth: 0 } } } }];
                for (let i = 1; i <= 3; i++) history.push({ name: 'Fixture', is_user: false, is_system: false, mes: file + ' message ' + i });
                const saved = await post('/api/chats/save', { avatar_url: avatar, file_name: file, chat: history });
                if (!saved.ok) throw Error('Could not seed browser chat: ' + await saved.text());
            }
            await ctx.getCharacters();
            const newContext = SillyTavern.getContext();
            const id = newContext.characters.findIndex(character => character.avatar === avatar);
            if (id < 0) throw Error('Missing browser fixture card');
            await newContext.selectCharacterById(id);
            await SillyTavern.getContext().openCharacterChat(chatA);
            window.fixtureRead = async file => {
                const r = await post('/api/chats/get', { avatar_url: avatar, file_name: file });
                if (!r.ok) throw Error('Fixture read failed');
                return r.json();
            };
            return avatar;
        }""", [chat_a, chat_b])
        assert avatar == "chat-guard-browser-fixture.png", avatar
        page.wait_for_function("SillyTavern.getContext().chat.length === 3")
        before = page.evaluate("file => window.fixtureRead(file)", chat_a)

        pending = []
        writes = []

        def watch_save(route):
            request = route.request
            body = request.post_data_buffer
            if request.headers.get("content-encoding") == "gzip":
                body = gzip.decompress(body)
            writes.append(json.loads(body))
            route.continue_()

        page.route("**/api/chats/save", watch_save)

        def hold_a(route):
            request = route.request
            if request.headers.get("x-st-chat-guard") == "1" and request.post_data_json.get("file_name") == chat_a:
                pending.append((route, route.fetch()))
            else:
                route.continue_()

        def take_held(held):
            deadline = time.monotonic() + 10
            while not held and time.monotonic() < deadline:
                page.wait_for_timeout(25)
            assert len(held) == 1, held
            return held.pop()

        page.route("**/api/chats/get", hold_a)
        page.evaluate("() => { window.pendingLoad = SillyTavern.getContext().reloadCurrentChat(); }")
        page.wait_for_function("SillyTavern.getContext().chat.length === 0")
        page.evaluate("""async () => {
            const ctx = SillyTavern.getContext();
            document.querySelector('#send_textarea').value = 'unsent fixture draft';
            await (await import('/script.js')).sendTextareaMessage();
            await ctx.saveMetadata();
            await ctx.executeSlashCommandsWithOptions('/inject id=legacy position=chat depth=0');
        }""")
        assert not writes, writes
        assert page.locator("#send_textarea").input_value() == "unsent fixture draft"
        assert page.evaluate("file => window.fixtureRead(file)", chat_a) == before
        request, captured = take_held(pending)
        with page.expect_response(lambda res: urlsplit(res.url).path == "/api/chats/save") as save:
            request.fulfill(response=captured)
            page.evaluate("() => window.pendingLoad")
        assert save.value.ok
        page.wait_for_function("SillyTavern.getContext().chat.length === 3")
        after = page.evaluate("file => window.fixtureRead(file)", chat_a)
        assert [row["mes"] for row in after[1:]] == [row["mes"] for row in before[1:]]
        assert "legacy" not in after[0]["chat_metadata"].get("script_injects", {})
        assert len(writes) == 1, writes

        page.evaluate("() => { window.failingLoad = SillyTavern.getContext().reloadCurrentChat(); }")
        page.wait_for_function("SillyTavern.getContext().chat.length === 0")
        request, _captured = take_held(pending)
        request.fulfill(status=503, json={"error": "fixture read failure"})
        page.evaluate("() => window.failingLoad")
        page.evaluate("() => SillyTavern.getContext().saveChat()")
        assert len(writes) == 1 and page.evaluate("file => window.fixtureRead(file)", chat_a) == after

        page.evaluate("file => { window.staleLoad = SillyTavern.getContext().openCharacterChat(file); }", chat_a)
        page.wait_for_function("SillyTavern.getContext().chat.length === 0")
        page.evaluate("file => { return SillyTavern.getContext().openCharacterChat(file); }", chat_b)
        request, captured = take_held(pending)
        request.fulfill(response=captured)
        page.evaluate("() => window.staleLoad")
        assert page.evaluate("SillyTavern.getContext().chat[0].mes") == chat_b + " message 1"

        page.evaluate("""async () => {
            const native = await import('/script.js');
            await native.sendMessageAsUser('normal append after loading', '');
            await native.deleteMessage(3);
            await SillyTavern.getContext().saveChat();
        }""")
        rows = page.evaluate("file => window.fixtureRead(file)", chat_b)
        assert [row["mes"] for row in rows[1:]] == [chat_b + " message " + str(i) for i in range(1, 4)], rows
        assert all(request["file_name"] == chat_b for request in writes[1:]), writes
        branch = page.evaluate("async () => (await import('/scripts/bookmarks.js')).createBranch(1)")
        assert branch
        branch_rows = page.evaluate("file => window.fixtureRead(file)", branch)
        assert [row["mes"] for row in branch_rows[1:]] == [chat_b + " message 1", chat_b + " message 2"]

        page.evaluate("""async ([avatar, file]) => {
            const ctx = SillyTavern.getContext();
            const group = await import('/scripts/group-chats.js');
            const post = (path, body) => fetch(path, {
                method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify(body),
            });
            const created = await post('/api/groups/create', { name: 'Guard Fixture Group', members: [avatar], chat_id: file, chats: [file] });
            if (!created.ok) throw Error('Could not create fixture group');
            const metadata = await created.json();
            const rows = [{ chat_metadata: { integrity: 'fixture-group', script_injects: { legacy: { value: 'old', position: 1, depth: 0 } } } },
                { name: 'Fixture', is_user: false, is_system: false, mes: 'group message' }];
            const saved = await post('/api/chats/group/save', { id: file, chat: rows });
            if (!saved.ok) throw Error('Could not seed group history');
            await group.getGroups();
            await group.openGroupById(metadata.id);
            window.readGroupFixture = async () => {
                const result = await post('/api/chats/group/get', { id: file });
                if (!result.ok) throw Error('Group read failed');
                return result.json();
            };
        }""", [avatar, group_chat])
        assert page.evaluate("SillyTavern.getContext().chat[0].mes") == "group message"
        group_pending = []
        group_writes = []

        def hold_group(route):
            if route.request.headers.get("x-st-chat-guard") == "1":
                group_pending.append((route, route.fetch()))
            else:
                route.continue_()

        def watch_group_save(route):
            group_writes.append(route.request.url)
            route.continue_()

        page.route("**/api/chats/group/get", hold_group)
        page.route("**/api/chats/group/save", watch_group_save)
        page.evaluate("() => { window.groupReload = SillyTavern.getContext().reloadCurrentChat(); }")
        request, captured = take_held(group_pending)
        page.evaluate("""async () => {
            const ctx = SillyTavern.getContext();
            await ctx.saveChat();
            await ctx.executeSlashCommandsWithOptions('/inject id=legacy position=chat depth=0');
        }""")
        assert not group_writes
        with page.expect_response(lambda res: urlsplit(res.url).path == "/api/chats/group/save") as save:
            request.fulfill(response=captured)
            page.evaluate("() => window.groupReload")
        assert save.value.ok
        rows = page.evaluate("window.readGroupFixture()")
        assert "legacy" not in rows[0]["chat_metadata"].get("script_injects", {})
        assert [row["mes"] for row in rows[1:]] == ["group message"]
        assert not errors, errors
        print("Browser passed: character and group slow reload, draft, delayed /inject, failed read, stale response, normal append, delete and branch")
    finally:
        browser.close()
