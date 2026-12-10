import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const BG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "background.js");

function fakeChrome() {
  const state = { nextTabId: 1000, nextGroupId: 100, tabs: new Map(), groups: new Map(), storage: {}, busy: 0, failRemove: new Set() };
  const prune = () => { for (const [id] of state.groups) if (![...state.tabs.values()].some((t) => t.groupId === id)) state.groups.delete(id); };
  const listener = { addListener() {}, removeListener() {} };
  const chrome = {
    storage: { local: { async get(key) { return key in state.storage ? { [key]: state.storage[key] } : {}; }, async set(obj) { Object.assign(state.storage, obj); } } },
    tabs: {
      async get(id) { const t = state.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}.`); return { ...t }; },
      async query(filter = {}) { return [...state.tabs.values()].filter((t) => typeof filter.groupId !== "number" || t.groupId === filter.groupId).map((t) => ({ ...t })); },
      async create({ windowId, url }) { const id = state.nextTabId++; state.tabs.set(id, { id, windowId, groupId: -1, url, status: "complete" }); return { ...state.tabs.get(id) }; },
      async remove(id) { if (state.failRemove.has(id)) throw new Error(`No tab with id: ${id}.`); state.tabs.delete(id); prune(); },
      async group({ groupId, tabIds, createProperties }) {
        if (state.busy > 0) { state.busy--; throw new Error("Tabs cannot be edited right now (user may be dragging a tab)."); }
        const ids = [].concat(tabIds);
        let gid = groupId;
        if (typeof gid !== "number") { gid = state.nextGroupId++; state.groups.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1 }); }
        for (const id of ids) state.tabs.get(id).groupId = gid;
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
    debugger: { async attach() {}, async detach() {}, onEvent: listener, onDetach: listener },
    runtime: { onInstalled: listener, onMessage: listener, connectNative: () => ({ onMessage: listener, onDisconnect: listener, postMessage() {} }) },
    alarms: { create: () => Promise.resolve(), onAlarm: listener }
  };
  return { chrome, state };
}

async function backend() {
  const { chrome, state } = fakeChrome();
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, crypto: globalThis.crypto, Date });
  vm.runInContext(`${await readFile(BG_PATH, "utf8")}\nglobalThis.BrowserBackend = BrowserBackend;`, context);
  const b = new context.BrowserBackend();
  await b.store.ready;
  return { b, state };
}

const call = (sessionId, extra = {}) => ({ session_id: sessionId, turn_id: "t", ...extra });

test("a tab held by a dead session is taken over only when the caller names that session", async () => {
  const { b, state } = await backend();
  const tab = await b.createTab(call("cua-1"));
  await assert.rejects(b.claimUserTab(call("cua-2", { tabId: tab.id })), /already part of browser session cua-1/);
  await assert.rejects(b.claimUserTab(call("cua-2", { tabId: tab.id, takeOver: "cua-9" })), /already part of browser session cua-1/);
  await b.claimUserTab(call("cua-2", { tabId: tab.id, takeOver: "cua-1" }));
  assert.deepEqual([...(await b.getTabs(call("cua-2"))).map((t) => t.id)], [tab.id]);
  assert.deepEqual([...(await b.getTabs(call("cua-1")))], []);
  await b.finalizeTabs(call("cua-2", { keep: [] }));
  assert.equal(state.tabs.has(tab.id), false, "an agent tab taken over is still an agent tab and closes at finalize");
});

test("finalize closes every other tab when one is already gone, and createTab waits out a tab drag", async () => {
  const { b, state } = await backend();
  state.busy = 2;
  const first = await b.createTab(call("cua-1"));
  const second = await b.createTab(call("cua-1"));
  assert.equal(state.busy, 0);
  state.failRemove.add(first.id);
  await b.finalizeTabs(call("cua-1", { keep: [] }));
  assert.equal(state.tabs.has(second.id), false);
});
