import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = await readFile(path.join(HERE, "background.js"), "utf8");

class FakeElement {
  constructor(tagName, props = {}) {
    this.tagName = tagName.toUpperCase();
    this.attributes = props.attributes ?? {};
    this.innerText = props.innerText ?? "";
    this.disabled = false;
    Object.assign(this, props.fields ?? {});
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  getBoundingClientRect() { return { width: 100, height: 20, top: 10, left: 10, bottom: 30, right: 110 }; }
  dispatchEvent() { return true; }
}
class FakeInput extends FakeElement {}
class FakeTextArea extends FakeElement {}
class FakeSelect extends FakeElement {}

const user = new FakeInput("input", { fields: { type: "text", value: "joshua" } });
const secret = new FakeInput("input", { fields: { type: "password", value: "hunter2-secret" } });
const unlabeled = new FakeInput("input", { fields: { type: "password", value: "only-value-label" } });
const elements = [user, secret, unlabeled];

const context = vm.createContext({
  chrome: { runtime: { connectNative: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} }), onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener() {} }, getManifest: () => ({ version: "0" }) }, storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } } },
  console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, TextEncoder, TextDecoder, structuredClone, crypto: globalThis.crypto, Date,
  HTMLInputElement: FakeInput, HTMLTextAreaElement: FakeTextArea, HTMLSelectElement: FakeSelect,
  Event: class { constructor(type) { this.type = type; } },
  InputEvent: class { constructor(type) { this.type = type; } },
  innerHeight: 800, innerWidth: 1200,
  location: { href: "https://example.com/login" },
  document: { title: "Login", visibilityState: "hidden", hasFocus: () => false, body: { innerText: "Sign in" }, querySelectorAll: () => elements, querySelector: () => secret }
});
try { vm.runInContext(source, context); } catch {}
assert.equal(typeof context.quietDomAction, "function");

const snap = context.quietDomAction("snapshot", null, null, 50);
assert.equal(context.quietDomAction("snapshot", null, null, 50, null, 0).text, "");
assert.equal(snap.text, "Sign in");
const text = JSON.stringify(snap);
assert.ok(!text.includes("hunter2-secret"), "snapshot leaks a password value");
assert.ok(!text.includes("only-value-label"), "snapshot leaks a password value through the label fallback");
assert.equal(snap.elements[0].value, "joshua");
assert.equal(snap.elements[1].filled, true);
assert.equal(snap.elements[1].value, undefined);
assert.equal(snap.elements[1].inViewport, true);

const read = context.quietDomAction("read", "input[type=password]", null, 50);
assert.ok(!JSON.stringify(read).includes("hunter2-secret"), "read leaks a password value");

const filled = context.quietDomAction("fill", 1, "new-secret-value", 50);
assert.ok(!JSON.stringify(filled).includes("new-secret-value"), "fill result echoes the password");
context.location.origin = "https://example.com";
assert.match(context.quietDomAction("fill", 1, "x", 50, { origin: "https://evil.example" }).error, /origin changed/);
assert.match(context.quietDomAction("fill", 0, "x", 50, { origin: "https://example.com", masked: true }).error, /not a password field/);
assert.equal(context.quietDomAction("fill", 1, "ok-value", 50, { origin: "https://example.com", masked: true, tag: "input" }).filled.filled, true);
console.log("quiet-mask: ok");
