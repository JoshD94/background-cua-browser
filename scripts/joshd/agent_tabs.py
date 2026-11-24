#!/usr/bin/env python3
"""agent-tabs: a small, stable CLI + Python SDK over Open Browser Use.

It drives tabs in a Chromium browser (Brave, Chrome) through the Open Browser Use
extension and its native host, without focusing the browser, switching tabs or
moving the pointer.

Two action paths:
  quiet  chrome.scripting DOM primitives. No debugger, so no "started debugging
         this browser" infobar. Events are synthetic (isTrusted=false).
  cdp    chrome.debugger (CDP). Trusted input, screenshots, recording, eval.
         Shows the infobar unless the browser runs with
         --silent-debugger-extension-api. Without that switch agent-tabs detaches
         right after each CDP step, so the bar only flashes.

Every command prints one JSON object on stdout. Exit 0 on success, 1 on error
({"error": ...}). Python 3.9+ stdlib only.

CLI (session = one agent task; reuse it for every call in that task):
  agent-tabs status
  agent-tabs user-tabs                         all tabs (id, windowId, active, url, title, group)
  agent-tabs open  -s S [URL]                  new background tab in the S agent group
  agent-tabs claim -s S TAB                    adopt an existing (user) tab into S
  agent-tabs tabs  -s S                        tabs owned by S
  agent-tabs navigate -s S TAB URL
  agent-tabs snapshot -s S TAB [--limit N]     quiet: text + numbered interactive elements
  agent-tabs read  -s S TAB [SELECTOR]         quiet: innerText/value
  agent-tabs fill  -s S TAB SELECTOR VALUE     quiet; --trusted types via CDP instead
  agent-tabs click -s S TAB SELECTOR           quiet; --trusted clicks via CDP instead
  agent-tabs select -s S TAB SELECTOR VALUE    quiet
  agent-tabs check -s S TAB SELECTOR [true|false]
  agent-tabs eval  -s S TAB EXPRESSION         cdp Runtime.evaluate (returnByValue)
  agent-tabs screenshot -s S TAB OUT.png [--full]
  agent-tabs record -s S TAB OUT.mp4 --seconds N   cdp screencast -> ffmpeg (frames dir if no ffmpeg)
  agent-tabs cdp   -s S TAB METHOD [JSON]      raw CDP
  agent-tabs finalize -s S [--keep TAB:handoff|deliverable ...]   close agent tabs, release claimed ones
SELECTOR is a CSS selector or "#N" (index from snapshot).
"""
import argparse, base64, glob, json, os, shutil, socket, struct, subprocess, sys, tempfile, time

SOCKET_DIR = os.environ.get("OBU_SOCKET_DIR", "/tmp/open-browser-use")


class ObuError(RuntimeError):
    pass


def _silent_debugger_enabled():
    """True when a running browser was started with --silent-debugger-extension-api."""
    if os.environ.get("AGENT_TABS_SILENT") in ("0", "1"):
        return os.environ["AGENT_TABS_SILENT"] == "1"
    try:
        out = subprocess.run(["ps", "-axo", "command"], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return False
    return any("--silent-debugger-extension-api" in line and "--type=" not in line for line in out.splitlines())


def find_socket(timeout=0.8):
    """Newest live native-host socket (each connected browser profile runs one host)."""
    explicit = os.environ.get("OBU_SOCKET")
    if explicit:
        return explicit
    paths = sorted(glob.glob(os.path.join(SOCKET_DIR, "*.sock")), key=os.path.getmtime, reverse=True)
    for path in paths:
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(timeout)
            s.connect(path)
            s.close()
            return path
        except OSError:
            continue
    raise ObuError("no Open Browser Use host is connected; is the browser running with the extension?")


class Tabs:
    """One agent session. Thread-safe enough for one thread; use one Tabs per thread."""

    def __init__(self, session="agent-tabs", socket_path=None, timeout=15.0, silent=None):
        self.session = session
        self.turn = f"{session}-{int(time.time() * 1000)}"
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(socket_path or find_socket())
        self.next_id = 0
        self.events = []
        self.silent = _silent_debugger_enabled() if silent is None else silent
        self._attached = set()

    # transport
    def _read(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ObuError("native host closed the connection")
            buf += chunk
        return buf

    def _read_message(self):
        size = struct.unpack("<I", self._read(4))[0]
        return json.loads(self._read(size))

    def call(self, _method, **params):
        self.next_id += 1
        rid = self.next_id
        params.setdefault("session_id", self.session)
        params.setdefault("turn_id", self.turn)
        payload = json.dumps({"jsonrpc": "2.0", "id": rid, "method": _method, "params": params}).encode()
        self.sock.sendall(struct.pack("<I", len(payload)) + payload)
        while True:
            msg = self._read_message()
            if msg.get("id") == rid:
                if "error" in msg:
                    err = msg["error"]
                    raise ObuError(f"{_method}: " + (err.get("message") if isinstance(err, dict) else str(err)))
                return msg.get("result")
            if msg.get("method"):
                self.events.append(msg)

    def pump(self, seconds):
        """Collect notifications (CDP events) for a while."""
        end = time.time() + seconds
        while time.time() < end:
            self.sock.settimeout(max(0.01, end - time.time()))
            try:
                msg = self._read_message()
            except socket.timeout:
                break
            if msg.get("method"):
                self.events.append(msg)
        self.sock.settimeout(15.0)

    # tabs and sessions
    def user_tabs(self):
        return self.call("getUserTabs")

    def tabs(self):
        return self.call("getTabs")

    def name(self, title):
        return self.call("nameSession", name=title)

    def open(self, url=None):
        tab = self.call("createTab")
        if url:
            self.navigate(tab["id"], url)
        return tab

    def claim(self, tab_id):
        return self.call("claimUserTab", tabId=int(tab_id))

    def finalize(self, keep=()):
        self._attached.clear()
        return self.call("finalizeTabs", keep=[{"tabId": int(t), "status": s} for t, s in keep])

    # quiet path (no debugger)
    def quiet(self, tab_id, action, selector=None, value=None, limit=200):
        return self.call("quietAction", tabId=int(tab_id), action=action, selector=selector, value=value, limit=limit)

    def snapshot(self, tab_id, limit=200):
        return self.quiet(tab_id, "snapshot", limit=limit)

    def read(self, tab_id, selector=None):
        return self.quiet(tab_id, "read", selector)

    def fill(self, tab_id, selector, value):
        return self.quiet(tab_id, "fill", selector, value)

    def click(self, tab_id, selector):
        return self.quiet(tab_id, "click", selector)

    def select(self, tab_id, selector, value):
        return self.quiet(tab_id, "select", selector, value)

    def check(self, tab_id, selector, value=True):
        return self.quiet(tab_id, "check", selector, value)

    # cdp path
    def _attach(self, tab_id):
        if tab_id in self._attached:
            return
        self.call("attach", tabId=tab_id)
        self._attached.add(tab_id)
        try:  # keeps focus-dependent pages working in a background tab
            self.call("executeCdp", target={"tabId": tab_id}, method="Emulation.setFocusEmulationEnabled",
                      commandParams={"enabled": True})
        except ObuError:
            pass

    def release(self, tab_id):
        """Detach the debugger (clears the infobar) unless the browser is silent."""
        if self.silent or tab_id not in self._attached:
            return
        self._attached.discard(tab_id)
        try:
            self.call("detach", tabId=tab_id)
        except ObuError:
            pass

    def cdp(self, tab_id, method, params=None, keep=False):
        tab_id = int(tab_id)
        self._attach(tab_id)
        try:
            return self.call("executeCdp", target={"tabId": tab_id}, method=method, commandParams=params or {})
        finally:
            if not keep:
                self.release(tab_id)

    def eval(self, tab_id, expression, keep=False):
        r = self.cdp(tab_id, "Runtime.evaluate",
                     {"expression": expression, "returnByValue": True, "awaitPromise": True}, keep=keep)
        if r.get("exceptionDetails"):
            raise ObuError(r["exceptionDetails"].get("text", "evaluation failed"))
        return r.get("result", {}).get("value")

    def navigate(self, tab_id, url, wait=True, timeout=20):
        tab_id = int(tab_id)
        self.cdp(tab_id, "Page.navigate", {"url": url}, keep=True)
        if wait:
            end = time.time() + timeout
            while time.time() < end:
                try:
                    if self.eval(tab_id, "document.readyState", keep=True) == "complete":
                        break
                except ObuError:
                    pass
                time.sleep(0.1)
        self.release(tab_id)
        return {"tabId": tab_id, "url": url}

    def _center(self, tab_id, selector):
        sel = json.dumps(selector)
        expr = ("(()=>{const q=%s;let el=/^#\\d+$/.test(q)?null:document.querySelector(q);"
                "if(!el){const all=[...document.querySelectorAll(\"a[href],button,input,select,textarea,[contenteditable=''],[contenteditable='true'],[role=button],[role=link],[role=checkbox],[role=textbox]\")].filter(e=>!e.disabled);el=all[Number(q.slice(1))];}"
                "if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});"
                "const r=el.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()") % sel
        point = self.eval(tab_id, expr, keep=True)
        if not point:
            raise ObuError(f"no element for {selector}")
        return point

    def click_trusted(self, tab_id, selector):
        tab_id = int(tab_id)
        x, y = self._center(tab_id, selector)
        for kind in ("mousePressed", "mouseReleased"):
            self.cdp(tab_id, "Input.dispatchMouseEvent",
                     {"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1}, keep=True)
        self.release(tab_id)
        return {"clicked": selector, "x": x, "y": y}

    def type_trusted(self, tab_id, selector, text, clear=True):
        tab_id = int(tab_id)
        self.click_trusted_keep(tab_id, selector)
        if clear:
            self.eval(tab_id, "document.activeElement && document.activeElement.select && document.activeElement.select()", keep=True)
        self.cdp(tab_id, "Input.insertText", {"text": text}, keep=True)
        self.release(tab_id)
        return {"typed": selector}

    def click_trusted_keep(self, tab_id, selector):
        x, y = self._center(tab_id, selector)
        for kind in ("mousePressed", "mouseReleased"):
            self.cdp(tab_id, "Input.dispatchMouseEvent",
                     {"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1}, keep=True)

    def screenshot(self, tab_id, path, full=False):
        tab_id = int(tab_id)
        params = {"format": "png"}
        if full:
            params["captureBeyondViewport"] = True
        r = self.cdp(tab_id, "Page.captureScreenshot", params)
        data = base64.b64decode(r["data"])
        with open(path, "wb") as f:
            f.write(data)
        return {"path": path, "bytes": len(data)}

    def record(self, tab_id, path, seconds=5.0, fps=10, max_width=1280):
        """Screencast a tab (works while it is a background tab) into an mp4."""
        tab_id = int(tab_id)
        frames_dir = tempfile.mkdtemp(prefix="agent-tabs-rec-")
        self._attach(tab_id)
        self.events.clear()
        self.call("executeCdp", target={"tabId": tab_id}, method="Page.startScreencast",
                  commandParams={"format": "jpeg", "quality": 80, "maxWidth": max_width, "everyNthFrame": 1})
        frames, end = [], time.time() + seconds
        last_frame = None
        next_tick = time.time()
        try:
            while time.time() < end:
                self.pump(0.05)
                for msg in self.events:
                    p = msg.get("params", {})
                    if msg.get("method") == "onCDPEvent" and p.get("method") == "Page.screencastFrame" \
                            and p.get("source", {}).get("tabId") == tab_id:
                        frame = p["params"]
                        last_frame = base64.b64decode(frame["data"])
                        self.call("executeCdp", target={"tabId": tab_id}, method="Page.screencastFrameAck",
                                  commandParams={"sessionId": frame["sessionId"]})
                        frames.append(time.time())
                self.events.clear()
                # constant-rate output: repeat the newest frame (screencast only sends on change)
                while last_frame is not None and time.time() >= next_tick:
                    with open(os.path.join(frames_dir, f"{len(os.listdir(frames_dir)):05d}.jpg"), "wb") as f:
                        f.write(last_frame)
                    next_tick += 1.0 / fps
        finally:
            try:
                self.call("executeCdp", target={"tabId": tab_id}, method="Page.stopScreencast", commandParams={})
            except ObuError:
                pass
            self.release(tab_id)
        written = len(os.listdir(frames_dir))
        ffmpeg = shutil.which("ffmpeg") or next(
            (p for p in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg") if os.path.exists(p)), None)
        if written and ffmpeg and path.endswith(".mp4"):
            cmd = [ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", os.path.join(frames_dir, "%05d.jpg"),
                   "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", path]
            done = subprocess.run(cmd, capture_output=True, text=True)
            if done.returncode == 0:
                shutil.rmtree(frames_dir)
                return {"path": path, "frames_received": len(frames), "frames_written": written}
            return {"frames_dir": frames_dir, "frames_received": len(frames), "frames_written": written,
                    "ffmpeg_error": done.stderr[-500:]}
        return {"frames_dir": frames_dir, "frames_received": len(frames), "frames_written": written}


def _parse_keep(values):
    out = []
    for v in values or []:
        tab, _, status = v.partition(":")
        out.append((int(tab), status or "handoff"))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(prog="agent-tabs", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command")
    ap.add_argument("args", nargs="*")
    ap.add_argument("-s", "--session", default=os.environ.get("AGENT_TABS_SESSION", "agent-tabs"))
    ap.add_argument("--socket")
    ap.add_argument("--trusted", action="store_true")
    ap.add_argument("--full", action="store_true")
    ap.add_argument("--seconds", type=float, default=5.0)
    ap.add_argument("--limit", type=int, default=200)
    ap.add_argument("--keep", action="append")
    ap.add_argument("--title")
    a = ap.parse_intermixed_args(argv)
    c, x = a.command, a.args
    try:
        t = Tabs(a.session, a.socket)
        if a.title:
            t.name(a.title)
        if c == "status":
            r = {"socket": t.sock.getpeername(), "silent_debugger": t.silent, "info": t.call("getInfo")}
        elif c == "user-tabs":
            r = t.user_tabs()
        elif c == "tabs":
            r = t.tabs()
        elif c == "open":
            r = t.open(x[0] if x else None)
        elif c == "claim":
            r = t.claim(x[0])
        elif c == "navigate":
            r = t.navigate(x[0], x[1])
        elif c == "snapshot":
            r = t.snapshot(x[0], a.limit)
        elif c == "read":
            r = t.read(x[0], x[1] if len(x) > 1 else None)
        elif c == "fill":
            r = t.type_trusted(x[0], x[1], x[2]) if a.trusted else t.fill(x[0], x[1], x[2])
        elif c == "click":
            r = t.click_trusted(x[0], x[1]) if a.trusted else t.click(x[0], x[1])
        elif c == "select":
            r = t.select(x[0], x[1], x[2])
        elif c == "check":
            r = t.check(x[0], x[1], (x[2] if len(x) > 2 else "true") != "false")
        elif c == "eval":
            r = {"value": t.eval(x[0], x[1])}
        elif c == "screenshot":
            r = t.screenshot(x[0], x[1], a.full)
        elif c == "record":
            r = t.record(x[0], x[1], a.seconds)
        elif c == "cdp":
            r = t.cdp(x[0], x[1], json.loads(x[2]) if len(x) > 2 else {})
        elif c == "finalize":
            r = t.finalize(_parse_keep(a.keep)) or {"finalized": a.session}
        else:
            raise ObuError(f"unknown command {c}")
        print(json.dumps(r if r is not None else {}, indent=None))
        return 0
    except (ObuError, OSError, IndexError, ValueError) as e:
        print(json.dumps({"error": str(e)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
