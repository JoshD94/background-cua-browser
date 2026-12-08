const NATIVE_HOST_NAME = "com.ifuryst.open_browser_use.extension";
const NATIVE_HOST_STATUS_KEY = "OPEN_BROWSER_USE_NATIVE_HOST_STATUS";
const SESSION_STATE_KEY = "OPEN_BROWSER_USE_SESSION_STATE";
const RECONNECT_ALARM_NAME = "open-browser-use-native-reconnect";
const QUIET_FROZEN_AFTER_MS = 800;
const HEARTBEAT_ALARM_NAME = "open-browser-use-heartbeat";
const DEFAULT_CDP_TIMEOUT_MS = 10_000;
const MAX_USER_TABS = 1000;
const AGENT_URL_TTL_MS = 120_000;
const DEFAULT_FETCH_MAX_BYTES = 45 * 1024 * 1024;
const DEFAULT_SESSION_GROUP_TITLE = "Task - OBU";
const DELIVERABLE_GROUP_TITLE = "✅ Open Browser Use";
const LEGACY_SESSION_GROUP_TITLE_PATTERN = /^Open Browser Use [0-9a-f]{8}$/i;
class JsonRpcPeer {
  constructor(transport, handlers) {
    this.transport = transport;
    this.handlers = handlers;
    this.transport.setMessageCallback((message) => {
      void this.handleMessage(message);
    });
  }

  async handleMessage(message) {
    if (!message || typeof message !== "object" || typeof message.method !== "string") {
      return;
    }
    const id = message.id;
    try {
      const handler = this.handlers[message.method];
      if (typeof handler !== "function") {
        throw new Error(`No handler registered for method: ${message.method}`);
      }
      const result = await handler.call(this.handlers, message.params ?? {});
      if (id !== undefined) {
        this.transport.sendMessage({ jsonrpc: "2.0", id, result: result ?? {} });
      }
    } catch (error) {
      if (id !== undefined) {
        this.transport.sendMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: error instanceof Error ? error.message : String(error)
          }
        });
      }
    }
  }

  sendNotification(method, params) {
    this.transport.sendMessage({ jsonrpc: "2.0", method, params });
  }
}

class NativeTransport {
  constructor(hostName) {
    this.hostName = hostName;
    this.port = null;
    this.messageCallback = null;
    this.reconnectAttempt = 0;
    this.status = {
      hostName: this.hostName,
      lastChecked: Date.now(),
      reconnectAttempt: this.reconnectAttempt,
      state: "disconnected"
    };
    this.connect();
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === RECONNECT_ALARM_NAME && !this.port) {
        this.connect();
      }
    });
  }

  setMessageCallback(callback) {
    this.messageCallback = callback;
  }

  sendMessage(message) {
    if (!this.port) {
      this.scheduleReconnect("native host disconnected");
      throw new Error("Native host is disconnected");
    }
    this.port.postMessage(message);
  }

  connect() {
    if (this.port) {
      return;
    }
    try {
      const port = chrome.runtime.connectNative(this.hostName);
      this.port = port;
      this.reconnectAttempt = 0;
      this.setStatus({ state: "connected" });
      port.onMessage.addListener((message) => {
        this.messageCallback?.(message);
      });
      port.onDisconnect.addListener(() => {
        this.port = null;
        this.scheduleReconnect(chrome.runtime.lastError?.message ?? "native host disconnected");
      });
    } catch (error) {
      this.port = null;
      this.scheduleReconnect(error instanceof Error ? error.message : String(error));
    }
  }

  scheduleReconnect(error) {
    this.reconnectAttempt += 1;
    this.setStatus({
      state: "reconnecting",
      error,
      nextRetryMs: 5000,
      reconnectAttempt: this.reconnectAttempt
    });
    chrome.alarms.create(RECONNECT_ALARM_NAME, { periodInMinutes: 0.1 }).catch(() => {});
  }

  setStatus(status) {
    this.status = {
      hostName: this.hostName,
      lastChecked: Date.now(),
      reconnectAttempt: this.reconnectAttempt,
      ...status
    };
    chrome.storage.local
      .set({
        [NATIVE_HOST_STATUS_KEY]: this.status
      })
      .catch(() => {});
  }

  getStatus() {
    return this.status;
  }
}

class SessionStore {
  constructor() {
    this.state = { sessions: {}, deliverableGroupId: null };
    this.ready = this.load();
  }

  async load() {
    const stored = await chrome.storage.local.get(SESSION_STATE_KEY);
    const value = stored[SESSION_STATE_KEY];
    if (value && typeof value === "object") {
      this.state = {
        sessions: value.sessions && typeof value.sessions === "object" ? value.sessions : {},
        deliverableGroupId:
          typeof value.deliverableGroupId === "number" ? value.deliverableGroupId : null
      };
      let migrated = false;
      for (const session of Object.values(this.state.sessions)) {
        if (
          session &&
          typeof session === "object" &&
          typeof session.title === "string" &&
          LEGACY_SESSION_GROUP_TITLE_PATTERN.test(session.title)
        ) {
          session.title = DEFAULT_SESSION_GROUP_TITLE;
          migrated = true;
        }
      }
      if (migrated) {
        await this.save();
      }
      if (typeof this.state.deliverableGroupId === "number") {
        await chrome.tabGroups
          .update(this.state.deliverableGroupId, { title: DELIVERABLE_GROUP_TITLE })
          .catch(() => {});
      }
    }
  }

  async save() {
    await chrome.storage.local.set({ [SESSION_STATE_KEY]: this.state });
  }

  async getSession(sessionId) {
    await this.ready;
    const existing = this.state.sessions[sessionId];
    if (existing && typeof existing === "object") {
      if (!Array.isArray(existing.claimedTabs)) existing.claimedTabs = [];
      return existing;
    }
    const created = {
      chromeGroupId: null,
      title: DEFAULT_SESSION_GROUP_TITLE,
      activeTabId: null,
      tabOrigins: {},
      claimedTabs: []
    };
    this.state.sessions[sessionId] = created;
    await this.save();
    return created;
  }

  async removeSession(sessionId) {
    await this.ready;
    delete this.state.sessions[sessionId];
    await this.save();
  }

  async findSessionByGroup(groupId) {
    await this.ready;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (session.chromeGroupId === groupId) {
        return { sessionId, session };
      }
    }
    return null;
  }

  async findSessionByClaim(tabId) {
    await this.ready;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (Array.isArray(session.claimedTabs) && session.claimedTabs.includes(tabId)) {
        return { sessionId, session };
      }
    }
    return null;
  }

  async agentTabIds(tabs) {
    await this.ready;
    const ids = new Set();
    for (const session of Object.values(this.state.sessions)) {
      if (typeof session.chromeGroupId !== "number") continue;
      for (const tab of tabs) {
        if (tab.groupId === session.chromeGroupId && session.tabOrigins?.[String(tab.id)] === "agent") ids.add(tab.id);
      }
    }
    return ids;
  }
}

class BrowserBackend {
  constructor() {
    this.store = new SessionStore();
    this.attachedTabs = new Set();
    this.activeTabsBySession = new Map();
    this.agentUrls = new Map();
    this.blockedDownloads = new Map();
    chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
      void this.guardDownload(item, suggest);
      return true;
    });
    chrome.debugger.onDetach.addListener((source) => {
      if (typeof source.tabId === "number") {
        this.attachedTabs.delete(source.tabId);
      }
    });
  }

  ping() {
    return "pong";
  }

  reloadExtension() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return { reloading: true };
  }

  async getInfo() {
    let { extensionInstanceId } = await chrome.storage.local.get("extensionInstanceId");
    if (typeof extensionInstanceId !== "string") {
      extensionInstanceId = crypto.randomUUID();
      await chrome.storage.local.set({ extensionInstanceId });
    }
    return {
      name: "Open Browser Use Chrome",
      version: chrome.runtime.getManifest().version,
      type: "extension",
      capabilities: {
        tab: []
      },
      metadata: {
        extensionId: chrome.runtime.id,
        extensionInstanceId,
        nativeHostName: NATIVE_HOST_NAME
      }
    };
  }

  async createTab(params) {
    const session = await this.requireSession(params);
    const url = typeof params.url === "string" && params.url ? params.url : null;
    if (url) this.noteAgentUrl(url);
    const watch = url && params.wait ? watchTabLoad() : null;
    let chromeTab;
    try {
      chromeTab = await editTabs(async () => createBackgroundTab(url, await this.sessionWindowId(session.sessionId)));
      await editTabs(() => this.ensureSessionGroup(session.sessionId, chromeTab.id, "agent"));
    } catch (error) {
      watch?.stop();
      if (hasTabId(chromeTab)) await chrome.tabs.remove(chromeTab.id).catch(() => {});
      throw error;
    }
    await this.setSessionActiveTab(session.sessionId, chromeTab.id);
    if (!watch) return { ...toBrowserTab(chromeTab), active: true };
    const loaded = await watch.wait(chromeTab.id, timeoutFrom(params), null, () => this.takeBlockedDownload(url));
    return { ...toBrowserTab(loaded.tab ?? chromeTab), active: true, status: loaded.tab?.status ?? "loading", loaded: loaded.complete, ...(loaded.download ? { download: loaded.download } : {}) };
  }

  async navigate(params) {
    await this.requireSessionTab(params, "navigate");
    const tabId = requireTabId(params, "navigate");
    const url = requireNonEmptyString(params.url, "navigate requires url");
    const before = await chrome.tabs.get(tabId);
    this.noteAgentUrl(url);
    const watch = watchTabLoad();
    await chrome.tabs.update(tabId, { url });
    const loaded = await watch.wait(tabId, timeoutFrom(params), before.url ?? null, () => this.takeBlockedDownload(url));
    return { ...toBrowserTab(loaded.tab ?? before), status: loaded.tab?.status ?? "loading", loaded: loaded.complete, ...(loaded.download ? { download: loaded.download } : {}) };
  }

  noteAgentUrl(url) {
    const now = Date.now();
    for (const [known, at] of this.agentUrls) if (now - at > AGENT_URL_TTL_MS) this.agentUrls.delete(known);
    this.agentUrls.set(normalizeUrl(url), now);
  }

  takeBlockedDownload(url) {
    const key = normalizeUrl(url);
    const record = this.blockedDownloads.get(key);
    if (!record) return null;
    this.blockedDownloads.delete(key);
    return record;
  }

  async isAgentDownload(item) {
    if (item.byExtensionId) return false;
    const now = Date.now();
    const recent = (url) => {
      const at = url ? this.agentUrls.get(normalizeUrl(url)) : undefined;
      return typeof at === "number" && now - at <= AGENT_URL_TTL_MS;
    };
    if (recent(item.url) || recent(item.finalUrl)) return true;
    if (!item.referrer) return false;
    const all = await chrome.tabs.query({});
    const agentIds = await this.store.agentTabIds(all);
    const referrer = normalizeUrl(item.referrer);
    const originOnly = referrer === `${originOf(referrer)}/`;
    const shows = (tab) => normalizeUrl(tab.url ?? "") === referrer || (originOnly && originOf(tab.url ?? "") === originOf(referrer));
    const tabs = all.filter(shows);
    return tabs.some((tab) => agentIds.has(tab.id)) && !tabs.some((tab) => !agentIds.has(tab.id));
  }

  async guardDownload(item, suggest) {
    let agent = false;
    try {
      agent = await this.isAgentDownload(item);
    } catch {}
    if (!agent) {
      suggest();
      return;
    }
    await chrome.downloads.cancel(item.id).catch(() => {});
    await chrome.downloads.erase({ id: item.id }).catch(() => {});
    const record = {
      url: item.url,
      finalUrl: item.finalUrl ?? item.url,
      filename: String(item.filename ?? "").split(/[\\/]/).pop() || null,
      mime: item.mime ?? null,
      blockedAt: new Date().toISOString()
    };
    for (const url of new Set([item.url, item.finalUrl].filter(Boolean))) {
      this.blockedDownloads.set(normalizeUrl(url), record);
    }
  }

  async fetchResource(params) {
    await this.requireSession(params);
    const url = requireNonEmptyString(params.url, "fetchResource requires url");
    const maxBytes = Math.min(optionalPositiveInteger(params.maxBytes, DEFAULT_FETCH_MAX_BYTES, "maxBytes"), DEFAULT_FETCH_MAX_BYTES);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutFrom(params));
    try {
      const response = await fetch(url, { credentials: "include", redirect: "follow", cache: "no-store", signal: controller.signal });
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`fetchResource: ${declared} bytes is over the ${maxBytes} byte limit`);
      }
      const bytes = await readCapped(response, maxBytes, controller);
      return {
        url,
        finalUrl: response.url,
        status: response.status,
        ok: response.ok,
        contentType: response.headers.get("content-type"),
        filename: contentDispositionName(response.headers.get("content-disposition")),
        size: bytes.length,
        base64: bytesToBase64(bytes)
      };
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`fetchResource timed out after ${timeoutFrom(params)} ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async cdpBatch(params) {
    await this.requireSessionTab(params, "cdpBatch");
    const tabId = requireTabId(params, "cdpBatch");
    if (!this.attachedTabs.has(tabId)) {
      throw new Error("Debugger unattached");
    }
    if (!Array.isArray(params.commands)) {
      throw new Error("cdpBatch requires commands array");
    }
    const results = [];
    for (const command of params.commands) {
      if (!command || typeof command.method !== "string") {
        throw new Error("cdpBatch commands need a method");
      }
      if (typeof command.delayMs === "number" && command.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(command.delayMs, 2000)));
      }
      results.push(await withTimeout(DEFAULT_CDP_TIMEOUT_MS, () => chrome.debugger.sendCommand({ tabId }, command.method, command.params ?? {})));
    }
    return { count: results.length, results: params.results ? results : undefined };
  }

  async tabStatus(params) {
    await this.requireSessionTab(params, "tabStatus");
    const tab = await chrome.tabs.get(requireTabId(params, "tabStatus"));
    return { ...toBrowserTab(tab), status: tab.status ?? null };
  }

  async getTabs(params) {
    const session = await this.requireSession(params);
    const tabs = await this.getSessionTabs(session.sessionId);
    return await this.withLogicalActive(session.sessionId, tabs.map(toBrowserTab));
  }

  async getUserTabs(params) {
    await this.requireSession(params);
    const tabs = (await chrome.tabs.query({}))
      .filter(hasTabId)
      .sort(compareLastAccessed)
      .slice(0, MAX_USER_TABS);
    const groupTitles = await readGroupTitles(tabs);
    const owners = new Map();
    for (const groupId of new Set(tabs.map((tab) => tab.groupId).filter((id) => typeof id === "number" && id !== -1))) {
      const owner = await this.store.findSessionByGroup(groupId);
      if (owner) owners.set(groupId, owner.sessionId);
    }
    const claims = new Map();
    for (const [sessionId, session] of Object.entries(this.store.state.sessions)) {
      for (const tabId of session.claimedTabs ?? []) claims.set(tabId, sessionId);
    }
    return tabs.map((tab) => {
      const sessionId = owners.get(tab.groupId) ?? claims.get(tab.id);
      return { ...toUserTab(tab, groupTitles), ...(sessionId ? { sessionId } : {}) };
    });
  }

  async claimUserTab(params) {
    const session = await this.requireSession(params);
    const tabId = requireTabId(params, "claimUserTab");
    const tab = await chrome.tabs.get(tabId);
    if (!hasTabId(tab)) {
      throw new Error(`Chrome tab ${tabId} has no id`);
    }
    if (tab.url?.startsWith("chrome://")) {
      throw new Error(`Chrome internal tab ${tabId} cannot be claimed`);
    }
    const grouped = typeof tab.groupId === "number" && tab.groupId !== -1;
    const owner = (grouped ? await this.store.findSessionByGroup(tab.groupId) : null) ?? (await this.store.findSessionByClaim(tabId));
    const origin = owner?.session.tabOrigins?.[String(tabId)] === "agent" ? "agent" : "user";
    if (owner && owner.sessionId !== session.sessionId) {
      if (params.takeOver !== owner.sessionId) {
        throw new Error(`Tab ${tabId} is already part of browser session ${owner.sessionId}`);
      }
      delete owner.session.tabOrigins?.[String(tabId)];
      owner.session.claimedTabs = (owner.session.claimedTabs ?? []).filter((id) => id !== tabId);
      await this.store.save();
      await this.detachTab(tabId).catch(() => {});
    }
    if (origin === "agent") {
      await editTabs(() => this.ensureSessionGroup(session.sessionId, tab.id, origin));
    } else {
      if (grouped && owner && chrome.tabs.ungroup) {
        await editTabs(() => chrome.tabs.ungroup(tabId)).catch(() => {});
      }
      await this.claimWithoutGroup(session.sessionId, tabId);
    }
    await this.setSessionActiveTab(session.sessionId, tab.id);
    return { ...toBrowserTab(tab), active: true };
  }

  async claimWithoutGroup(sessionId, tabId) {
    const session = await this.store.getSession(sessionId);
    if (!session.claimedTabs.includes(tabId)) session.claimedTabs.push(tabId);
    session.tabOrigins[String(tabId)] = "user";
    await this.store.save();
  }

  async finalizeTabs(params) {
    const session = await this.requireSession(params);
    if (!Array.isArray(params.keep)) {
      throw new Error("finalizeTabs requires keep array");
    }
    const tabs = await this.getSessionTabs(session.sessionId);
    const knownTabIds = new Set(tabs.filter(hasTabId).map((tab) => tab.id));
    const keep = new Map();
    for (const entry of params.keep) {
      if (!entry || typeof entry !== "object") {
        throw new Error("finalizeTabs received invalid tab entry");
      }
      const tabId = requireTabId(entry, "finalizeTabs");
      if (!knownTabIds.has(tabId)) {
        throw new Error(`finalizeTabs cannot keep unknown tab ${tabId}`);
      }
      if (keep.has(tabId)) {
        throw new Error(`finalizeTabs received duplicate tab ${tabId}`);
      }
      const status = entry.status;
      if (status !== "handoff" && status !== "deliverable") {
        throw new Error(`finalizeTabs received invalid status ${String(status)}`);
      }
      keep.set(tabId, status);
    }
    const sessionState = await this.store.getSession(session.sessionId);
    const agentTabsToClose = [];
    const userTabsToRelease = [];
    const deliverableTabs = [];
    const handoffTabs = [];
    for (const tab of tabs) {
      if (!hasTabId(tab)) {
        continue;
      }
      const keptStatus = keep.get(tab.id);
      if (keptStatus === "handoff") {
        handoffTabs.push(tab.id);
        continue;
      }
      if (keptStatus === "deliverable") {
        deliverableTabs.push(tab.id);
        continue;
      }
      if (sessionState.tabOrigins[String(tab.id)] === "agent") {
        agentTabsToClose.push(tab.id);
      } else {
        userTabsToRelease.push(tab.id);
      }
    }
    // Why: finalize detaches handoff tabs too; an attached tab keeps the "started debugging" banner on screen.
    await this.detachMany([
      ...agentTabsToClose,
      ...userTabsToRelease,
      ...deliverableTabs,
      ...handoffTabs
    ]);
    await Promise.allSettled(agentTabsToClose.map((tabId) => editTabs(() => chrome.tabs.remove(tabId))));
    const claimed = new Set(sessionState.claimedTabs);
    if (chrome.tabs.ungroup) {
      const grouped = userTabsToRelease.filter((tabId) => !claimed.has(tabId));
      await Promise.allSettled(grouped.map((tabId) => editTabs(() => chrome.tabs.ungroup(tabId))));
    }
    if (deliverableTabs.length > 0) {
      await this.moveToDeliverables(deliverableTabs);
    }
    for (const tabId of [...agentTabsToClose, ...userTabsToRelease, ...deliverableTabs]) {
      delete sessionState.tabOrigins[String(tabId)];
      claimed.delete(tabId);
    }
    sessionState.claimedTabs = [...claimed];
    if (handoffTabs.length > 0) {
      sessionState.activeTabId = handoffTabs.includes(sessionState.activeTabId)
        ? sessionState.activeTabId
        : handoffTabs[0];
      this.activeTabsBySession.set(session.sessionId, sessionState.activeTabId);
      await this.store.save();
    } else {
      this.activeTabsBySession.delete(session.sessionId);
      await this.store.removeSession(session.sessionId);
    }
  }

  async attach(params) {
    await this.requireSessionTab(params, "attach");
    const tabId = requireTabId(params, "attach");
    if (!this.attachedTabs.has(tabId)) {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
      } catch (error) {
        if (!String(error?.message ?? error).includes("Another debugger")) {
          throw error;
        }
      }
      this.attachedTabs.add(tabId);
    }
  }

  async detach(params) {
    await this.requireSessionTab(params, "detach");
    const tabId = requireTabId(params, "detach");
    await this.detachTab(tabId);
  }

  async executeCdp(params) {
    await this.requireSession(params);
    const target = params.target && typeof params.target === "object" ? params.target : {};
    const tabId = target.tabId;
    if (typeof tabId === "number") {
      await this.requireSessionTab({ ...params, tabId }, "executeCdp");
      if (!this.attachedTabs.has(tabId)) {
        throw new Error("Debugger unattached");
      }
    }
    const timeoutMs =
      typeof params.timeoutMs === "number" && params.timeoutMs > 0
        ? params.timeoutMs
        : DEFAULT_CDP_TIMEOUT_MS;
    return await withTimeout(timeoutMs, async () => {
      if (params.method === "Target.getTargets") {
        return { targetInfos: await chrome.debugger.getTargets() };
      }
      if (typeof params.method !== "string") {
        throw new Error("executeCdp requires method");
      }
      return await chrome.debugger.sendCommand(target, params.method, params.commandParams ?? {});
    });
  }

  async turnEnded(params) {
    const session = await this.requireSession(params);
    const tabs = await this.getSessionTabs(session.sessionId);
    await this.detachMany(tabs.filter(hasTabId).map((tab) => tab.id));
    this.activeTabsBySession.delete(session.sessionId);
    const sessionState = await this.store.getSession(session.sessionId);
    sessionState.activeTabId = null;
    await this.store.save();
  }

  async executeUnhandledCommand(params) {
    throw new Error(`Open Browser Use Chrome does not support command "${params.type}"`);
  }

  async evaluateJavascript(tabId, expression, awaitPromise) {
    const result = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? "JavaScript evaluation failed");
    }
    return result.result?.value;
  }

  async sessionWindowId(sessionId) {
    const session = await this.store.getSession(sessionId);
    if (typeof session.chromeGroupId !== "number") return null;
    return (await chrome.tabGroups.get(session.chromeGroupId).catch(() => null))?.windowId ?? null;
  }

  async ensureSessionGroup(sessionId, tabId, origin) {
    const session = await this.store.getSession(sessionId);
    let groupId = session.chromeGroupId;
    if (typeof groupId === "number") {
      try {
        await chrome.tabGroups.get(groupId);
        await chrome.tabs.group({ groupId, tabIds: [tabId] });
      } catch {
        groupId = null;
      }
    }
    if (typeof groupId !== "number") {
      const { windowId } = await chrome.tabs.get(tabId);
      groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      session.chromeGroupId = groupId;
    }
    session.tabOrigins[String(tabId)] = origin;
    await this.store.save();
    // Why: agent groups stay collapsed, except one holding the active tab; collapsing it switches the user's tab.
    const groupTabs = await chrome.tabs.query({ groupId }).catch(() => []);
    const userIsViewingGroup = groupTabs.some((tab) => tab.active);
    await chrome.tabGroups.update(groupId, {
      title: session.title,
      color: "blue",
      collapsed: !userIsViewingGroup
    });
  }

  async quietAction(params) {
    await this.requireSessionTab(params, "quietAction");
    const tabId = requireTabId(params, "quietAction");
    const action = requireNonEmptyString(params.action, "quietAction requires action");
    const running = chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: quietDomAction,
      args: [action, params.selector ?? null, params.value ?? null, params.limit ?? 200, params.guard ?? null, params.textLimit ?? 20000]
    });
    const stalled = Symbol("stalled");
    let injections = await Promise.race([running, new Promise((resolve) => setTimeout(() => resolve(stalled), QUIET_FROZEN_AFTER_MS))]);
    if (injections === stalled) {
      await this.wakeFrozenTab(tabId);
      injections = await running;
    }
    const [injection] = injections;
    if (injection?.result && typeof injection.result === "object" && injection.result.error) {
      throw new Error(injection.result.error);
    }
    return injection?.result ?? null;
  }

  async wakeFrozenTab(tabId) {
    const attachedHere = !this.attachedTabs.has(tabId);
    if (attachedHere) {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
      } catch (error) {
        if (!String(error?.message ?? error).includes("Another debugger")) throw error;
      }
    }
    try {
      await chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", { state: "active" });
    } finally {
      if (attachedHere) await chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }

  async setSessionActiveTab(sessionId, tabId) {
    const session = await this.store.getSession(sessionId);
    session.activeTabId = tabId;
    this.activeTabsBySession.set(sessionId, tabId);
    await this.store.save();
  }

  async getSessionTabs(sessionId) {
    const session = await this.store.getSession(sessionId);
    let grouped = [];
    if (typeof session.chromeGroupId === "number") {
      try {
        grouped = (await chrome.tabs.query({ groupId: session.chromeGroupId })).filter(
          (tab) => hasTabId(tab) && !tab.url?.startsWith("chrome://")
        );
      } catch {
        if (session.claimedTabs.length === 0) {
          await this.store.removeSession(sessionId);
          return [];
        }
        session.chromeGroupId = null;
      }
    }
    if (session.claimedTabs.length === 0) {
      return grouped;
    }
    const seen = new Set(grouped.map((tab) => tab.id));
    const claimed = (await Promise.all(session.claimedTabs.map((tabId) => chrome.tabs.get(tabId).catch(() => null)))).filter(hasTabId);
    if (claimed.length !== session.claimedTabs.length) {
      session.claimedTabs = claimed.map((tab) => tab.id);
      await this.store.save();
    }
    return [...grouped, ...claimed.filter((tab) => !seen.has(tab.id))];
  }

  async requireSession(params) {
    if (!params || typeof params !== "object") {
      throw new Error("Missing browser session params");
    }
    if (typeof params.session_id !== "string") {
      throw new Error("Missing required browser session_id");
    }
    if (typeof params.turn_id !== "string") {
      throw new Error("Missing required browser turn_id");
    }
    await this.store.getSession(params.session_id);
    return { sessionId: params.session_id, turnId: params.turn_id };
  }

  async requireSessionTab(params, command) {
    const session = await this.requireSession(params);
    const tabId = requireTabId(params, command);
    const tabs = await this.getSessionTabs(session.sessionId);
    if (!tabs.some((tab) => tab.id === tabId)) {
      throw new Error(`Tab ${tabId} is not part of browser session ${session.sessionId}`);
    }
  }

  async withLogicalActive(sessionId, tabs) {
    if (tabs.length === 0) {
      return tabs;
    }
    const session = await this.store.getSession(sessionId);
    let activeTabId = this.activeTabsBySession.get(sessionId) ?? session.activeTabId;
    if (!tabs.some((tab) => tab.id === activeTabId)) {
      activeTabId = tabs.find((tab) => tab.active)?.id ?? tabs[0].id;
      await this.setSessionActiveTab(sessionId, activeTabId);
    } else if (!this.activeTabsBySession.has(sessionId)) {
      this.activeTabsBySession.set(sessionId, activeTabId);
    }
    return tabs.map((tab) => ({ ...tab, active: tab.id === activeTabId }));
  }

  async moveToDeliverables(tabIds) {
    if (!Array.isArray(tabIds) || tabIds.length === 0) {
      return;
    }

    const tabRecords = await Promise.all(
      tabIds.map((id) => chrome.tabs.get(id).catch(() => null))
    );
    const tabsByWindow = new Map();
    for (const tab of tabRecords) {
      if (!tab || typeof tab.id !== "number" || typeof tab.windowId !== "number") continue;
      const arr = tabsByWindow.get(tab.windowId) ?? [];
      arr.push(tab.id);
      tabsByWindow.set(tab.windowId, arr);
    }
    if (tabsByWindow.size === 0) {
      return;
    }

    const storedGroupId = this.store.state.deliverableGroupId;
    let lastGroupId = null;

    for (const [windowId, windowTabIds] of tabsByWindow) {
      const existingGroups = await chrome.tabGroups
        .query({ windowId, title: DELIVERABLE_GROUP_TITLE })
        .catch(() => []);

      let primaryGroupId = null;
      if (existingGroups.length > 0) {
        const preferred =
          existingGroups.find((g) => g.id === storedGroupId) ??
          existingGroups.reduce((min, g) => (g.id < min.id ? g : min), existingGroups[0]);
        primaryGroupId = preferred.id;

        for (const group of existingGroups) {
          if (group.id === primaryGroupId) continue;
          const dupTabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
          const dupTabIds = dupTabs
            .map((t) => t.id)
            .filter((id) => typeof id === "number");
          if (dupTabIds.length > 0) {
            await chrome.tabs
              .group({ groupId: primaryGroupId, tabIds: dupTabIds })
              .catch(() => {});
          }
        }
      }

      if (typeof primaryGroupId === "number") {
        try {
          await chrome.tabs.group({ groupId: primaryGroupId, tabIds: windowTabIds });
        } catch {
          primaryGroupId = null;
        }
      }

      if (typeof primaryGroupId !== "number") {
        primaryGroupId = await chrome.tabs.group({ tabIds: windowTabIds });
      }

      await chrome.tabGroups
        .update(primaryGroupId, {
          title: DELIVERABLE_GROUP_TITLE,
          color: "green",
          collapsed: false
        })
        .catch(() => {});

      lastGroupId = primaryGroupId;
    }

    if (typeof lastGroupId === "number") {
      this.store.state.deliverableGroupId = lastGroupId;
      await this.store.save();
    }
  }

  async detachMany(tabIds) {
    await Promise.allSettled(tabIds.map((tabId) => this.detachTab(tabId)));
  }

  async detachTab(tabId) {
    try {
      await chrome.debugger.detach({ tabId });
    } finally {
      this.attachedTabs.delete(tabId);
    }
  }
}

function normalizeUrl(url) {
  try {
    return new URL(url).href;
  } catch {
    return String(url);
  }
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function readCapped(response, maxBytes, controller) {
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(`fetchResource: ${bytes.length} bytes is over the ${maxBytes} byte limit`);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      controller.abort();
      throw new Error(`fetchResource: the body is over the ${maxBytes} byte limit`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function contentDispositionName(header) {
  if (!header) return null;
  const encoded = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[2].trim().replace(/^"|"$/g, ""));
    } catch {}
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  return plain ? (plain[2] ?? plain[1]).trim() : null;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function hasTabId(tab) {
  return typeof tab?.id === "number";
}

function toBrowserTab(tab) {
  return {
    id: tab.id,
    title: tab.title,
    active: tab.active,
    url: tab.url
  };
}

function toUserTab(tab, groupTitles) {
  const lastAccessed =
    typeof tab.lastAccessed === "number" && Number.isFinite(tab.lastAccessed)
      ? new Date(tab.lastAccessed).toISOString()
      : undefined;
  const groupTitle =
    typeof tab.groupId === "number" && tab.groupId !== -1 ? groupTitles.get(tab.groupId) : undefined;
  return {
    id: tab.id,
    active: tab.active === true,
    ...(typeof tab.windowId === "number" ? { windowId: tab.windowId } : {}),
    ...(tab.title ? { title: tab.title } : {}),
    ...(tab.url ? { url: tab.url } : {}),
    ...(lastAccessed ? { lastOpened: lastAccessed } : {}),
    ...(groupTitle ? { tabGroup: groupTitle } : {})
  };
}

function quietDomAction(action, selector, value, limit, guard, textLimit = 20000) {
  const masked = (el) => el instanceof HTMLInputElement && el.type === "password";
  const describe = (el, index) => {
    const rect = el.getBoundingClientRect();
    const secret = masked(el);
    const label =
      el.getAttribute("aria-label") ||
      (el.labels && el.labels[0] && el.labels[0].innerText) ||
      el.getAttribute("placeholder") ||
      el.innerText ||
      (secret ? "" : el.value) ||
      "";
    const hasValue = typeof el.value === "string" && el.tagName !== "BUTTON";
    return {
      index,
      tag: el.tagName.toLowerCase(),
      ...(el.id ? { id: el.id } : {}),
      ...(el.name ? { name: el.name } : {}),
      ...(el.type ? { type: el.type } : {}),
      ...(el.getAttribute("autocomplete") ? { autocomplete: el.getAttribute("autocomplete") } : {}),
      label: String(label).trim().slice(0, 120),
      ...(hasValue && !secret ? { value: el.value.slice(0, 200) } : {}),
      ...(hasValue && secret ? { filled: el.value.length > 0 } : {}),
      ...(el.type === "checkbox" || el.type === "radio" ? { checked: el.checked } : {}),
      ...(el.href ? { href: el.href } : {}),
      visible: rect.width > 0 && rect.height > 0,
      inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
    };
  };
  const interactive = () =>
    [...document.querySelectorAll(
      "a[href],button,input,select,textarea,[contenteditable=''],[contenteditable='true'],[role=button],[role=link],[role=checkbox],[role=textbox]"
    )].filter((el) => !el.disabled);
  const find = () => {
    if (typeof selector === "number") return interactive()[selector] ?? null;
    if (typeof selector === "string" && /^#\d+$/.test(selector)) return interactive()[Number(selector.slice(1))] ?? null;
    return typeof selector === "string" ? document.querySelector(selector) : null;
  };
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  const setNativeValue = (el, text) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, text); else el.value = text;
  };
  const page = { url: location.href, title: document.title, visibility: document.visibilityState, hasFocus: document.hasFocus(), readyState: document.readyState };
  try {
    if (action === "snapshot") {
      return { ...page, elements: interactive().slice(0, limit).map(describe), text: document.body && textLimit > 0 ? document.body.innerText.slice(0, textLimit) : "" };
    }
    if (action === "find") {
      const el = typeof selector === "string" ? document.querySelector(selector) : null;
      const shown = selector == null || (el !== null && el.getClientRects().length > 0);
      const text = value == null || (document.body?.innerText ?? "").toLowerCase().includes(String(value).toLowerCase());
      return { ...page, found: shown && text };
    }
    if (action === "read") {
      const el = selector == null ? document.body : find();
      if (!el) return { error: `No element for ${selector}` };
      return { ...page, text: (el.innerText ?? el.textContent ?? "").slice(0, 50000), ...(typeof el.value === "string" && !masked(el) ? { value: el.value } : {}) };
    }
    const el = find();
    if (!el) return { error: `No element for ${selector}` };
    if (action === "click") {
      el.click();
      return { ...page, clicked: describe(el, -1) };
    }
    if (action === "fill") {
      if (guard) {
        if (guard.origin && location.origin !== guard.origin) return { error: "guard: the page origin changed" };
        if (guard.masked === true && !masked(el)) return { error: "guard: the element is not a password field" };
        if (guard.masked === false && masked(el)) return { error: "guard: the element is a password field" };
        if (guard.tag && el.tagName.toLowerCase() !== guard.tag) return { error: "guard: the element changed" };
      }
      if (el.isContentEditable) {
        el.textContent = String(value ?? "");
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(value ?? "") }));
      } else {
        setNativeValue(el, String(value ?? ""));
        fire(el, "input");
        fire(el, "change");
      }
      return { ...page, filled: describe(el, -1) };
    }
    if (action === "select") {
      const option = [...(el.options ?? [])].find((o) => o.value === value || o.text === value);
      if (!option) return { error: `No option ${value}` };
      setNativeValue(el, option.value);
      fire(el, "input");
      fire(el, "change");
      return { ...page, selected: describe(el, -1) };
    }
    if (action === "check") {
      const want = value !== false && value !== "false";
      if (el.checked !== want) el.click();
      return { ...page, checked: describe(el, -1) };
    }
    return { error: `Unknown quietAction ${action}` };
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

function requireTabId(params, command) {
  if (!Number.isInteger(params.tabId)) {
    throw new Error(`${command} requires an integer tabId`);
  }
  return params.tabId;
}

function requireNonEmptyString(value, message) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(message);
  }
  return value;
}

function optionalPositiveInteger(value, fallback, field) {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

function timeoutFrom(params) {
  return typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? Math.min(params.timeoutMs, 120000) : 15000;
}

function watchTabLoad() {
  const seen = new Map();
  let wake = () => {};
  const listener = (tabId, change) => {
    const entry = seen.get(tabId) ?? { loading: false, complete: false };
    if (change.status === "loading") { entry.loading = true; entry.complete = false; }
    if (change.status === "complete" && entry.loading) entry.complete = true;
    seen.set(tabId, entry);
    wake();
  };
  chrome.tabs.onUpdated.addListener(listener);
  return {
    stop() {
      chrome.tabs.onUpdated.removeListener(listener);
    },
    async wait(tabId, timeoutMs, previousUrl, blockedDownload = () => null) {
      const deadline = Date.now() + timeoutMs;
      let tab = null;
      try {
        for (;;) {
          tab = await chrome.tabs.get(tabId).catch(() => tab);
          const download = blockedDownload();
          if (download) return { tab, complete: true, download };
          const entry = seen.get(tabId);
          if (entry?.loading) {
            if (entry.complete && tab?.status === "complete") return { tab, complete: true };
          } else if (tab?.status === "complete" && tab.url && tab.url !== "about:blank" && tab.url !== previousUrl) {
            return { tab, complete: true };
          }
          if (Date.now() >= deadline) return { tab, complete: false };
          await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 100); });
        }
      } finally {
        chrome.tabs.onUpdated.removeListener(listener);
      }
    }
  };
}

async function editTabs(fn, { attempts = 6, delayMs = 250 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts || !/cannot be edited right now/i.test(String(error?.message ?? error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function createBackgroundTab(url = null, preferredWindowId = null) {
  const windowId = await chooseWindowId(preferredWindowId);
  if (typeof windowId === "number") {
    const tab = await chrome.tabs.create({ active: false, url: url ?? "about:blank", windowId });
    if (hasTabId(tab)) {
      return tab;
    }
  }
  const win = await chrome.windows.create({
    focused: false,
    type: "normal",
    url: url ?? "about:blank"
  });
  const tab = win.tabs?.find(hasTabId);
  if (!tab) {
    throw new Error("Created Chrome window has no tab");
  }
  return tab;
}

async function chooseWindowId(preferredWindowId = null) {
  const windows = (await chrome.windows.getAll({ windowTypes: ["normal"] }))
    .filter((win) => typeof win.id === "number" && !win.alwaysOnTop);
  const pick = windows.find((win) => win.id === preferredWindowId) ?? windows.find((win) => win.focused) ?? windows[0];
  return pick?.id ?? null;
}

async function readGroupTitles(tabs) {
  const ids = new Set(
    tabs
      .map((tab) => tab.groupId)
      .filter((groupId) => typeof groupId === "number" && groupId !== -1)
  );
  const entries = await Promise.all(
    [...ids].map(async (groupId) => {
      try {
        const group = await chrome.tabGroups.get(groupId);
        return group.title ? [groupId, group.title] : null;
      } catch {
        return null;
      }
    })
  );
  return new Map(entries.filter(Boolean));
}

function compareLastAccessed(left, right) {
  const byLastAccessed = (right.lastAccessed ?? 0) - (left.lastAccessed ?? 0);
  if (byLastAccessed !== 0) {
    return byLastAccessed;
  }
  const byWindow = (left.windowId ?? 0) - (right.windowId ?? 0);
  return byWindow !== 0 ? byWindow : (left.index ?? 0) - (right.index ?? 0);
}

async function withTimeout(timeoutMs, fn) {
  let timeout;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP command.`));
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function startHeartbeat(peer, backend) {
  chrome.alarms.create(HEARTBEAT_ALARM_NAME, { periodInMinutes: 0.5 }).catch(() => {});
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === HEARTBEAT_ALARM_NAME) {
      safeSendNotification(peer, "heartbeat", { at: new Date().toISOString() });
      void backend.getInfo().catch(() => {});
    }
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const { extensionInstanceId } = await chrome.storage.local.get("extensionInstanceId");
  if (typeof extensionInstanceId !== "string") {
    await chrome.storage.local.set({ extensionInstanceId: crypto.randomUUID() });
  }
});

const backend = new BrowserBackend();
const transport = new NativeTransport(NATIVE_HOST_NAME);
const peer = new JsonRpcPeer(transport, backend);
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_NATIVE_HOST_STATUS") {
    const status = transport.getStatus();
    sendResponse({ ok: status.state === "connected", status, error: status.error });
    return true;
  }
  return false;
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  safeSendNotification(peer, "onCDPEvent", { source, method, params });
});
startHeartbeat(peer, backend);

function safeSendNotification(peer, method, params) {
  try {
    peer.sendNotification(method, params);
  } catch {}
}
