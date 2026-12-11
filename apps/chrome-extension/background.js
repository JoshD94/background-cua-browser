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
const ADE_GROUP_TITLE = "ADE";
const ADE_GROUP_COLOR = "blue";
const LEGACY_GROUP_TITLES = new Set(["Task - OBU", "✅ Open Browser Use"]);
const LEGACY_SESSION_GROUP_TITLE_PATTERN = /^(?:Open Browser Use [0-9a-f]{8}|.+ - OBU)$/i;
const DISCONNECT_GRACE_MS = 2_000;
const ORPHAN_SESSION_IDLE_MS = 120_000;
const REFUSED_CDP_METHODS = new Set(["Page.bringToFront", "Target.activateTarget"]);

function isManagedGroupTitle(title) {
  return (
    typeof title === "string" &&
    (title === ADE_GROUP_TITLE ||
      LEGACY_GROUP_TITLES.has(title) ||
      LEGACY_SESSION_GROUP_TITLE_PATTERN.test(title))
  );
}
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
    this.state = { sessions: {}, deliverableTabs: [], orphanAgentTabs: {}, adeGroupIds: {} };
    this.ready = this.load();
  }

  async load() {
    const stored = await chrome.storage.local.get(SESSION_STATE_KEY);
    const value = stored[SESSION_STATE_KEY];
    const now = Date.now();
    if (value && typeof value === "object") {
      const rawSessions = value.sessions && typeof value.sessions === "object" ? value.sessions : {};
      const sessions = {};
      for (const [sessionId, raw] of Object.entries(rawSessions)) {
        if (!raw || typeof raw !== "object") continue;
        const tabOrigins = raw.tabOrigins && typeof raw.tabOrigins === "object" ? { ...raw.tabOrigins } : {};
        const claimedTabs = Array.isArray(raw.claimedTabs) ? raw.claimedTabs.filter(Number.isInteger) : [];
        const agentSet = new Set(Array.isArray(raw.agentTabs) ? raw.agentTabs.filter(Number.isInteger) : []);
        for (const [key, origin] of Object.entries(tabOrigins)) {
          const id = Number(key);
          if (origin === "agent" && Number.isInteger(id)) agentSet.add(id);
        }
        sessions[sessionId] = {
          agentTabs: [...agentSet],
          claimedTabs,
          tabOrigins,
          activeTabId: typeof raw.activeTabId === "number" ? raw.activeTabId : null,
          lastActivityAt: typeof raw.lastActivityAt === "number" ? raw.lastActivityAt : now
        };
      }
      const deliverableSet = new Set(
        Array.isArray(value.deliverableTabs) ? value.deliverableTabs.filter(Number.isInteger) : []
      );
      if (typeof value.deliverableGroupId === "number" && chrome.tabs?.query) {
        const legacyDeliverables = await chrome.tabs.query({ groupId: value.deliverableGroupId }).catch(() => []);
        for (const tab of legacyDeliverables) {
          if (hasTabId(tab)) deliverableSet.add(tab.id);
        }
      }
      const orphanAgentTabs =
        value.orphanAgentTabs && typeof value.orphanAgentTabs === "object" ? { ...value.orphanAgentTabs } : {};
      const adeGroupIds =
        value.adeGroupIds && typeof value.adeGroupIds === "object" ? { ...value.adeGroupIds } : {};
      this.state = {
        sessions,
        deliverableTabs: [...deliverableSet],
        orphanAgentTabs,
        adeGroupIds
      };
      await this.save();
    }
  }

  async save() {
    await chrome.storage.local.set({ [SESSION_STATE_KEY]: this.state });
  }

  async getSession(sessionId, { touch = false } = {}) {
    await this.ready;
    const existing = this.state.sessions[sessionId];
    if (existing && typeof existing === "object") {
      if (!Array.isArray(existing.agentTabs)) existing.agentTabs = [];
      if (!Array.isArray(existing.claimedTabs)) existing.claimedTabs = [];
      if (!existing.tabOrigins || typeof existing.tabOrigins !== "object") existing.tabOrigins = {};
      if (typeof existing.lastActivityAt !== "number") existing.lastActivityAt = Date.now();
      if (touch) {
        existing.lastActivityAt = Date.now();
      }
      return existing;
    }
    const created = {
      agentTabs: [],
      claimedTabs: [],
      tabOrigins: {},
      activeTabId: null,
      lastActivityAt: Date.now()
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

  isDeliverable(tabId) {
    return Array.isArray(this.state.deliverableTabs) && this.state.deliverableTabs.includes(tabId);
  }

  markDeliverable(tabIds) {
    const set = new Set(this.state.deliverableTabs);
    for (const tabId of tabIds) {
      if (Number.isInteger(tabId)) {
        set.add(tabId);
        delete this.state.orphanAgentTabs[String(tabId)];
      }
    }
    this.state.deliverableTabs = [...set];
  }

  unmarkDeliverable(tabId) {
    if (!Array.isArray(this.state.deliverableTabs)) return false;
    const before = this.state.deliverableTabs.length;
    this.state.deliverableTabs = this.state.deliverableTabs.filter((id) => id !== tabId);
    return this.state.deliverableTabs.length !== before;
  }

  async findSessionByTab(tabId) {
    await this.ready;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (
        (Array.isArray(session.agentTabs) && session.agentTabs.includes(tabId)) ||
        (Array.isArray(session.claimedTabs) && session.claimedTabs.includes(tabId))
      ) {
        return { sessionId, session };
      }
    }
    return null;
  }

  async agentTabIds(tabs) {
    await this.ready;
    const managedGroups = new Set(
      Object.values(this.state.adeGroupIds).filter((id) => typeof id === "number")
    );
    const ownedAgentIds = new Set();
    for (const session of Object.values(this.state.sessions)) {
      for (const tabId of session.agentTabs ?? []) {
        if (session.tabOrigins?.[String(tabId)] === "agent") ownedAgentIds.add(tabId);
      }
    }
    const ids = new Set();
    for (const tab of tabs) {
      if (!hasTabId(tab) || !ownedAgentIds.has(tab.id)) continue;
      if (typeof tab.groupId === "number" && tab.groupId !== -1 && (managedGroups.size === 0 || managedGroups.has(tab.groupId))) {
        ids.add(tab.id);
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
    this.adeGroupQueue = Promise.resolve();
    this.connectedSessions = new Set();
    this.disconnectTimers = new Map();
    this.lastUserActiveTabByWindow = new Map();
    this.pendingCapturedPopups = new Set();
    chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
      void this.guardDownload(item, suggest);
      return true;
    });
    chrome.debugger.onDetach.addListener((source) => {
      if (typeof source.tabId === "number") {
        this.attachedTabs.delete(source.tabId);
      }
    });
    chrome.tabs?.onActivated?.addListener((activeInfo) => {
      void this.handleTabActivated(activeInfo).catch(() => {});
    });
    chrome.tabs?.onCreated?.addListener((tab) => {
      void this.handleTabCreated(tab).catch(() => {});
    });
    chrome.tabs?.onRemoved?.addListener((tabId, removeInfo) => {
      void this.handleTabRemoved(tabId, removeInfo).catch(() => {});
    });
    void this.store.ready
      .then(() => Promise.all([this.seedActiveTabs(), this.consolidateManagedGroups()]))
      .catch(() => {});
  }

  async seedActiveTabs() {
    if (!chrome.tabs?.query) return;
    const activeTabs = await chrome.tabs.query({ active: true }).catch(() => []);
    for (const tab of activeTabs) {
      if (!hasTabId(tab) || typeof tab.windowId !== "number") continue;
      if (this.lastUserActiveTabByWindow.has(tab.windowId)) continue;
      const owner = await this.store.findSessionByTab(tab.id);
      if (owner?.session.tabOrigins?.[String(tab.id)] !== "agent") {
        this.lastUserActiveTabByWindow.set(tab.windowId, tab.id);
      }
    }
  }

  withAdeGroupLock(fn) {
    const previous = this.adeGroupQueue ?? Promise.resolve();
    const run = previous.then(fn, fn);
    this.adeGroupQueue = run.catch(() => {});
    return run;
  }

  async handleTabActivated({ tabId, windowId }) {
    if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) return;
    if (this.pendingCapturedPopups.has(tabId)) return;
    await this.store.ready;
    if (this.pendingCapturedPopups.has(tabId)) return;
    const owner = await this.store.findSessionByTab(tabId);
    const isAgent = owner?.session.tabOrigins?.[String(tabId)] === "agent";
    if (!isAgent) {
      this.lastUserActiveTabByWindow.set(windowId, tabId);
    }
  }

  async handleTabCreated(tab) {
    if (!hasTabId(tab) || typeof tab.openerTabId !== "number") return;
    this.pendingCapturedPopups.add(tab.id);
    try {
      await this.store.ready;
      const owner = await this.store.findSessionByTab(tab.openerTabId);
      const fromAgent = owner && owner.session.tabOrigins?.[String(tab.openerTabId)] === "agent";
      const opener = fromAgent ? await chrome.tabs.get(tab.openerTabId).catch(() => null) : null;
      if (!fromAgent || !opener || opener.active) {
        if (tab.active && typeof tab.windowId === "number") {
          this.lastUserActiveTabByWindow.set(tab.windowId, tab.id);
        }
        return;
      }
      if (tab.active && typeof tab.windowId === "number") {
        const previous = this.lastUserActiveTabByWindow.get(tab.windowId);
        if (typeof previous === "number" && previous !== tab.id) {
          await chrome.tabs.update(previous, { active: true }).catch(() => {});
        }
      }
      await editTabs(() => this.ensureSessionGroup(owner.sessionId, tab.id, "agent")).catch(() => {});
    } finally {
      this.pendingCapturedPopups.delete(tab.id);
    }
  }

  async handleTabRemoved(tabId, removeInfo) {
    if (!Number.isInteger(tabId)) return;
    await this.store.ready;
    this.attachedTabs.delete(tabId);
    let dirty = false;
    if (this.store.unmarkDeliverable(tabId)) dirty = true;
    if (String(tabId) in this.store.state.orphanAgentTabs) {
      delete this.store.state.orphanAgentTabs[String(tabId)];
      dirty = true;
    }
    for (const [sessionId, session] of Object.entries(this.store.state.sessions)) {
      const hadAgent = Array.isArray(session.agentTabs) && session.agentTabs.includes(tabId);
      const hadClaim = Array.isArray(session.claimedTabs) && session.claimedTabs.includes(tabId);
      if (!hadAgent && !hadClaim && !(String(tabId) in (session.tabOrigins ?? {}))) continue;
      session.agentTabs = (session.agentTabs ?? []).filter((id) => id !== tabId);
      session.claimedTabs = (session.claimedTabs ?? []).filter((id) => id !== tabId);
      delete session.tabOrigins[String(tabId)];
      if (session.activeTabId === tabId) session.activeTabId = null;
      if (session.agentTabs.length === 0 && session.claimedTabs.length === 0) {
        delete this.store.state.sessions[sessionId];
        this.activeTabsBySession.delete(sessionId);
      }
      dirty = true;
    }
    if (dirty) await this.store.save();
    if (typeof removeInfo?.windowId === "number" && !removeInfo.isWindowClosing) {
      await this.syncAdeGroupCollapse(removeInfo.windowId).catch(() => {});
    }
  }

  async consolidateManagedGroups() {
    if (!chrome.tabGroups?.query || !chrome.tabs?.query) return;
    await this.withAdeGroupLock(async () => {
      await this.store.ready;
      const allGroups = await chrome.tabGroups.query({}).catch(() => []);
      const managedByWindow = new Map();
      for (const group of allGroups) {
        if (!isManagedGroupTitle(group.title) || typeof group.windowId !== "number") continue;
        const list = managedByWindow.get(group.windowId) ?? [];
        list.push(group);
        managedByWindow.set(group.windowId, list);
      }
      const now = Date.now();
      let changed = false;
      for (const [windowId, groups] of managedByWindow) {
        const preferred =
          groups.find((g) => g.title === ADE_GROUP_TITLE && g.id === this.store.state.adeGroupIds[String(windowId)]) ??
          groups.find((g) => g.title === ADE_GROUP_TITLE) ??
          groups.reduce((min, g) => (g.id < min.id ? g : min), groups[0]);
        const primaryGroupId = preferred.id;
        for (const group of groups) {
          const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
          const tabIds = tabs.filter(hasTabId).map((t) => t.id);
          for (const tabId of tabIds) {
            if (group.title === "✅ Open Browser Use") {
              this.store.markDeliverable([tabId]);
              changed = true;
            } else if (group.title !== ADE_GROUP_TITLE) {
              const owner = await this.store.findSessionByTab(tabId);
              if (!owner && !this.store.isDeliverable(tabId)) {
                this.store.state.orphanAgentTabs[String(tabId)] = now;
                changed = true;
              }
            }
          }
          if (group.id !== primaryGroupId && tabIds.length > 0) {
            await editTabs(() => chrome.tabs.group({ groupId: primaryGroupId, tabIds })).catch(() => {});
          }
        }
        this.store.state.adeGroupIds[String(windowId)] = primaryGroupId;
        changed = true;
        await this.updateAdeGroupMetadata(primaryGroupId, { expand: false });
      }
      if (changed) await this.store.save();
    });
  }

  async activeSessions(params) {
    if (Array.isArray(params?.session_ids)) {
      this.connectedSessions = new Set(params.session_ids.filter((id) => typeof id === "string"));
      for (const sessionId of this.connectedSessions) {
        this.cancelDisconnectCleanup(sessionId);
      }
    }
    return { count: this.connectedSessions.size };
  }

  cancelDisconnectCleanup(sessionId) {
    const timer = this.disconnectTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.disconnectTimers.delete(sessionId);
    }
  }

  async sessionDisconnected(params) {
    const sessionId = typeof params?.session_id === "string" ? params.session_id : null;
    if (!sessionId) return { scheduled: false };
    this.connectedSessions.delete(sessionId);
    this.cancelDisconnectCleanup(sessionId);
    const delayMs =
      typeof params?.graceMs === "number" && params.graceMs >= 0 ? params.graceMs : DISCONNECT_GRACE_MS;
    if (delayMs === 0) {
      await this.cleanupSession(sessionId);
      return { cleaned: true };
    }
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(sessionId);
      void this.cleanupSession(sessionId).catch(() => {});
    }, delayMs);
    this.disconnectTimers.set(sessionId, timer);
    return { scheduled: true };
  }

  async cleanupSession(sessionId) {
    await this.store.ready;
    if (this.connectedSessions.has(sessionId)) return 0;
    const session = this.store.state.sessions[sessionId];
    if (!session) return 0;
    const tabs = await this.getSessionTabs(sessionId);
    const toClose = [];
    const remainingAgent = [];
    const affectedWindows = new Set();
    for (const tab of tabs) {
      if (!hasTabId(tab)) continue;
      if (session.tabOrigins?.[String(tab.id)] !== "agent") continue;
      if (this.store.isDeliverable(tab.id) || tab.active) {
        remainingAgent.push(tab.id);
        continue;
      }
      toClose.push(tab.id);
      if (typeof tab.windowId === "number") affectedWindows.add(tab.windowId);
    }
    await this.detachMany([...toClose, ...(session.claimedTabs ?? [])]);
    await Promise.allSettled(toClose.map((tabId) => editTabs(() => chrome.tabs.remove(tabId))));
    this.activeTabsBySession.delete(sessionId);
    if (remainingAgent.length === 0) {
      await this.store.removeSession(sessionId);
    } else {
      session.agentTabs = remainingAgent;
      session.claimedTabs = [];
      for (const tabId of toClose) delete session.tabOrigins[String(tabId)];
      await this.store.save();
    }
    for (const windowId of affectedWindows) {
      await this.syncAdeGroupCollapse(windowId).catch(() => {});
    }
    return toClose.length;
  }

  async sweepOrphans(params = {}) {
    await this.store.ready;
    const now = typeof params.now === "number" ? params.now : Date.now();
    const maxIdleMs =
      typeof params.maxIdleMs === "number" && params.maxIdleMs >= 0
        ? params.maxIdleMs
        : ORPHAN_SESSION_IDLE_MS;
    let closed = 0;
    for (const [sessionId, session] of Object.entries({ ...this.store.state.sessions })) {
      if (this.connectedSessions.has(sessionId)) continue;
      if (this.disconnectTimers.has(sessionId)) continue;
      const lastAt = typeof session.lastActivityAt === "number" ? session.lastActivityAt : 0;
      if (now - lastAt < maxIdleMs) continue;
      closed += await this.cleanupSession(sessionId);
    }
    const orphanIds = [];
    const affectedWindows = new Set();
    let orphanDirty = false;
    for (const [key, markedAt] of Object.entries({ ...this.store.state.orphanAgentTabs })) {
      const tabId = Number(key);
      if (!Number.isInteger(tabId) || this.store.isDeliverable(tabId)) {
        delete this.store.state.orphanAgentTabs[key];
        orphanDirty = true;
        continue;
      }
      const owner = await this.store.findSessionByTab(tabId);
      if (owner) {
        delete this.store.state.orphanAgentTabs[key];
        orphanDirty = true;
        continue;
      }
      if (now - Number(markedAt) < maxIdleMs) continue;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        delete this.store.state.orphanAgentTabs[key];
        orphanDirty = true;
        continue;
      }
      if (tab.active) continue;
      orphanIds.push(tabId);
      if (typeof tab.windowId === "number") affectedWindows.add(tab.windowId);
    }
    if (orphanIds.length > 0) {
      await this.detachMany(orphanIds);
      await Promise.allSettled(orphanIds.map((tabId) => editTabs(() => chrome.tabs.remove(tabId))));
      for (const tabId of orphanIds) {
        delete this.store.state.orphanAgentTabs[String(tabId)];
      }
      closed += orphanIds.length;
      orphanDirty = true;
    }
    if (orphanDirty) await this.store.save();
    for (const windowId of affectedWindows) {
      await this.syncAdeGroupCollapse(windowId).catch(() => {});
    }
    return { closed };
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
    const canDeferNavigate = Boolean(url && typeof chrome.tabs?.update === "function");
    let watch = !canDeferNavigate && url && params.wait ? watchTabLoad() : null;
    let chromeTab;
    try {
      const preferredWindowId = await this.sessionWindowId(session.sessionId);
      chromeTab = await editTabs(() => createBackgroundTab(canDeferNavigate ? null : url, preferredWindowId));
      await editTabs(() => this.ensureSessionGroup(session.sessionId, chromeTab.id, "agent"));
      if (canDeferNavigate) {
        if (params.wait) watch = watchTabLoad();
        const updated = await chrome.tabs.update(chromeTab.id, { url });
        if (hasTabId(updated)) chromeTab = updated;
      }
    } catch (error) {
      watch?.stop();
      if (hasTabId(chromeTab)) await chrome.tabs.remove(chromeTab.id).catch(() => {});
      throw error;
    }
    await this.setSessionActiveTab(session.sessionId, chromeTab.id);
    if (!watch) return { ...toBrowserTab(chromeTab), ...(url && !chromeTab.url ? { url } : {}), active: true };
    const loaded = await watch.wait(chromeTab.id, timeoutFrom(params), canDeferNavigate ? "about:blank" : null, () => this.takeBlockedDownload(url));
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
      if (REFUSED_CDP_METHODS.has(command.method)) {
        throw new Error(`Refused: ${command.method} steals Brave window focus`);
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
    for (const [sessionId, session] of Object.entries(this.store.state.sessions)) {
      for (const tabId of session.agentTabs ?? []) owners.set(tabId, sessionId);
      for (const tabId of session.claimedTabs ?? []) owners.set(tabId, sessionId);
    }
    return tabs.map((tab) => {
      const sessionId = owners.get(tab.id);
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
    const owner = await this.store.findSessionByTab(tabId);
    const origin = owner?.session.tabOrigins?.[String(tabId)] === "agent" ? "agent" : "user";
    if (owner && owner.sessionId !== session.sessionId) {
      if (params.takeOver !== owner.sessionId) {
        throw new Error(`Tab ${tabId} is already part of browser session ${owner.sessionId}`);
      }
      delete owner.session.tabOrigins?.[String(tabId)];
      owner.session.agentTabs = (owner.session.agentTabs ?? []).filter((id) => id !== tabId);
      owner.session.claimedTabs = (owner.session.claimedTabs ?? []).filter((id) => id !== tabId);
      if (owner.session.activeTabId === tabId) owner.session.activeTabId = null;
      await this.store.save();
      await this.detachTab(tabId).catch(() => {});
    }
    if (origin === "agent") {
      await editTabs(() => this.ensureSessionGroup(session.sessionId, tab.id, origin));
    } else {
      if (grouped && owner && chrome.tabs.ungroup) {
        const group = await chrome.tabGroups?.get(tab.groupId).catch(() => null);
        if (group && isManagedGroupTitle(group.title)) {
          await editTabs(() => chrome.tabs.ungroup(tabId)).catch(() => {});
        }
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
        if (sessionState.tabOrigins[String(tab.id)] === "agent") {
          deliverableTabs.push(tab.id);
        } else {
          userTabsToRelease.push(tab.id);
        }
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
    const affectedWindows = new Set(tabs.map((tab) => tab.windowId).filter((id) => typeof id === "number"));
    await Promise.allSettled(agentTabsToClose.map((tabId) => editTabs(() => chrome.tabs.remove(tabId))));
    const claimed = new Set(sessionState.claimedTabs);
    const agentOwned = new Set(sessionState.agentTabs);
    if (chrome.tabs.ungroup) {
      const candidates = userTabsToRelease.filter((tabId) => !claimed.has(tabId));
      for (const tabId of candidates) {
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab || typeof tab.groupId !== "number" || tab.groupId === -1) continue;
        const group = await chrome.tabGroups?.get(tab.groupId).catch(() => null);
        if (group && isManagedGroupTitle(group.title)) {
          await editTabs(() => chrome.tabs.ungroup(tabId)).catch(() => {});
        }
      }
    }
    if (deliverableTabs.length > 0) {
      await this.moveToDeliverables(deliverableTabs);
    }
    for (const tabId of [...agentTabsToClose, ...userTabsToRelease, ...deliverableTabs]) {
      delete sessionState.tabOrigins[String(tabId)];
      claimed.delete(tabId);
      agentOwned.delete(tabId);
    }
    sessionState.claimedTabs = [...claimed];
    sessionState.agentTabs = [...agentOwned];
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
    for (const windowId of affectedWindows) {
      await this.syncAdeGroupCollapse(windowId).catch(() => {});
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
      if (REFUSED_CDP_METHODS.has(params.method)) {
        throw new Error(`Refused: ${params.method} steals Brave window focus`);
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

  async sessionWindowId() {
    await this.store.ready;
    if (chrome.tabGroups?.query) {
      const groups = await chrome.tabGroups.query({}).catch(() => []);
      const existing = groups.find((g) => isManagedGroupTitle(g.title) && typeof g.windowId === "number");
      if (existing) return existing.windowId;
    }
    for (const groupId of Object.values(this.store.state.adeGroupIds)) {
      if (typeof groupId !== "number") continue;
      const group = await chrome.tabGroups?.get(groupId).catch(() => null);
      if (typeof group?.windowId === "number") return group.windowId;
    }
    return null;
  }

  async ensureSessionGroup(sessionId, tabId, origin) {
    const session = await this.store.getSession(sessionId, { touch: true });
    await this.ensureAdeGroup([tabId], { expand: false });
    if (!session.agentTabs.includes(tabId)) session.agentTabs.push(tabId);
    session.tabOrigins[String(tabId)] = origin;
    delete this.store.state.orphanAgentTabs[String(tabId)];
    await this.store.save();
  }

  async ensureAdeGroup(tabIds, { expand = false } = {}) {
    if (!Array.isArray(tabIds) || tabIds.length === 0) return;
    await this.withAdeGroupLock(async () => {
      await this.store.ready;
      const tabRecords = await Promise.all(tabIds.map((id) => chrome.tabs.get(id).catch(() => null)));
      const tabsByWindow = new Map();
      for (const tab of tabRecords) {
        if (!hasTabId(tab) || typeof tab.windowId !== "number") continue;
        const list = tabsByWindow.get(tab.windowId) ?? [];
        list.push(tab.id);
        tabsByWindow.set(tab.windowId, list);
      }
      if (tabsByWindow.size === 0) return;

      for (const [windowId, windowTabIds] of tabsByWindow) {
        const storedGroupId = this.store.state.adeGroupIds[String(windowId)];
        const windowGroups = chrome.tabGroups?.query
          ? await chrome.tabGroups.query({ windowId }).catch(() => [])
          : [];
        const managedGroups = windowGroups.filter(
          (g) => (typeof g.windowId !== "number" || g.windowId === windowId) && isManagedGroupTitle(g.title)
        );
        let primaryGroupId = null;
        if (managedGroups.length > 0) {
          const preferred =
            managedGroups.find((g) => g.title === ADE_GROUP_TITLE && g.id === storedGroupId) ??
            managedGroups.find((g) => g.title === ADE_GROUP_TITLE) ??
            managedGroups.reduce((min, g) => (g.id < min.id ? g : min), managedGroups[0]);
          primaryGroupId = preferred.id;
          for (const group of managedGroups) {
            const isLegacyDeliverable = group.title === "✅ Open Browser Use";
            if (group.id === primaryGroupId && !isLegacyDeliverable) continue;
            const dupTabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
            const dupTabIds = dupTabs.filter(hasTabId).map((t) => t.id);
            if (isLegacyDeliverable && dupTabIds.length > 0) {
              this.store.markDeliverable(dupTabIds);
            }
            if (group.id !== primaryGroupId && dupTabIds.length > 0) {
              await chrome.tabs.group({ groupId: primaryGroupId, tabIds: dupTabIds }).catch(() => {});
            }
          }
        } else if (typeof storedGroupId === "number") {
          const cached = await chrome.tabGroups?.get(storedGroupId).catch(() => null);
          if (cached && cached.windowId === windowId) primaryGroupId = storedGroupId;
        }

        if (typeof primaryGroupId === "number") {
          try {
            await chrome.tabs.group({ groupId: primaryGroupId, tabIds: windowTabIds });
          } catch (err) {
            if (/cannot be edited right now/i.test(String(err?.message ?? err))) throw err;
            primaryGroupId = null;
          }
        }
        if (typeof primaryGroupId !== "number") {
          primaryGroupId = await chrome.tabs.group({ tabIds: windowTabIds, createProperties: { windowId } });
        }
        this.store.state.adeGroupIds[String(windowId)] = primaryGroupId;
        await this.updateAdeGroupMetadata(primaryGroupId, { expand });
      }
      await this.store.save();
    });
  }

  async updateAdeGroupMetadata(groupId, { expand = false } = {}) {
    if (!chrome.tabGroups?.update) return;
    // Why: the shared ADE group stays collapsed unless expanded for a deliverable or holding the user's active tab.
    const groupTabs = await chrome.tabs.query({ groupId }).catch(() => []);
    const userIsViewingGroup = groupTabs.some((tab) => tab.active);
    const hasDeliverables = groupTabs.some((tab) => this.store.isDeliverable(tab.id));
    const wantCollapsed = !(expand || userIsViewingGroup || hasDeliverables);
    const current = await chrome.tabGroups.get(groupId).catch(() => null);
    if (
      current &&
      current.title === ADE_GROUP_TITLE &&
      current.color === ADE_GROUP_COLOR &&
      current.collapsed === wantCollapsed
    ) {
      return;
    }
    await chrome.tabGroups
      .update(groupId, {
        title: ADE_GROUP_TITLE,
        color: ADE_GROUP_COLOR,
        collapsed: wantCollapsed
      })
      .catch(() => {});
  }

  async syncAdeGroupCollapse(windowId) {
    await this.withAdeGroupLock(async () => {
      await this.store.ready;
      const groupId = this.store.state.adeGroupIds[String(windowId)];
      if (typeof groupId !== "number") return;
      const group = await chrome.tabGroups?.get(groupId).catch(() => null);
      if (!group) {
        delete this.store.state.adeGroupIds[String(windowId)];
        await this.store.save();
        return;
      }
      await this.updateAdeGroupMetadata(groupId, { expand: false });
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
    const liveAgent = (
      await Promise.all((session.agentTabs ?? []).map((tabId) => chrome.tabs.get(tabId).catch(() => null)))
    ).filter((tab) => hasTabId(tab) && !tab.url?.startsWith("chrome://"));
    const seen = new Set(liveAgent.map((tab) => tab.id));
    const liveClaimed = (
      await Promise.all((session.claimedTabs ?? []).map((tabId) => chrome.tabs.get(tabId).catch(() => null)))
    ).filter((tab) => hasTabId(tab) && !seen.has(tab.id));
    let dirty = false;
    if (liveAgent.length !== (session.agentTabs ?? []).length) {
      session.agentTabs = liveAgent.map((tab) => tab.id);
      dirty = true;
    }
    if (liveClaimed.length !== (session.claimedTabs ?? []).length) {
      session.claimedTabs = liveClaimed.map((tab) => tab.id);
      dirty = true;
    }
    if (dirty) await this.store.save();
    return [...liveAgent, ...liveClaimed];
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
    this.cancelDisconnectCleanup(params.session_id);
    await this.store.getSession(params.session_id, { touch: true });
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
    await this.store.ready;
    this.store.markDeliverable(tabIds);
    await this.ensureAdeGroup(tabIds, { expand: true });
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
  if (typeof windowId !== "number") {
    throw new Error("Brave has no open normal window; open a Brave window first (creating a window steals focus on macOS)");
  }
  const tab = await chrome.tabs.create({ active: false, url: url ?? "about:blank", windowId });
  if (!hasTabId(tab)) {
    throw new Error("Created Chrome tab has no id");
  }
  return tab;
}

async function chooseWindowId(preferredWindowId = null) {
  const windows = (await chrome.windows.getAll({ windowTypes: ["normal"] }))
    .filter((win) => typeof win.id === "number" && !win.alwaysOnTop);
  const visible = windows.filter((win) => win.state !== "minimized");
  const pool = visible.length > 0 ? visible : windows;
  const pick =
    pool.find((win) => win.id === preferredWindowId) ??
    pool.find((win) => win.focused) ??
    pool[0];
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
      void backend.sweepOrphans().catch(() => {});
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
