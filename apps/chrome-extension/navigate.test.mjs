import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = await readFile(path.join(HERE, "background.js"), "utf8");

function fakeChrome({ loadMs = 30 } = {}) {
  const tabs = new Map();
  const listeners = new Set();
  let nextId = 10;
  const emit = (id, change) => { for (const l of [...listeners]) l(id, change, { ...tabs.get(id) }); };
  const load = (id, url) => {
    setTimeout(() => { Object.assign(tabs.get(id), { status: "loading", url }); emit(id, { status: "loading", url }); }, 5);
    setTimeout(() => { tabs.get(id).status = "complete"; emit(id, { status: "complete" }); }, loadMs);
  };
  const chrome = {
    runtime: { connectNative: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} }), onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener() {} }, getManifest: () => ({ version: "0" }) },
    storage: { local: { async get() { return {}; }, async set() {} } },
    debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } },
    windows: { async getAll() { return [{ id: 1, focused: true }]; } },
    tabs: {
      onUpdated: { addListener: l => listeners.add(l), removeListener: l => listeners.delete(l) },
      onRemoved: { addListener() {} },
      async get(id) { if (!tabs.has(id)) throw new Error("no tab"); return { ...tabs.get(id) }; },
      async create({ url, active, windowId }) {
        const id = nextId++;
        tabs.set(id, { id, url: "about:blank", status: "complete", active, windowId, groupId: -1 });
        if (url && url !== "about:blank") load(id, url);
        return { ...tabs.get(id) };
      },
      async update(id, { url }) { load(id, url); return { ...tabs.get(id) }; },
      async query() { return [...tabs.values()].map(t => ({ ...t })); },
    },
  };
  return { chrome, tabs, listeners };
}

function load(chrome) {
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, TextEncoder, TextDecoder, structuredClone, crypto: globalThis.crypto, Date });
  try { vm.runInContext(source, context); } catch {}
  vm.runInContext(`globalThis.BrowserBackend = BrowserBackend;`, context);
  return context;
}

test("createTab with url waits for the page to finish loading", async () => {
  const { chrome, listeners } = fakeChrome({ loadMs: 40 });
  const context = load(chrome);
  const backend = new context.BrowserBackend();
  backend.requireSession = async () => ({ sessionId: "s" });
  backend.ensureSessionGroup = async () => {};
  backend.setSessionActiveTab = async () => {};
  const tab = await backend.createTab({ session_id: "s", url: "https://example.com/", wait: true });
  assert.equal(tab.loaded, true);
  assert.equal(tab.status, "complete");
  assert.equal(tab.url, "https://example.com/");
  assert.equal(listeners.size, 0);
});

test("navigate waits for the new page, not the old complete status", async () => {
  const { chrome, tabs } = fakeChrome({ loadMs: 60 });
  const context = load(chrome);
  const backend = new context.BrowserBackend();
  backend.requireSessionTab = async () => {};
  tabs.set(5, { id: 5, url: "https://old.example/", status: "complete", active: false, groupId: -1 });
  const started = Date.now();
  const result = await backend.navigate({ session_id: "s", tabId: 5, url: "https://new.example/" });
  assert.ok(Date.now() - started >= 50, "returned before the load finished");
  assert.equal(result.loaded, true);
  assert.equal(result.url, "https://new.example/");
});

test("navigate gives up at the timeout and says so", async () => {
  const { chrome, tabs } = fakeChrome({ loadMs: 5000 });
  const context = load(chrome);
  const backend = new context.BrowserBackend();
  backend.requireSessionTab = async () => {};
  tabs.set(6, { id: 6, url: "https://old.example/", status: "complete", groupId: -1 });
  const result = await backend.navigate({ session_id: "s", tabId: 6, url: "https://slow.example/", timeoutMs: 150 });
  assert.equal(result.loaded, false);
  assert.equal(result.status, "loading");
});
