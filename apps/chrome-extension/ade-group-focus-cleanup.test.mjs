import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const BG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "background.js");

function createRichChromeFake({ windows = [{ id: 1, focused: true, type: "normal", alwaysOnTop: false, state: "normal" }], groupDelayMs = 0 } = {}) {
  const state = {
    nextTabId: 1000,
    nextGroupId: 100,
    tabs: new Map(),
    groups: new Map(),
    storage: {},
    attached: new Set(),
    createdOrder: [],
    updateCalls: [],
    groupUpdateCalls: [],
    windowCreateCalls: 0,
    onActivated: [],
    onCreated: [],
    onRemoved: [],
    onUpdated: []
  };

  const prune = () => {
    for (const [id] of state.groups) {
      if (![...state.tabs.values()].some((t) => t.groupId === id)) state.groups.delete(id);
    }
  };

  const chrome = {
    storage: {
      local: {
        async get(key) {
          if (typeof key === "string") return key in state.storage ? { [key]: state.storage[key] } : {};
          return { ...state.storage };
        },
        async set(obj) {
          Object.assign(state.storage, obj);
        }
      }
    },
    windows: {
      async getAll() {
        return windows.map((w) => ({ ...w }));
      },
      async create() {
        state.windowCreateCalls += 1;
        throw new Error("windows.create must not be called");
      },
      onRemoved: { addListener() {} }
    },
    tabs: {
      async create({ windowId, url, active }) {
        const id = state.nextTabId++;
        const tab = { id, windowId, groupId: -1, url: url ?? "about:blank", status: "complete", active: Boolean(active) };
        state.tabs.set(id, tab);
        state.createdOrder.push({ id, url: tab.url, active: tab.active });
        return { ...tab };
      },
      async get(id) {
        const t = state.tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        return { ...t };
      },
      async query(filter = {}) {
        return [...state.tabs.values()]
          .filter((t) => typeof filter.groupId !== "number" || t.groupId === filter.groupId)
          .filter((t) => typeof filter.active !== "boolean" || t.active === filter.active)
          .map((t) => ({ ...t }));
      },
      async update(id, patch = {}) {
        const t = state.tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        state.updateCalls.push({ id, patch: { ...patch }, groupIdAtCall: t.groupId });
        if (patch.active === true) {
          for (const other of state.tabs.values()) {
            if (other.windowId === t.windowId) other.active = other.id === id;
          }
        }
        Object.assign(t, patch);
        return { ...t };
      },
      async remove(ids) {
        for (const id of [].concat(ids)) {
          const tab = state.tabs.get(id);
          state.tabs.delete(id);
          state.attached.delete(id);
          prune();
          if (tab) {
            for (const fn of state.onRemoved) fn(id, { windowId: tab.windowId, isWindowClosing: false });
          }
        }
      },
      async group({ groupId, tabIds, createProperties }) {
        if (groupDelayMs > 0) await new Promise((r) => setTimeout(r, groupDelayMs));
        const ids = [].concat(tabIds);
        let gid = groupId;
        if (typeof gid !== "number") {
          gid = state.nextGroupId++;
          const windowId = createProperties?.windowId ?? state.tabs.get(ids[0])?.windowId ?? 1;
          state.groups.set(gid, { id: gid, windowId, title: "", color: "grey", collapsed: false });
        }
        for (const id of ids) {
          const t = state.tabs.get(id);
          if (t) t.groupId = gid;
        }
        prune();
        return gid;
      },
      async ungroup(ids) {
        for (const id of [].concat(ids)) {
          const t = state.tabs.get(id);
          if (t) t.groupId = -1;
        }
        prune();
      },
      onActivated: { addListener(fn) { state.onActivated.push(fn); } },
      onCreated: { addListener(fn) { state.onCreated.push(fn); } },
      onRemoved: { addListener(fn) { state.onRemoved.push(fn); } },
      onUpdated: { addListener(fn) { state.onUpdated.push(fn); }, removeListener(fn) { state.onUpdated = state.onUpdated.filter((x) => x !== fn); } }
    },
    tabGroups: {
      async get(id) {
        const g = state.groups.get(id);
        if (!g) throw new Error(`No group ${id}`);
        return { ...g };
      },
      async query(filter = {}) {
        return [...state.groups.values()]
          .filter((g) => (typeof filter.windowId !== "number" || g.windowId === filter.windowId) && (typeof filter.title !== "string" || g.title === filter.title))
          .map((g) => ({ ...g }));
      },
      async update(id, patch) {
        const g = state.groups.get(id);
        if (!g) throw new Error(`No group ${id}`);
        state.groupUpdateCalls.push({ id, patch: { ...patch } });
        Object.assign(g, patch);
        return { ...g };
      }
    },
    debugger: {
      async attach({ tabId }) { state.attached.add(tabId); },
      async detach({ tabId }) { state.attached.delete(tabId); },
      async sendCommand() { return {}; },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} }
    },
    downloads: { onDeterminingFilename: { addListener() {} } },
    runtime: { id: "ext", onInstalled: { addListener() {} }, onMessage: { addListener() {} }, connectNative: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }) },
    alarms: { create: () => Promise.resolve(), onAlarm: { addListener() {} } }
  };

  return { chrome, state };
}

async function boot(options = {}) {
  const { chrome, state } = createRichChromeFake(options);
  const bgSource = await readFile(BG_PATH, "utf8");
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, crypto: globalThis.crypto, Date });
  vm.runInContext(`${bgSource}\nglobalThis.BrowserBackend = BrowserBackend;`, context);
  const backend = new context.BrowserBackend();
  await backend.store.ready;
  await new Promise((r) => setTimeout(r, 15));
  return { backend, state, chrome };
}

const call = (sessionId, extra = {}) => ({ session_id: sessionId, turn_id: "t1", ...extra });

test("concurrent sessions racing on createTab share strictly one collapsed ADE group and never navigate before grouping", async () => {
  const { backend, state } = await boot({ groupDelayMs: 15 });
  const tabs = await Promise.all([
    backend.createTab(call("cua-1", { url: "https://one.test/" })),
    backend.createTab(call("cua-2", { url: "https://two.test/" })),
    backend.createTab(call("cua-3", { url: "https://three.test/" })),
    backend.createTab(call("cua-4", { url: "https://four.test/" }))
  ]);
  const groups = [...state.groups.values()];
  assert.equal(groups.length, 1, `expected strictly 1 group, got ${groups.length}`);
  assert.equal(groups[0].title, "ADE");
  assert.equal(groups[0].collapsed, true);
  for (const tab of tabs) {
    assert.equal(state.tabs.get(tab.id).groupId, groups[0].id);
  }
  for (const created of state.createdOrder) {
    assert.equal(created.url, "about:blank");
    assert.equal(created.active, false);
  }
  for (const upd of state.updateCalls) {
    assert.equal(upd.groupIdAtCall, groups[0].id, "URL navigation must happen after grouping into ADE");
  }
  assert.deepEqual([...(await backend.getTabs(call("cua-1"))).map((t) => t.id)], [tabs[0].id]);
  assert.deepEqual([...(await backend.getTabs(call("cua-2"))).map((t) => t.id)], [tabs[1].id]);
  await backend.finalizeTabs(call("cua-1", { keep: [] }));
  assert.equal(state.tabs.has(tabs[0].id), false);
  assert.equal(state.tabs.has(tabs[1].id), true);
  assert.equal(state.groups.size, 1);
});

test("deliverables stay inside the single ADE group expanded, and closing the last deliverable re-collapses ADE", async () => {
  const { backend, state, chrome } = await boot();
  const a = await backend.createTab(call("cua-1", { url: "https://deliver.test/" }));
  const b = await backend.createTab(call("cua-2", { url: "https://bg.test/" }));
  const gid = state.tabs.get(a.id).groupId;
  assert.equal(state.groups.get(gid).collapsed, true);

  await backend.finalizeTabs(call("cua-1", { keep: [{ tabId: a.id, status: "deliverable" }] }));
  assert.equal(state.groups.size, 1, "deliverable must stay in ADE, not create a second group");
  assert.equal(state.groups.get(gid).title, "ADE");
  assert.equal(state.groups.get(gid).collapsed, false);
  assert.equal(state.tabs.get(a.id).groupId, gid);
  assert.equal(state.tabs.get(b.id).groupId, gid);

  await chrome.tabs.remove(a.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(state.groups.get(gid).collapsed, true, "ADE should re-collapse once no deliverables remain");
});

test("startup consolidation merges legacy Task - OBU and Open Browser Use groups into one ADE group and sweeps dead orphans", async () => {
  const { chrome, state } = createRichChromeFake();
  state.groups.set(10, { id: 10, windowId: 1, title: "✅ Open Browser Use", color: "green", collapsed: false });
  state.groups.set(11, { id: 11, windowId: 1, title: "Task - OBU", color: "blue", collapsed: true });
  state.groups.set(12, { id: 12, windowId: 1, title: "Task - OBU", color: "blue", collapsed: true });
  state.groups.set(13, { id: 13, windowId: 1, title: "Main", color: "grey", collapsed: false });
  state.tabs.set(501, { id: 501, windowId: 1, groupId: 10, url: "https://keep.test/", active: false });
  state.tabs.set(502, { id: 502, windowId: 1, groupId: 11, url: "https://dead1.test/", active: false });
  state.tabs.set(503, { id: 503, windowId: 1, groupId: 12, url: "https://dead2.test/", active: false });
  state.tabs.set(504, { id: 504, windowId: 1, groupId: 13, url: "https://gmail.test/", active: true });

  const bgSource = await readFile(BG_PATH, "utf8");
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, crypto: globalThis.crypto, Date });
  vm.runInContext(`${bgSource}\nglobalThis.BrowserBackend = BrowserBackend;`, context);
  const backend = new context.BrowserBackend();
  await backend.store.ready;
  await backend.consolidateManagedGroups();

  const titles = [...state.groups.values()].map((g) => g.title).sort();
  assert.deepEqual(titles, ["ADE", "Main"]);
  const ade = [...state.groups.values()].find((g) => g.title === "ADE");
  assert.equal(state.tabs.get(501).groupId, ade.id);
  assert.equal(state.tabs.get(502).groupId, ade.id);
  assert.equal(state.tabs.get(503).groupId, ade.id);
  assert.equal(state.tabs.get(504).groupId, 13);

  const swept = await backend.sweepOrphans({ now: Date.now() + 180_000 });
  assert.equal(swept.closed, 2);
  assert.equal(state.tabs.has(501), true, "migrated deliverable tab must never be swept");
  assert.equal(state.tabs.has(502), false);
  assert.equal(state.tabs.has(503), false);
  assert.equal(state.tabs.has(504), true, "user Main group tab must never be touched");
});

test("focus-steal guards refuse Page.bringToFront, Target.activateTarget, and creating a new Brave window", async () => {
  const { backend } = await boot();
  const tab = await backend.createTab(call("cua-1", { url: "https://a.test/" }));
  await backend.attach(call("cua-1", { tabId: tab.id }));
  await assert.rejects(
    backend.executeCdp(call("cua-1", { target: { tabId: tab.id }, method: "Page.bringToFront" })),
    /Refused: Page\.bringToFront steals Brave window focus/
  );
  await assert.rejects(
    backend.executeCdp(call("cua-1", { target: { tabId: tab.id }, method: "Target.activateTarget" })),
    /Refused: Target\.activateTarget steals Brave window focus/
  );
  await assert.rejects(
    backend.cdpBatch(call("cua-1", { tabId: tab.id, commands: [{ method: "Page.bringToFront" }] })),
    /Refused: Page\.bringToFront steals Brave window focus/
  );

  const empty = await boot({ windows: [] });
  await assert.rejects(empty.backend.createTab(call("cua-1", { url: "https://a.test/" })), /no open normal window/);
  assert.equal(empty.state.windowCreateCalls, 0);
});

test("popup spawned from an inactive agent tab is captured into ADE, keeps ADE collapsed, and restores the user's active tab even when onActivated fires immediately", async () => {
  const { backend, state } = await boot();
  state.tabs.set(700, { id: 700, windowId: 1, groupId: -1, url: "https://gmail.test/", active: true });
  await backend.seedActiveTabs();

  const agentTab = await backend.createTab(call("cua-1", { url: "https://app.test/" }));
  const popup = { id: 701, windowId: 1, groupId: -1, url: "https://popup.test/", active: true, openerTabId: agentTab.id };
  state.tabs.get(700).active = false;
  state.tabs.set(701, popup);
  for (const fn of state.onCreated) fn({ ...popup });
  for (const fn of state.onActivated) fn({ tabId: 701, windowId: 1 });
  await new Promise((r) => setTimeout(r, 25));

  const ade = [...state.groups.values()].find((g) => g.title === "ADE");
  assert.equal(state.tabs.get(701).groupId, ade.id, "popup must be captured into ADE");
  assert.equal(state.tabs.get(700).active, true, "user's active tab must be restored");
  assert.equal(state.tabs.get(701).active, false);
  assert.equal(ade.collapsed, true, "ADE group must remain collapsed after restoring user tab");
  await backend.finalizeTabs(call("cua-1", { keep: [] }));
  assert.equal(state.tabs.has(701), false, "captured popup closes on session finalize");
});

test("cleanupSession refuses to close tabs when session is still in connectedSessions", async () => {
  const { backend, state } = await boot();
  const tab = await backend.createTab(call("cua-live", { url: "https://live.test/" }));
  await backend.activeSessions({ session_ids: ["cua-live"] });
  const closed = await backend.cleanupSession("cua-live");
  assert.equal(closed, 0);
  assert.equal(state.tabs.has(tab.id), true);
});

test("sole legacy deliverable group preserves deliverable flag when adopted by ensureAdeGroup", async () => {
  const { backend, state } = await boot();
  state.groups.set(70, { id: 70, windowId: 1, title: "✅ Open Browser Use", color: "green", collapsed: false });
  state.tabs.set(701, { id: 701, windowId: 1, groupId: 70, url: "https://deliver.test/", active: false });
  const tab = await backend.createTab(call("cua-1", { url: "https://work.test/" }));
  assert.equal(state.tabs.get(tab.id).groupId, 70);
  assert.equal(state.groups.get(70).title, "ADE");
  assert.equal(backend.store.isDeliverable(701), true);
});

test("sessionDisconnected cleans up non-deliverable agent tabs after grace and respects reconnects and other sessions", async () => {
  const { backend, state } = await boot();
  const deadTab = await backend.createTab(call("cua-dead", { url: "https://dead.test/" }));
  const delivTab = await backend.createTab(call("cua-dead", { url: "https://deliver.test/" }));
  const aliveTab = await backend.createTab(call("cua-alive", { url: "https://alive.test/" }));
  const reconnectTab = await backend.createTab(call("cua-reconn", { url: "https://reconn.test/" }));
  await backend.moveToDeliverables([delivTab.id]);

  await backend.sessionDisconnected({ session_id: "cua-dead", graceMs: 25 });
  await backend.sessionDisconnected({ session_id: "cua-reconn", graceMs: 40 });
  await backend.getTabs(call("cua-reconn"));

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(state.tabs.has(deadTab.id), false, "disconnected session's agent tab must close");
  assert.equal(state.tabs.has(delivTab.id), true, "deliverable tab must survive session disconnect");
  assert.equal(state.tabs.has(aliveTab.id), true, "other session's tab must stay open");
  assert.equal(state.tabs.has(reconnectTab.id), true, "reconnected session cancels disconnect cleanup");
});

test("claimed user tabs outside ADE stay in the user's group across takeover, deliverable finalize, and disconnect", async () => {
  const { backend, state } = await boot();
  state.groups.set(88, { id: 88, windowId: 1, title: "Main", color: "grey", collapsed: false });
  state.tabs.set(801, { id: 801, windowId: 1, groupId: 88, url: "https://mail.google.com/", active: true });
  state.tabs.set(802, { id: 802, windowId: 1, groupId: -1, url: "https://docs.google.com/", active: false });

  await backend.claimUserTab(call("cua-1", { tabId: 801 }));
  assert.equal(state.tabs.get(801).groupId, 88, "claiming a user tab must keep it in Main");

  await backend.claimUserTab(call("cua-2", { tabId: 801, takeOver: "cua-1" }));
  assert.equal(state.tabs.get(801).groupId, 88, "taking over a user tab must never ungroup it from Main");

  await backend.finalizeTabs(call("cua-2", { keep: [{ tabId: 801, status: "deliverable" }] }));
  assert.equal(state.tabs.has(801), true, "user tab must never close on finalize");
  assert.equal(state.tabs.get(801).groupId, 88, "deliverable finalize on a user tab must keep it in Main, not move to ADE");

  await backend.claimUserTab(call("cua-3", { tabId: 801 }));
  await backend.claimUserTab(call("cua-3", { tabId: 802 }));
  const agentTab = await backend.createTab(call("cua-3", { url: "https://agent.test/" }));
  await backend.sessionDisconnected({ session_id: "cua-3", graceMs: 0 });
  assert.equal(state.tabs.has(agentTab.id), false, "agent tab closes on disconnect");
  assert.equal(state.tabs.has(801), true, "user tab in Main survives disconnect");
  assert.equal(state.tabs.get(801).groupId, 88, "user tab stays in Main after disconnect");
  assert.equal(state.tabs.has(802), true, "ungrouped user tab survives disconnect");
  assert.equal(state.tabs.get(802).groupId, -1, "ungrouped user tab stays ungrouped after disconnect");
});
