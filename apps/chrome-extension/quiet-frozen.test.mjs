import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = await readFile(path.join(HERE, "background.js"), "utf8");

const events = [];
let frozen = true;
let releaseFrozen;
const chrome = {
  runtime: { connectNative: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} }), onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener() {} }, getManifest: () => ({ version: "0" }), id: "test" },
  storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
  alarms: { create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
  tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} }, onActivated: { addListener() {} } },
  downloads: { onCreated: { addListener() {} }, onChanged: { addListener() {} }, onDeterminingFilename: { addListener() {} } },
  debugger: {
    onDetach: { addListener() {} }, onEvent: { addListener() {} },
    async attach(target) { events.push(["attach", target.tabId]); },
    async detach(target) { events.push(["detach", target.tabId]); },
    async sendCommand(target, method, params) {
      events.push([method, params?.state]);
      if (method === "Page.setWebLifecycleState" && params.state === "active") { frozen = false; releaseFrozen?.(); }
      return {};
    }
  },
  scripting: {
    executeScript() {
      events.push(["executeScript"]);
      const result = [{ result: { url: "https://example.com/", elements: [] } }];
      if (!frozen) return Promise.resolve(result);
      return new Promise((resolve) => { releaseFrozen = () => resolve(result); });
    }
  }
};
const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, TextEncoder, TextDecoder, structuredClone, crypto: globalThis.crypto, Date });
vm.runInContext(`globalThis.__export = (v) => { globalThis.BrowserBackend = v; };`, context);
vm.runInContext(source + "\n__export(BrowserBackend);", context);
const backend = new context.BrowserBackend();
backend.requireSessionTab = async () => {};

const started = Date.now();
const result = await backend.quietAction({ tabId: 7, action: "snapshot", session_id: "s" });
assert.equal(result.url, "https://example.com/");
assert.deepEqual(events.map((e) => e[0]), ["executeScript", "attach", "Page.setWebLifecycleState", "detach"]);
assert.equal(events.filter((e) => e[0] === "executeScript").length, 1, "the stalled injection must not be sent twice");
assert.ok(Date.now() - started < 3000);

events.length = 0;
await backend.quietAction({ tabId: 7, action: "snapshot", session_id: "s" });
assert.deepEqual(events.map((e) => e[0]), ["executeScript"], "an awake tab is not touched by the debugger");
console.log("quiet-frozen: ok");
