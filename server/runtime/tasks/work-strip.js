// The live strip: a small dark bar at the top middle of every screen that says what a handed-over helper is doing right now,
// while it works. "It works silently and people cannot understand what is happening."
//
//   Hermes is working in Calculator
//   Clicking · step 3 · Stop it in Agent OS
//
// Three parts, from the bottom up:
//   1. STRIP_SCRIPT      a short program for `osascript -l JavaScript` (macOS only). It draws one small panel on every screen that does not take the
//                        focus and ignores the mouse, reads one JSON line per update from its input ({ title, line, tone } or { hide: true }),
//                        and ends by itself when its input closes. That is also the safety net: if Agent OS dies, the pipe closes.
//                        It can also draw a blue frame around the front window of one app ({ frame: pid }, { frame: 0 } removes it) and a dot
//                        that glides to the place the helper acts ({ point: { x, y } }), so the person SEES which app is being controlled.
//   2. createStripProcess  starts and ends that program. One program for the whole server. A failure (no osascript, a crash, a sandbox)
//                        is silent and never touches a task. A task may restart it once.
//   3. createWorkStrip   turns the events of each handed task into the words on the strip. It shows only the KIND of a step ("Clicking",
//                        "Typing", "Searching the web"), never typed text, commands, file paths, web addresses or search words.
//
// Only macOS, only when the person's switch "Show the work" is on (the manager asks), and never in a test run unless a fake spawner is given.
import { spawnTracked } from "../process-tree.js";
import { registerShutdownTask } from "../shutdown.js";

export const DONE_SHOW_MS = 4000;
const TITLE_MAX = 80;
const LINE_MAX = 120;

// ---- the window geometry (plain functions: tested here in Node, and copied as text into the program below) ------------
// ES5 only, no back-quote and no dollar-brace inside, because they travel inside a template string to JavaScript for Automation.

// The window to put a frame around: the FIRST on-screen normal window (layer 0) of the app `pid` that is bigger than 60 x 60.
// `list` is what CGWindowListCopyWindowInfo gives, front to back (bounds, owner and layer need no permission; titles are never read).
// null when there is none, or when a normal window of ANOTHER app lies in front of it and covers it by more than 4 points in both
// directions: a frame is never drawn on top of somebody else's window.
export function pickWindow(list, pid) {
  if (!Array.isArray(list)) return null;
  var mine = null;
  var ahead = [];
  for (var i = 0; i < list.length; i++) {
    var one = list[i];
    if (!one || Number(one.kCGWindowLayer) !== 0 || !one.kCGWindowBounds) continue;
    var b = one.kCGWindowBounds;
    var r = { x: Number(b.X), y: Number(b.Y), w: Number(b.Width), h: Number(b.Height) };
    if (!isFinite(r.x) || !isFinite(r.y) || !isFinite(r.w) || !isFinite(r.h)) continue;
    if (Number(one.kCGWindowOwnerPID) === pid) {
      if (r.w <= 60 || r.h <= 60) continue;
      if (!mine) {
        mine = r;
      } else if (Math.abs(r.x - mine.x) <= 4 && Math.abs(r.w - mine.w) <= 4 && r.y <= mine.y + mine.h + 4 && mine.y <= r.y + r.h + 4) {
        // A browser in full screen is several windows on top of each other (tabs, address bar, page), all equally wide: one frame around all.
        var bottom = Math.max(mine.y + mine.h, r.y + r.h);
        mine = { x: mine.x, y: Math.min(mine.y, r.y), w: mine.w, h: bottom - Math.min(mine.y, r.y) };
      }
      continue;
    }
    // Hermes's own screen program lays a clear sheet over every whole screen: it covers nothing.
    if (one.kCGWindowOwnerName === "cua-driver") continue;
    if (!mine) ahead.push(r);
  }
  if (!mine) return null;
  for (var j = 0; j < ahead.length; j++) {
    var a = ahead[j];
    var across = Math.min(a.x + a.w, mine.x + mine.w) - Math.max(a.x, mine.x);
    var down = Math.min(a.y + a.h, mine.y + mine.h) - Math.max(a.y, mine.y);
    if (across > 4 && down > 4) return null;
  }
  return mine;
}

// CGWindow places have their zero at the top left of the PRIMARY screen; AppKit has it at the bottom left.
export function toAppKit(rect, primaryHeight) {
  return { x: rect.x, y: primaryHeight - rect.y - rect.h, w: rect.w, h: rect.h };
}

// The frame of a window that fills its screen would lie outside it and not be seen: cut to the screen (AppKit places) the middle of the window is on.
export function insideScreen(rect, screens) {
  var cx = rect.x + rect.w / 2;
  var cy = rect.y + rect.h / 2;
  for (var i = 0; i < screens.length; i++) {
    var s = screens[i];
    if (cx < s.x || cx > s.x + s.w || cy < s.y || cy > s.y + s.h) continue;
    var x = Math.max(rect.x, s.x);
    var y = Math.max(rect.y, s.y);
    return { x: x, y: y, w: Math.min(rect.x + rect.w, s.x + s.w) - x, h: Math.min(rect.y + rect.h, s.y + s.h) - y };
  }
  return rect;
}

// A process number the program may frame: a whole number above 1, or 0 for "no frame". Anything else: -1.
export function cleanFramePid(value) {
  return typeof value === "number" && isFinite(value) && Math.floor(value) === value && (value === 0 || (value > 1 && value < 2147483647)) ? value : -1;
}

// A place the helper acts at: two finite numbers, or null.
export function cleanPoint(value) {
  if (!value || typeof value !== "object") return null;
  var x = value.x;
  var y = value.y;
  return typeof x === "number" && typeof y === "number" && isFinite(x) && isFinite(y) && Math.abs(x) <= 100000 && Math.abs(y) <= 100000 ? { x: x, y: y } : null;
}

// ---- 1. the program that draws the strip ------------------------------------------------------------------------------
// No back-quote and no dollar-brace inside, because this is a template string. Colours: cobalt = working, amber = a question waits,
// green = done, grey = stopped, red = it did not work. With AGENT_OS_STRIP_DRY=1 it draws nothing and prints each update instead
// (that is how it is tested without opening a window).
export const STRIP_SCRIPT = `ObjC.import("Foundation");
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
${pickWindow}
${toAppKit}
${insideScreen}
${cleanFramePid}
${cleanPoint}
function run() {
  var env = $.NSProcessInfo.processInfo.environment;
  var dry = String(ObjC.unwrap(env.objectForKey("AGENT_OS_STRIP_DRY")) || "") === "1";
  var NL = String.fromCharCode(10);
  var W = 460, H = 74;
  var colours = { work: [0.3, 0.47, 1], ask: [1, 0.72, 0.2], done: [0.25, 0.78, 0.5], stopped: [0.62, 0.66, 0.74], failed: [0.95, 0.38, 0.38] };
  var bars = []; // one bar per connected screen: nobody knows on which one the person looks
  // The frame around the app's window and the dot that shows where the helper acts. framePid 0 = none (then nothing is polled).
  var framePid = 0;
  var frameTone = "work";
  var frame = null;
  var frameRect = ""; // where the frame is now ("" = not drawn); a window that has not moved costs nothing
  var dot = null;
  var dotNow = null; // the dot's middle, in AppKit places
  var glide = null; // { from, to, start }: the dot is on its way
  var ringStart = 0; // when the soft ring around the dot began to fade
  var lastPoll = 0;
  var GAP = 4, EDGE = 3, DOT = 18, RING = 44;
  function say(text) {
    $.NSFileHandle.fileHandleWithStandardOutput.writeData($(text + NL).dataUsingEncoding(4));
  }
  function label(view, y, size, bold, alpha) {
    var t = $.NSTextField.labelWithString("");
    t.frame = $.NSMakeRect(18, y, W - 36, size + 8);
    t.font = bold ? $.NSFont.boldSystemFontOfSize(size) : $.NSFont.systemFontOfSize(size);
    t.textColor = $.NSColor.colorWithSRGBRedGreenBlueAlpha(1, 1, 1, alpha);
    t.lineBreakMode = 4;
    view.addSubview(t);
    return t;
  }
  // The colours of the layers. Made once and kept: the CGColor of an NSColor is freed again before a layer can take it, and the program
  // then crashed about one time in three (seen in the crash reports of macOS).
  var kept = {};
  function rgba(r, g, b, alpha) {
    var key = [r, g, b, alpha].join(",");
    if (!kept[key]) kept[key] = $.CGColorCreateSRGB(r, g, b, alpha);
    return kept[key];
  }
  function colour(tone, alpha) {
    var c = colours[tone] || colours.work;
    return rgba(c[0], c[1], c[2], alpha);
  }
  function primaryHeight() { return Number($.NSScreen.screens.objectAtIndex(0).frame.size.height); }
  function makePanel(w, h, level) {
    var panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, w, h), 128, 2, false);
    panel.level = level;
    panel.opaque = false;
    panel.backgroundColor = $.NSColor.clearColor;
    panel.ignoresMouseEvents = true;
    panel.hidesOnDeactivate = false;
    panel.hasShadow = false;
    panel.collectionBehavior = 1 | 16 | 256;
    panel.contentView.wantsLayer = true;
    return panel;
  }
  function paint() {
    if (frame) frame.layer.borderColor = colour(frameTone, 1);
    if (dot) {
      dot.ring.layer.backgroundColor = colour(frameTone, 0.4);
      dot.core.layer.backgroundColor = colour(frameTone, 1);
    }
  }
  function buildFrame() {
    var panel = makePanel(100, 100, 25);
    var layer = panel.contentView.layer;
    layer.backgroundColor = rgba(0, 0, 0, 0);
    layer.cornerRadius = 12;
    layer.borderWidth = EDGE;
    frame = { panel: panel, layer: layer };
  }
  function buildDot() {
    var panel = makePanel(RING, RING, 26);
    var ring = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, RING, RING));
    ring.wantsLayer = true;
    ring.layer.cornerRadius = RING / 2;
    var core = $.NSView.alloc.initWithFrame($.NSMakeRect((RING - DOT) / 2, (RING - DOT) / 2, DOT, DOT));
    core.wantsLayer = true;
    core.layer.cornerRadius = DOT / 2;
    core.layer.borderWidth = 2;
    core.layer.borderColor = rgba(1, 1, 1, 1);
    panel.contentView.addSubview(ring);
    panel.contentView.addSubview(core);
    dot = { panel: panel, ring: ring, core: core };
  }
  function hideDot() {
    glide = null;
    ringStart = 0;
    dotNow = null;
    if (dot) dot.panel.orderOut($());
  }
  function hideFrame() {
    framePid = 0;
    frameRect = "";
    if (frame) frame.panel.orderOut($());
    hideDot();
  }
  // Looks for the window about 5 times a second while a frame is on: a window that moves or is replaced is followed; one with another
  // app's window over it loses its frame (never a frame on top of somebody else's window).
  function pollFrame() {
    var list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)));
    var rect = pickWindow(list, framePid);
    if (!rect) {
      frameRect = "";
      frame.panel.orderOut($());
      if (dot) dot.panel.orderOut($());
      return;
    }
    var key = [rect.x, rect.y, rect.w, rect.h].join(",");
    if (key === frameRect) return;
    frameRect = key;
    var out = GAP + EDGE;
    var p = toAppKit({ x: rect.x - out, y: rect.y - out, w: rect.w + 2 * out, h: rect.h + 2 * out }, primaryHeight());
    var all = $.NSScreen.screens;
    var places = [];
    for (var i = 0; i < Number(all.count); i++) {
      var f = all.objectAtIndex(i).frame;
      places.push({ x: Number(f.origin.x), y: Number(f.origin.y), w: Number(f.size.width), h: Number(f.size.height) });
    }
    p = insideScreen(p, places);
    frame.panel.setFrameDisplay($.NSMakeRect(p.x, p.y, p.w, p.h), false);
    frame.panel.orderFrontRegardless;
    if (dot && dotNow) dot.panel.orderFrontRegardless;
  }
  function setFrame(pid) {
    if (pid === 0) return hideFrame();
    if (pid !== framePid) hideDot();
    framePid = pid;
    if (!frame) buildFrame();
    paint();
    frameRect = "";
    lastPoll = Date.now();
    pollFrame();
  }
  // The dot glides to the place in about 250 ms; the soft ring around it fades in about 400 ms.
  function setPoint(pt) {
    if (!dot) buildDot();
    paint();
    var to = { x: pt.x, y: primaryHeight() - pt.y };
    var now = Date.now();
    glide = { from: dotNow || to, to: to, start: now };
    ringStart = now;
    if (frameRect !== "") dot.panel.orderFrontRegardless;
    animate(now);
  }
  function animate(now) {
    if (glide && dot) {
      var t = Math.min(1, (now - glide.start) / 250);
      var e = 1 - Math.pow(1 - t, 3);
      dotNow = { x: glide.from.x + (glide.to.x - glide.from.x) * e, y: glide.from.y + (glide.to.y - glide.from.y) * e };
      dot.panel.setFrameOrigin($.NSMakePoint(dotNow.x - RING / 2, dotNow.y - RING / 2));
      if (t >= 1) glide = null;
    }
    if (ringStart && dot) {
      var a = 1 - (now - ringStart) / 400;
      if (a <= 0) { a = 0; ringStart = 0; }
      dot.ring.alphaValue = a;
    }
  }
  function build() {
    var rect = $.NSMakeRect(0, 0, W, H);
    var panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(rect, 128, 2, false);
    panel.level = 25;
    panel.opaque = false;
    panel.backgroundColor = $.NSColor.clearColor;
    panel.ignoresMouseEvents = true;
    panel.hidesOnDeactivate = false;
    panel.collectionBehavior = 1 | 16 | 256;
    var view = panel.contentView;
    view.wantsLayer = true;
    view.layer.backgroundColor = rgba(0.05, 0.07, 0.1, 0.96);
    view.layer.cornerRadius = 14;
    view.layer.borderWidth = 1.5;
    return { panel: panel, view: view, head: label(view, 38, 15, true, 1), sub: label(view, 14, 12.5, false, 0.75) };
  }
  function place(bar, screen) {
    var scr = screen.visibleFrame;
    bar.panel.setFrameOrigin($.NSMakePoint(scr.origin.x + (scr.size.width - W) / 2, scr.origin.y + scr.size.height - H - 12));
  }
  function show(msg) {
    if (msg.hide === true) {
      framePid = 0;
      if (dry) return say(JSON.stringify({ hide: true }));
      hideFrame();
      bars.forEach(function (bar) { bar.panel.orderOut($()); });
      return;
    }
    if (msg.frame !== undefined) {
      var wanted = cleanFramePid(msg.frame);
      if (wanted < 0) return;
      if (dry) {
        framePid = wanted;
        return say(JSON.stringify({ frame: wanted }));
      }
      return setFrame(wanted);
    }
    if (msg.point !== undefined) {
      var spot = cleanPoint(msg.point);
      if (!spot || framePid === 0) return; // no frame, no dot
      if (dry) return say(JSON.stringify({ point: { x: spot.x, y: spot.y } }));
      return setPoint(spot);
    }
    var title = String(msg.title || "").slice(0, ${TITLE_MAX});
    var line = String(msg.line || "").slice(0, ${LINE_MAX});
    var tone = colours[msg.tone] ? msg.tone : "work";
    if (dry) return say(JSON.stringify({ title: title, line: line, tone: tone }));
    var c = colours[tone];
    frameTone = tone;
    paint();
    var screens = $.NSScreen.screens;
    var many = Number(screens.count);
    // A screen may be plugged in or out while a task works.
    while (bars.length < many) bars.push(build());
    bars.forEach(function (bar, i) {
      if (i >= many) { bar.panel.orderOut($()); return; }
      bar.head.stringValue = title;
      bar.sub.stringValue = line;
      bar.view.layer.borderColor = rgba(c[0], c[1], c[2], 1);
      place(bar, screens.objectAtIndex(i));
      bar.panel.orderFrontRegardless;
    });
  }
  if (!dry) $.NSApplication.sharedApplication.setActivationPolicy(1);
  var buffer = "";
  var finished = false;
  ObjC.registerSubclass({
    name: "AosStripReader",
    methods: {
      "gotData:": {
        types: ["void", ["id"]],
        implementation: function (note) {
          var data = note.userInfo.objectForKey($.NSFileHandleNotificationDataItem);
          if (!data || Number(data.length) === 0) { finished = true; return; }
          buffer += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, 4));
          var n = buffer.indexOf(NL);
          while (n >= 0) {
            var text = buffer.slice(0, n);
            buffer = buffer.slice(n + 1);
            try { show(JSON.parse(text)); } catch (e) { /* a line that is not an update is ignored */ }
            n = buffer.indexOf(NL);
          }
          note.object.readInBackgroundAndNotify;
        }
      }
    }
  });
  var input = $.NSFileHandle.fileHandleWithStandardInput;
  var reader = $.AosStripReader.alloc.init;
  $.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(reader, "gotData:", $.NSFileHandleReadCompletionNotification, input);
  input.readInBackgroundAndNotify;
  var loop = $.NSRunLoop.currentRunLoop;
  while (!finished) {
    loop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(glide || ringStart ? 0.02 : 0.1));
    if (dry || framePid === 0) continue; // no frame: no polling at all
    var now = Date.now();
    if (now - lastPoll >= 200) {
      lastPoll = now;
      try { pollFrame(); } catch (e) { /* a failed look is tried again */ }
    }
    animate(now);
  }
  return "bye";
}`;

// ---- 2. the program itself --------------------------------------------------------------------------------------------

const isTestRun = (env) => env.NODE_ENV === "test" || Boolean(env.NODE_TEST_CONTEXT);

// -> { send(update, key), close(), isOpen() }.
//   send(update, key)  sends one update line. `key` is the task: it may restart a program that ended, ONCE. false = nothing was sent.
//   close()            ends the program (its input closes, and it ends by itself; a stuck one gets a SIGTERM a moment later).
// `spawn` and `env` are for tests: a real spawner is only used outside a test run. Nothing here ever throws.
export function createStripProcess({ spawn = null, platform = process.platform, env = process.env, script = STRIP_SCRIPT, graceMs = 1500 } = {}) {
  let child = null;
  const starts = new Map(); // task key -> how many times a program was started for it
  const spawner = spawn || (isTestRun(env) ? null : spawnTracked);
  function start(key) {
    if (!spawner || platform !== "darwin") return false;
    const count = starts.get(key) ?? 0;
    if (count >= 2) return false; // the first start and one restart
    starts.set(key, count + 1);
    try {
      const path = ["PATH", "HOME", "LANG", "TMPDIR", "USER"].reduce((all, name) => (env[name] ? { ...all, [name]: env[name] } : all), {});
      const made = spawner("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env: path });
      if (!made || !made.stdin) return false;
      made.on?.("error", () => {
        if (child === made) child = null;
      });
      made.on?.("exit", () => {
        if (child === made) child = null;
      });
      made.stdin.on?.("error", () => {});
      made.unref?.();
      child = made;
      return true;
    } catch {
      child = null;
      return false;
    }
  }
  return {
    isOpen: () => child !== null,
    send(update, key = "") {
      if (!child && !start(key)) return false;
      try {
        child.stdin.write(`${JSON.stringify(update)}\n`);
        return true;
      } catch {
        child = null;
        return false;
      }
    },
    close() {
      const old = child;
      child = null;
      if (!old) return;
      try {
        old.stdin.end();
      } catch {
        // already closed
      }
      const timer = setTimeout(() => {
        try {
          old.kill?.("SIGTERM");
        } catch {
          // already gone
        }
      }, graceMs);
      timer.unref?.();
      old.once?.("exit", () => clearTimeout(timer));
    }
  };
}

// ---- 3. the words on the strip ----------------------------------------------------------------------------------------

// Plain text for the strip: no control characters, one line, cut.
export function cleanText(value, max) {
  const flat = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max).trimEnd() : flat;
}

// What the asking app is called on the strip: "your chat" for a client that gave no name.
export function askerName(askedBy, noName = "An app that gave no name") {
  const name = cleanText(askedBy, 30);
  return !name || name === noName ? "your chat" : name;
}

// The kind of a Hermes screen step, from the "action" in its tool line. Only the action word is read, nothing else of the line.
const SCREEN_STEPS = [
  [/^(?:click|double_click|right_click|middle_click|move)$/, "Clicking"],
  [/^type$/, "Typing"],
  [/^key$/, "Pressing keys"],
  [/^scroll$/, "Scrolling"],
  [/^drag$/, "Dragging"],
  [/^set_value$/, "Filling in a field"],
  [/^(?:capture|focus|focus_app|bring_to_front|list_apps)$/, "Looking at the window"]
];
function screenStep(text) {
  const action = /"action"\s*:\s*"([a-z_]{1,30})"/.exec(String(text ?? ""))?.[1] ?? "";
  for (const [pattern, words] of SCREEN_STEPS) if (pattern.test(action)) return words;
  return "Working in the window";
}

// One event of a run -> { step, doing, screen } for the strip, or null when it says nothing about what the helper does.
//   step    the words for the second line
//   doing   the end of the title when no app is known ("is searching the web")
//   screen  true when the step happens in an app on the screen
export function stepFromTool(event) {
  const name = String(event?.name ?? "").replace(/^mcp__/, "").replace(/^screen__/, "");
  if (name === "computer_use" || name === "computer" || name === "apps") return { step: screenStep(event?.text), doing: "is using the screen", screen: true };
  if (name === "web_search") return { step: "Searching the web", doing: "is searching the web", screen: false };
  if (name === "web_extract" || name === "web_fetch") return { step: "Reading a web page", doing: "is reading a web page", screen: false };
  if (["terminal", "process_manage", "execute_code", "exec", "process"].includes(name)) return { step: "Running a command", doing: "is running a command", screen: false };
  if (["read_file", "write_file", "patch", "search_files", "read", "write", "edit", "ls"].includes(name)) return { step: "Working with files", doing: "is working with files", screen: false };
  if (name === "vision_analyze") return { step: "Looking at a picture", doing: "is looking at a picture", screen: false };
  return { step: "Thinking", doing: "is thinking", screen: false };
}

// -> { begin, event, end, stop }. `process` is a createStripProcess(); `setTimer` / `clearTimer` are for tests.
//   begin({ id, helper, askedBy })   a handed task starts to WORK (not while it waits for the Yes). A second helper of the same task calls it again.
//   event(id, event)                 one event of that task's run. { type: "showing", pid } = the app that came forward gets a frame;
//                                    { type: "pointing", x, y } = the dot moves there. Only numbers are read from them, never text.
//   end(id, { state })               the task is over: "done", "stopped", "failed", "timed_out", "interrupted"
//   stop()                           the server quits
export function createWorkStrip({ process: stripProcess = createStripProcess(), doneMs = DONE_SHOW_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const tasks = new Map(); // id -> { helper, asker, step, count, app, doing, asking, pid }
  let lastId = null; // the task whose words are on the strip
  let hideTimer = null;
  let closed = false;
  let sentFrame = 0; // the frame the program was last told about (0: none)

  const words = (task) => {
    if (task.asking) return { title: `${task.helper} has a question`, line: "Answer it in Agent OS.", tone: "ask" };
    const where = task.app ? `is working in ${task.app}` : task.doing;
    const line = task.count > 0 ? `${task.step} · step ${task.count} · Stop it in Agent OS` : "Getting started · Stop it in Agent OS";
    return { title: `${task.helper} ${where}`, line, tone: "work" };
  };
  const draw = (id, update) => stripProcess.send({ title: cleanText(update.title, TITLE_MAX), line: cleanText(update.line, LINE_MAX), tone: update.tone }, id);

  // The frame of the task whose words are shown; it changes or goes together with the words. Only told when it changes.
  function syncFrame(id) {
    const want = tasks.get(id)?.pid ?? 0;
    if (!stripProcess.isOpen()) sentFrame = 0; // a program that ended took its frame with it
    if (want === sentFrame) return;
    if (stripProcess.send({ frame: want }, id)) sentFrame = want;
  }
  function showWorking(id) {
    const task = tasks.get(id);
    if (!task || closed) return;
    lastId = id;
    if (!stripProcess.isOpen()) sentFrame = 0; // checked BEFORE the words are sent (they start a program that ended)
    draw(id, words(task));
    syncFrame(id);
  }
  function nothingLeft() {
    // Nobody works any more: the bar is hidden and the program ends (the next task starts a new one).
    if (stripProcess.isOpen()) {
      stripProcess.send({ hide: true }, "");
      stripProcess.close();
    }
    lastId = null;
    sentFrame = 0;
  }
  function afterDone() {
    hideTimer = null;
    if (closed) return;
    const next = [...tasks.keys()].pop();
    if (next === undefined) return nothingLeft();
    showWorking(next);
  }

  return {
    begin({ id, helper = "The helper", askedBy = "" } = {}) {
      if (closed || typeof id !== "string") return;
      const old = tasks.get(id);
      // A second helper takes over: same task, new name, nothing known about its app yet.
      tasks.set(id, { helper: cleanText(helper, 20) || "The helper", asker: askerName(askedBy), step: "Thinking", count: old?.count ?? 0, app: "", doing: "is thinking", asking: false, pid: 0 });
      if (hideTimer) {
        clearTimer(hideTimer);
        hideTimer = null;
      }
      showWorking(id);
    },
    event(id, event) {
      const task = tasks.get(id);
      if (!task || closed || !event || typeof event !== "object") return;
      let changed = false;
      if (event.type === "tool") {
        const found = stepFromTool(event);
        task.step = found.step;
        task.doing = found.doing;
        task.count += 1;
        if (!found.screen) {
          task.app = "";
          task.pid = 0; // a step outside the screen: no app is being controlled
        }
        changed = true;
      } else if (event.type === "working_in") {
        const app = cleanText(event.app, 40);
        if (app) task.app = app;
        if (typeof event.step === "string" && event.step) {
          task.step = cleanText(event.step, 40);
          task.count += 1;
        }
        changed = true;
      } else if (event.type === "showing") {
        // The app that came forward. Only a whole number above 1 counts.
        if (Number.isInteger(event.pid) && event.pid > 1 && event.pid < 2147483647) {
          task.pid = event.pid;
          changed = true;
        }
      } else if (event.type === "pointing") {
        // The dot goes to the place of the step, but only for the task whose words are shown, and only while its frame is on.
        const ok = (n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 100000;
        if (ok(event.x) && ok(event.y) && !hideTimer && lastId === id && task.pid > 0 && sentFrame === task.pid) {
          stripProcess.send({ point: { x: event.x, y: event.y } }, id);
        }
      } else if (event.type === "ask") {
        task.asking = true;
        changed = true;
      } else if (event.type === "asked" && task.asking) {
        task.asking = false;
        changed = true;
      }
      // While "Done" is on the strip (a few seconds) the words of a task that still works wait for their turn.
      if (changed && !hideTimer) showWorking(id);
    },
    end(id, { state = "done" } = {}) {
      const task = tasks.get(id);
      if (!task || closed) return;
      tasks.delete(id);
      const update =
        state === "done"
          ? { title: "Done", line: `The answer is back in ${task.asker}.`, tone: "done" }
          : state === "stopped"
            ? { title: "Stopped", line: "See the chat or Agent OS.", tone: "stopped" }
            : { title: "It did not work", line: "See the chat or Agent OS.", tone: "failed" };
      draw(id, update);
      // "Done": the frame goes at once with the green bar.
      if (sentFrame !== 0 && stripProcess.send({ frame: 0 }, id)) sentFrame = 0;
      lastId = null;
      if (hideTimer) clearTimer(hideTimer);
      hideTimer = setTimer(afterDone, doneMs);
      hideTimer?.unref?.();
    },
    stop() {
      closed = true;
      if (hideTimer) clearTimer(hideTimer);
      hideTimer = null;
      tasks.clear();
      stripProcess.close();
    }
  };
}

// The one strip of this server, made when first needed. It leaves with the server (shutdown.js), and the program it started is
// a tracked child, so the exit sweep ends it too.
let shared = null;
export function getWorkStrip() {
  if (!shared) {
    shared = createWorkStrip();
    registerShutdownTask("work-strip", () => shared?.stop());
  }
  return shared;
}
