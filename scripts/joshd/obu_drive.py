#!/usr/bin/env python3
"""Background-tab proof for agent-tabs / Open Browser Use (joshd/brave fork).

Usage: obu_drive.py SOCKET PAGE_URL OUT_DIR
Two agent sessions run at once. Each opens a background tab next to the user's
active tab, fills the form with trusted CDP input, takes a screenshot and a short
recording. Then the quiet path (no debugger) edits the page. Prints JSON.
"""
import json, os, sys, threading, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from agent_tabs import Tabs  # noqa: E402

SOCK, URL, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
# headless tests force detach-after-each-step; live Brave auto-detects the silent switch
SILENT = {"auto": None, "1": True, "0": False}[os.environ.get("OBU_TEST_SILENT", "0")]
os.makedirs(OUT, exist_ok=True)
STATE = "({result:document.getElementById('result').textContent, log:document.getElementById('log').textContent.trim().split('\\n'), visibility:document.visibilityState, hasFocus:document.hasFocus()})"


def timed(stats, name, fn, *a, **k):
    t0 = time.perf_counter()
    r = fn(*a, **k)
    stats.setdefault(name, []).append(round((time.perf_counter() - t0) * 1000, 1))
    return r


def agent(name, results):
    stats = {}
    try:
        t = Tabs(f"bgtest-{name}", SOCK, silent=SILENT)
        t.name(f"BG {name} - OBU")
        tab = timed(stats, "open", t.open)["id"]
        timed(stats, "navigate", t.navigate, tab, f"{URL}?agent={name}")
        timed(stats, "type_trusted", t.type_trusted, tab, "#name", f"Agent {name}")
        timed(stats, "select_quiet", t.select, tab, "#plan", "Pro")
        timed(stats, "click_trusted", t.click_trusted, tab, "#agree")
        timed(stats, "click_trusted", t.click_trusted, tab, "#go")
        timed(stats, "quiet_read", t.read, tab, "#result")
        shot = timed(stats, "screenshot", t.screenshot, tab, os.path.join(OUT, f"agent-{name}.png"))
        page = timed(stats, "eval", t.eval, tab, STATE)
        rec = {}
        if name == "A":
            # make the page change while recording so frames arrive
            t.eval(tab, "window.__tick=setInterval(()=>{document.getElementById('result').textContent='tick '+Date.now()},100)")
            rec = timed(stats, "record_3s", t.record, tab, os.path.join(OUT, "agent-A.mp4"), 3.0)
            t.eval(tab, "clearInterval(window.__tick)")
        results[name] = {"tab": tab, **page, "screenshot": shot, "record": rec, "ms": stats}
    except Exception as e:  # report, don't hide
        results[name] = {"error": repr(e), "ms": stats}


def main():
    probe = Tabs("bgtest-probe", SOCK, silent=SILENT)
    info = probe.call("getInfo")
    before = probe.user_tabs()
    results = {}
    t0 = time.perf_counter()
    threads = [threading.Thread(target=agent, args=(n, results)) for n in ("A", "B")]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    parallel = round(time.perf_counter() - t0, 2)

    quiet = {}
    if "tab" in results.get("A", {}):
        q = Tabs("bgtest-A", SOCK, silent=SILENT)
        tab = results["A"]["tab"]
        stats = {}
        timed(stats, "quiet_fill", q.fill, tab, "#notes", "filled without debugger")
        timed(stats, "quiet_click", q.click, tab, "#far")
        snap = timed(stats, "quiet_snapshot", q.snapshot, tab, 12)
        quiet = {
            "visibility": snap["visibility"], "hasFocus": snap["hasFocus"],
            "notes": next((e.get("value") for e in snap["elements"] if e.get("id") == "notes"), None),
            "result_line": [l for l in snap["text"].splitlines() if "pressed" in l],
            "log_tail": [l for l in snap["text"].splitlines() if "trusted=" in l][-3:],
            "ms": stats,
        }
    after = probe.user_tabs()
    print(json.dumps({"extension": info.get("metadata"), "user_tabs_before": before, "user_tabs_after": after,
                      "agents": results, "parallel_seconds": parallel, "quiet_path": quiet}, indent=2))
    for n in ("A", "B"):
        try:
            Tabs(f"bgtest-{n}", SOCK, silent=SILENT).finalize()
        except Exception:
            pass


if __name__ == "__main__":
    main()
