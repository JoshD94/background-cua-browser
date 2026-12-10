import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const BG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "background.js");

function fakeChrome() {
  const state = { nextTabId: 1000, nextGroupId: 100, tabs: new Map(), groups: new Map(), storage: {}, cancelled: [], erased: [], suggested: [], sent: [], determining: null, fetched: [] };
  const prune = () => { for (const [id] of state.groups) if (![...state.tabs.values()].some((t) => t.groupId === id)) state.groups.delete(id); };
  const listener = { addListener() {}, removeListener() {} };
  const chrome = {
    storage: { local: { async get(key) { return key in state.storage ? { [key]: state.storage[key] } : {}; }, async set(obj) { Object.assign(state.storage, obj); } } },
    tabs: {
      async get(id) { const t = state.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}.`); return { ...t }; },
      async query(filter = {}) { return [...state.tabs.values()].filter((t) => typeof filter.groupId !== "number" || t.groupId === filter.groupId).map((t) => ({ ...t })); },
      async create({ windowId, url }) { const id = state.nextTabId++; state.tabs.set(id, { id, windowId, groupId: -1, url, status: "complete" }); return { ...state.tabs.get(id) }; },
      async remove(id) { state.tabs.delete(id); prune(); },
      async update(id, patch = {}) { Object.assign(state.tabs.get(id), patch, patch?.url ? { status: "loading" } : {}); return { ...state.tabs.get(id) }; },
      async group({ groupId, tabIds, createProperties }) {
        let gid = groupId;
        if (typeof gid !== "number") { gid = state.nextGroupId++; state.groups.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1 }); }
        for (const id of [].concat(tabIds)) state.tabs.get(id).groupId = gid;
        prune();
        return gid;
      },
      async ungroup(id) { state.tabs.get(id).groupId = -1; prune(); },
      onUpdated: listener
    },
    tabGroups: {
      async get(id) { const g = state.groups.get(id); if (!g) throw new Error(`No group ${id}`); return { ...g }; },
      async update(id, patch) { Object.assign(state.groups.get(id) ?? {}, patch); return {}; },
      async query() { return []; }
    },
    windows: { async getAll() { return [{ id: 1, focused: true, type: "normal" }]; }, onRemoved: listener },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(target, method, params) { state.sent.push({ tabId: target.tabId, method, params }); return {}; },
      onEvent: listener,
      onDetach: listener
    },
    downloads: {
      onDeterminingFilename: { addListener(fn) { state.determining = fn; } },
      async cancel(id) { state.cancelled.push(id); },
      async erase({ id }) { state.erased.push(id); return [id]; }
    },
    runtime: { id: "ext", onInstalled: listener, onMessage: listener, connectNative: () => ({ onMessage: listener, onDisconnect: listener, postMessage() {} }) },
    alarms: { create: () => Promise.resolve(), onAlarm: listener }
  };
  return { chrome, state };
}

async function backend({ fetchImpl } = {}) {
  const { chrome, state } = fakeChrome();
  const fetch = fetchImpl ?? (async () => { throw new Error("no fetch"); });
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, crypto: globalThis.crypto, Date, AbortController, fetch, btoa, Uint8Array, Promise });
  vm.runInContext(`${await readFile(BG_PATH, "utf8")}\nglobalThis.BrowserBackend = BrowserBackend;`, context);
  const b = new context.BrowserBackend();
  await b.store.ready;
  return { b, state };
}

const call = (sessionId, extra = {}) => ({ session_id: sessionId, turn_id: "t", ...extra });
const userTab = (state, extra = {}) => {
  const id = state.nextTabId++;
  state.tabs.set(id, { id, windowId: 1, groupId: -1, url: "https://docs.google.com/document/d/user/edit", status: "complete", active: true, ...extra });
  return id;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("claiming a user's tab never moves it into the agent group, and finalize leaves it where it was", async () => {
  const { b, state } = await backend();
  const mine = await b.createTab(call("cua-1"));
  const tabId = userTab(state);
  await b.claimUserTab(call("cua-1", { tabId }));
  assert.equal(state.tabs.get(tabId).groupId, -1);
  assert.deepEqual([...(await b.getTabs(call("cua-1"))).map((t) => t.id)].sort(), [mine.id, tabId].sort());
  assert.equal((await b.getUserTabs(call("cua-1"))).find((t) => t.id === tabId).sessionId, "cua-1");
  await b.executeCdp(call("cua-1", { target: { tabId: mine.id }, method: "Runtime.evaluate" })).catch(() => {});
  await b.finalizeTabs(call("cua-1", { keep: [] }));
  assert.equal(state.tabs.has(tabId), true);
  assert.equal(state.tabs.get(tabId).groupId, -1);
  assert.equal(state.tabs.has(mine.id), false);
  await assert.rejects(b.attach(call("cua-1", { tabId })), /is not part of browser session/);
});

test("another session cannot take a claimed user tab unless it names the dead owner", async () => {
  const { b, state } = await backend();
  const tabId = userTab(state);
  await b.claimUserTab(call("cua-1", { tabId }));
  await assert.rejects(b.claimUserTab(call("cua-2", { tabId })), /already part of browser session cua-1/);
  await b.claimUserTab(call("cua-2", { tabId, takeOver: "cua-1" }));
  assert.equal(state.tabs.get(tabId).groupId, -1);
  assert.deepEqual([...(await b.getTabs(call("cua-2"))).map((t) => t.id)], [tabId]);
  assert.equal((await b.getTabs(call("cua-1"))).length, 0);
});

test("a user tab left inside a dead session's agent group is ungrouped when taken over", async () => {
  const { b, state } = await backend();
  await b.createTab(call("cua-old"));
  const tabId = userTab(state);
  await b.ensureSessionGroup("cua-old", tabId, "user");
  assert.notEqual(state.tabs.get(tabId).groupId, -1);
  await b.claimUserTab(call("cua-new", { tabId, takeOver: "cua-old" }));
  assert.equal(state.tabs.get(tabId).groupId, -1);
});

test("a download started by an agent tab is cancelled before any save dialog and reported to navigate", async () => {
  const { b, state } = await backend();
  const tab = await b.createTab(call("cua-1"));
  const url = "https://docs.google.com/document/d/abc/export?format=txt";
  const going = b.navigate(call("cua-1", { tabId: tab.id, url, timeoutMs: 2000 }));
  await settle();
  let suggested = false;
  state.determining({ id: 7, url, finalUrl: "https://doc-0.googleusercontent.com/x", filename: "Scratch.txt", referrer: "" }, () => { suggested = true; });
  const result = await going;
  assert.deepEqual(state.cancelled, [7]);
  assert.deepEqual(state.erased, [7]);
  assert.equal(suggested, false);
  assert.equal(result.download.filename, "Scratch.txt");
  assert.equal(result.download.url, url);
});

test("a user's own download passes through untouched", async () => {
  const { b, state } = await backend();
  await b.createTab(call("cua-1", { url: "https://example.com/agent" }));
  userTab(state, { url: "https://example.com/user" });
  let suggested = 0;
  state.determining({ id: 8, url: "https://example.com/file.zip", referrer: "https://example.com/user" }, () => { suggested++; });
  state.determining({ id: 9, url: "https://example.com/other.zip", referrer: "" }, () => { suggested++; });
  await settle();
  assert.equal(suggested, 2);
  assert.deepEqual(state.cancelled, []);
});

test("a download from a page only an agent tab shows is blocked; one the user also shows is not", async () => {
  const { b, state } = await backend();
  const tab = await b.createTab(call("cua-1"));
  state.tabs.get(tab.id).url = "https://docs.google.com/document/d/agent/edit";
  userTab(state, { url: "https://docs.google.com/document/d/shared/edit" });
  const shared = await b.createTab(call("cua-1"));
  state.tabs.get(shared.id).url = "https://docs.google.com/document/d/shared/edit";
  let suggested = 0;
  state.determining({ id: 10, url: "https://x.test/a.docx", referrer: "https://docs.google.com/document/d/agent/edit" }, () => { suggested++; });
  state.determining({ id: 11, url: "https://x.test/b.docx", referrer: "https://docs.google.com/document/d/shared/edit" }, () => { suggested++; });
  await settle();
  assert.deepEqual(state.cancelled, [10]);
  assert.equal(suggested, 1);
});

test("an origin-only referrer counts as the agent's when no user tab is on that site; a stale agent id outside the group does not", async () => {
  const { b, state } = await backend();
  const tab = await b.createTab(call("cua-1"));
  state.tabs.get(tab.id).url = "https://agent-only.test/page/a";
  userTab(state, { url: "https://user-site.test/page" });
  let suggested = 0;
  state.determining({ id: 20, url: "https://cdn.test/x.zip", referrer: "https://agent-only.test/" }, () => { suggested++; });
  await settle();
  assert.deepEqual(state.cancelled, [20]);
  const reused = userTab(state, { url: "https://user-site.test/other" });
  (await b.store.getSession("cua-old")).tabOrigins[String(reused)] = "agent";
  state.determining({ id: 21, url: "https://cdn.test/y.zip", referrer: "https://user-site.test/other" }, () => { suggested++; });
  await settle();
  assert.deepEqual(state.cancelled, [20]);
  assert.equal(suggested, 1);
});

test("fetchResource returns the bytes, type and file name without a browser download", async () => {
  const body = new TextEncoder().encode("Heading one\r\nLine, with: punctuation (x)");
  const { b } = await backend({
    fetchImpl: async (url, init) => {
      assert.equal(init.credentials, "include");
      return {
        url: "https://doc-0.googleusercontent.com/final",
        status: 200,
        ok: true,
        headers: { get: (name) => ({ "content-type": "text/plain", "content-disposition": "attachment; filename=\"x.txt\"; filename*=UTF-8''Scratch%20doc.txt", "content-length": String(body.length) })[name] ?? null },
        arrayBuffer: async () => body.buffer
      };
    }
  });
  const result = await b.fetchResource(call("cua-1", { url: "https://docs.google.com/document/d/abc/export?format=txt" }));
  assert.equal(result.filename, "Scratch doc.txt");
  assert.equal(result.size, body.length);
  assert.equal(Buffer.from(result.base64, "base64").toString("utf8"), "Heading one\r\nLine, with: punctuation (x)");
  await assert.rejects(b.fetchResource(call("cua-1", { url: "https://x.test/", maxBytes: 4 })), /over the 4 byte limit/);
});

test("cdpBatch sends input events in order to an attached session tab only", async () => {
  const { b, state } = await backend();
  const tab = await b.createTab(call("cua-1"));
  const commands = [
    { method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "a", text: "a" } },
    { method: "Input.dispatchKeyEvent", params: { type: "keyUp", key: "a" } }
  ];
  await assert.rejects(b.cdpBatch(call("cua-1", { tabId: tab.id, commands })), /Debugger unattached/);
  await b.attach(call("cua-1", { tabId: tab.id }));
  const result = await b.cdpBatch(call("cua-1", { tabId: tab.id, commands }));
  assert.equal(result.count, 2);
  assert.deepEqual(state.sent.map((s) => s.params.type), ["keyDown", "keyUp"]);
  const other = userTab(state);
  await assert.rejects(b.cdpBatch(call("cua-1", { tabId: other, commands })), /is not part of browser session/);
});
