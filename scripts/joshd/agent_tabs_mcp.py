#!/usr/bin/env python3
"""MCP stdio server over agent-tabs (Python 3.9+ stdlib only).

Register on the Mac:  claude mcp add -s user browser_tabs -- python3 ~/.local/share/open-browser-use/agent_tabs_mcp.py
From another host:          claude mcp add -s user browser_tabs -- ssh -o BatchMode=yes mac 'python3 ~/.local/share/open-browser-use/agent_tabs_mcp.py'
"""
import base64, json, os, sys, tempfile, uuid
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from agent_tabs import Tabs, ObuError  # noqa: E402

INSTRUCTIONS = """browser_tabs drives tabs in the user's Brave through an extension, in the background.
It never focuses Brave, never switches his tabs and never moves the pointer.
- Start with user_tabs. Tabs with active=true are what he is looking at right now: read them freely, but only act
  on them when the task is about that page. Prefer open_tab: it opens a background tab in a collapsed agent group.
- Reuse one session per task (pass the same `session`), and call finalize when done: it closes your agent tabs and
  releases claimed ones (keep lists tabs to leave open for him).
- snapshot / read / fill / click / select / check use the quiet path (no debugger, no banner, isTrusted=false events).
  If a site ignores synthetic events, use fill/click with trusted=true (CDP input).
- screenshot and record work on background tabs. Recording writes an mp4/webm on the Mac and returns its path.
- Passwords, 2FA, payments, deleting, sending or posting need the user's explicit OK first."""

S = {"type": "string"}
I = {"type": "integer"}
B = {"type": "boolean"}


def tool(name, desc, props, required=()):
    props = {"session": {"type": "string", "description": "Task session id; same for every call in a task."}, **props}
    return {"name": name, "description": desc,
            "inputSchema": {"type": "object", "properties": props, "required": list(required), "additionalProperties": False}}


TOOLS = [
    tool("user_tabs", "List all tabs (id, windowId, active, url, title, tabGroup).", {}),
    tool("open_tab", "Open a background tab in this session's collapsed agent group.", {"url": S}),
    tool("claim_tab", "Adopt an existing tab into this session (needed before acting on it).", {"tab_id": I}, ["tab_id"]),
    tool("navigate", "Navigate a session tab and wait for load.", {"tab_id": I, "url": S}, ["tab_id", "url"]),
    tool("snapshot", "Quiet: page text plus numbered interactive elements (use '#N' as selector).",
         {"tab_id": I, "limit": I}, ["tab_id"]),
    tool("read", "Quiet: innerText/value of a selector (default body).", {"tab_id": I, "selector": S}, ["tab_id"]),
    tool("fill", "Set a field's value. Quiet by default; trusted=true types with CDP input.",
         {"tab_id": I, "selector": S, "value": S, "trusted": B}, ["tab_id", "selector", "value"]),
    tool("click", "Click an element. Quiet by default; trusted=true uses CDP mouse events.",
         {"tab_id": I, "selector": S, "trusted": B}, ["tab_id", "selector"]),
    tool("select", "Choose an <option> by value or text.", {"tab_id": I, "selector": S, "value": S},
         ["tab_id", "selector", "value"]),
    tool("check", "Set a checkbox.", {"tab_id": I, "selector": S, "value": B}, ["tab_id", "selector"]),
    tool("eval", "Evaluate JavaScript in the page (CDP) and return the value.", {"tab_id": I, "expression": S},
         ["tab_id", "expression"]),
    tool("screenshot", "PNG of the tab's viewport (works for background tabs).", {"tab_id": I, "full_page": B}, ["tab_id"]),
    tool("record", "Record the tab for N seconds into a video file on the Mac.", {"tab_id": I, "seconds": {"type": "number"}},
         ["tab_id"]),
    tool("finalize", "End the task: close agent tabs, release claimed ones. keep: [{tab_id, status: handoff|deliverable}].",
         {"keep": {"type": "array", "items": {"type": "object"}}}),
]


def run(name, a):
    t = Tabs(a.get("session") or "claude-browser-tabs")
    tab = a.get("tab_id")
    if name == "user_tabs":
        return t.user_tabs()
    if name == "open_tab":
        return t.open(a.get("url"))
    if name == "claim_tab":
        return t.claim(tab)
    if name == "navigate":
        return t.navigate(tab, a["url"])
    if name == "snapshot":
        return t.snapshot(tab, a.get("limit", 200))
    if name == "read":
        return t.read(tab, a.get("selector"))
    if name == "fill":
        return t.type_trusted(tab, a["selector"], a["value"]) if a.get("trusted") else t.fill(tab, a["selector"], a["value"])
    if name == "click":
        return t.click_trusted(tab, a["selector"]) if a.get("trusted") else t.click(tab, a["selector"])
    if name == "select":
        return t.select(tab, a["selector"], a["value"])
    if name == "check":
        return t.check(tab, a["selector"], a.get("value", True))
    if name == "eval":
        return {"value": t.eval(tab, a["expression"])}
    if name == "screenshot":
        path = os.path.join(tempfile.gettempdir(), f"agent-tabs-{uuid.uuid4().hex[:8]}.png")
        t.screenshot(tab, path, a.get("full_page", False))
        with open(path, "rb") as f:
            data = base64.b64encode(f.read()).decode()
        os.unlink(path)
        return {"__image__": data}
    if name == "record":
        out = os.path.expanduser(f"~/Library/Caches/open-browser-use/recordings/tab-{tab}-{uuid.uuid4().hex[:6]}.mp4")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        return t.record(tab, out, float(a.get("seconds", 5)))
    if name == "finalize":
        return t.finalize([(k["tab_id"], k.get("status", "handoff")) for k in a.get("keep", [])]) or {"finalized": True}
    raise ObuError(f"unknown tool {name}")


def reply(rid, result=None, error=None):
    msg = {"jsonrpc": "2.0", "id": rid}
    msg["error" if error else "result"] = error or result
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()


def main():
    for line in sys.stdin:
        if not line.strip():
            continue
        req = json.loads(line)
        rid, method = req.get("id"), req.get("method")
        if rid is None:
            continue
        if method == "initialize":
            reply(rid, {"protocolVersion": req.get("params", {}).get("protocolVersion", "2025-06-18"),
                        "capabilities": {"tools": {}}, "serverInfo": {"name": "browser_tabs", "version": "0.1.0"},
                        "instructions": INSTRUCTIONS})
        elif method == "tools/list":
            reply(rid, {"tools": TOOLS})
        elif method == "tools/call":
            p = req.get("params", {})
            try:
                r = run(p.get("name"), p.get("arguments") or {})
                if isinstance(r, dict) and "__image__" in r:
                    content = [{"type": "image", "data": r["__image__"], "mimeType": "image/png"}]
                else:
                    content = [{"type": "text", "text": json.dumps(r)}]
                reply(rid, {"content": content})
            except Exception as e:
                reply(rid, {"content": [{"type": "text", "text": f"error: {e}"}], "isError": True})
        elif method == "ping":
            reply(rid, {})
        else:
            reply(rid, error={"code": -32601, "message": f"unknown method {method}"})


if __name__ == "__main__":
    main()
