import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BG_PATH = path.join(HERE, "background.js");
const NOT_NORMAL = "Tabs can only be moved to and from normal windows.";

function createChromeFake({ pipOnTop = true, groupFails = false } = {}) {
  const state = { nextTabId: 1000, nextGroupId: 100, tabs: new Map(), groups: new Map(), storage: {}, listeners: new Set() };
  const windows = [
    { id: 1, type: "normal", focused: false, alwaysOnTop: false },
    { id: 9, type: "normal", focused: true, alwaysOnTop: pipOnTop }
  ];
  const tabbed = (windowId) => windowId === 1;
  const chrome = {
    storage: {
      local: {
        async get(key) { return typeof key === "string" ? (key in state.storage ? { [key]: state.storage[key] } : {}) : { ...state.storage }; },
        async set(obj) { Object.assign(state.storage, obj); }
      }
    },
    windows: {
      async getAll() { return windows.map((w) => ({ ...w })); },
      async create() { throw new Error("no new windows in this test"); },
      onRemoved: { addListener() {} }
    },
    tabs: {
      async create({ windowId, url }) {
        const id = state.nextTabId++;
        const tab = { id, windowId: tabbed(windowId) ? windowId : 1, groupId: -1, url, status: "complete", active: false };
        state.tabs.set(id, tab);
        return { ...tab };
      },
      async get(tabId) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return { ...tab };
      },
      async query(filter = {}) {
        return [...state.tabs.values()].filter((t) => typeof filter.groupId !== "number" || t.groupId === filter.groupId).map((t) => ({ ...t }));
      },
      async remove(tabIds) {
        for (const id of [].concat(tabIds)) state.tabs.delete(id);
      },
      async group({ groupId, tabIds, createProperties }) {
        if (groupFails) throw new Error("grouping broke");
        let target = groupId;
        if (typeof target !== "number") {
          const windowId = createProperties?.windowId ?? windows.find((w) => w.focused).id;
          if (!tabbed(windowId)) throw new Error(NOT_NORMAL);
          target = state.nextGroupId++;
          state.groups.set(target, { id: target, windowId, title: "", collapsed: false });
        }
        for (const id of [].concat(tabIds)) state.tabs.get(id).groupId = target;
        return target;
      },
      onUpdated: { addListener(fn) { state.listeners.add(fn); }, removeListener(fn) { state.listeners.delete(fn); } }
    },
    tabGroups: {
      async get(groupId) {
        const g = state.groups.get(groupId);
        if (!g) throw new Error(`No group ${groupId}`);
        return { ...g };
      },
      async query() { return [...state.groups.values()].map((g) => ({ ...g })); },
      async update(groupId, patch) { Object.assign(state.groups.get(groupId) ?? {}, patch); return {}; },
      onRemoved: { addListener() {} }
    },
    debugger: { onEvent: { addListener() {} }, onDetach: { addListener() {} } },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onSuspend: { addListener() {} },
      onConnectExternal: { addListener() {} },
      onMessage: { addListener() {} }
    },
    alarms: { create() { return Promise.resolve(); }, clear() { return Promise.resolve(); }, onAlarm: { addListener() {} } },
    notifications: { create() {}, onClicked: { addListener() {} } }
  };
  return { chrome, state };
}

async function backendFor(chromeFake) {
  const bgSource = await readFile(BG_PATH, "utf8");
  const context = vm.createContext({ chrome: chromeFake, console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, TextEncoder, TextDecoder, structuredClone, crypto: globalThis.crypto, Date });
  vm.runInContext("chrome.runtime.connectNative = () => ({ onMessage: { addListener(){} }, onDisconnect: { addListener(){} }, postMessage(){}, disconnect(){} });", context);
  vm.runInContext(`${bgSource}\nglobalThis.BrowserBackend = BrowserBackend;`, context);
  const backend = new context.BrowserBackend();
  await backend.store.ready;
  return backend;
}

const session = { session_id: "sess-pip", turn_id: "turn-1" };

for (const pipOnTop of [true, false]) {
  const { chrome, state } = createChromeFake({ pipOnTop });
  const backend = await backendFor(chrome);
  const first = await backend.createTab({ ...session, url: "https://a.test/" });
  const second = await backend.createTab({ ...session, url: "https://b.test/" });
  assert.equal(state.tabs.get(first.id).windowId, 1, "agent tab lands in the normal window");
  assert.equal(state.tabs.get(second.id).groupId, state.tabs.get(first.id).groupId, "one group per session");
  assert.deepEqual([...state.groups.values()].map((g) => g.windowId), [1], "group is created in the tab's window, not the focused popup");
  assert.equal(state.listeners.size, 0);
}

{
  const { chrome, state } = createChromeFake({ groupFails: true });
  const backend = await backendFor(chrome);
  await assert.rejects(backend.createTab({ ...session, url: "https://a.test/", wait: true }), /grouping broke/);
  assert.equal(state.tabs.size, 0, "a tab that could not be grouped is closed, not left in the user's window");
  assert.equal(state.listeners.size, 0, "the load watcher is removed");
}

console.log("createTab window tests passed.");
