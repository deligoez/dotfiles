// Personal copy of the shipped `spaces` mod: spaces with their agents listed
// right under each space, so one list replaces the separate spaces and agents
// blocks. Stable colored avatars, worktrees under their checkout, grouped by
// machine when more than one is known. After a space's name, the repo its first
// terminal is in now, only where unusual, and ahead/behind; no branch (Claude Code's
// status line shows it). Click a space to
// switch, an agent to focus its pane; right-click a space for its menu, drag to reorder.
// A space can be put aside (the box that shows on hover): it leaves the list for a
// folded "Aside" section at the bottom, which still flags an agent waiting or done.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, agents, run, openOverlay, exec, hc, notify, theme, shared, setShared, watchFolder, window, layout } from "herdr";

// Spaces whose agents are folded away, by id; kept in shared state so it survives restarts.
const FOLDED = "space-agents.folded";
const folded = () => shared(FOLDED) ?? [];
// Spaces put aside, by id: out of the list, gathered in a folded section at its bottom.
const ASIDE = "space-agents.aside";
const aside = () => shared(ASIDE) ?? [];
const ASIDE_OPEN = "space-agents.aside-open";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

// To the rail, or back to the width it had (the shipped agents mod owned this button).
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Agent labels, as the shipped agents mod words them: drop a leading status glyph or
// spinner, prefer a tab someone named, else the agent's own title.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function agentTitle(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}

// Foreground programs that mean the agent has gone and its shell is back.
const SHELLS = new Set(["fish", "zsh", "bash", "sh", "dash", "ksh", "tcsh", "csh", "nu", "pwsh", "login"]);
// Commands that start an agent, and the app each one reports as.
const AGENT_COMMANDS = { claude: "claude-code", codex: "codex", pi: "pi", omp: "omp", opencode: "opencode", gemini: "gemini" };

function programIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// An agent's state at the row's end: a still spinner arc, "Needs you", a dot for done, a ring
// for idle. Nothing here moves: the shipped mod spins the arc, this copy keeps it still.
function agentStatus(t, status) {
  if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(11).mx(1).flex_none().text_color(t.working);
  if (status === "blocked") return div().flex_none().px(5).h(16).rounded(4).bg(t.blocked + "26").text_size(10).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
  if (status === "idle") return div().size(6).mx(3).flex_none().rounded(3).border(1.5).border_color(t.idle ?? t.dim);
  return div().size(6).mx(3).flex_none().rounded(3).bg(status === "done" ? (t.done ?? t.dim) : t.dim + "00");
}

// A folded space still tells its most pressing agent state, before its chevron: a dot for
// "Needs you" (the badge is too wide for a project row), else working, else done; idle says nothing.
function foldedStatus(t, mine) {
  const has = (s) => mine.some((m) => m.a.status === s);
  if (has("blocked")) return div().size(7).mx(3).flex_none().rounded(4).bg(t.blocked);
  if (has("working")) return agentStatus(t, "working");
  if (has("done")) return agentStatus(t, "done");
  // Nothing to show adds no child: an empty one still takes the row's gap and
  // pushes the buttons after it off the right edge.
  return null;
}

// Restarting a space's Claude agents, each in its own terminal and conversation:
// two Ctrl+D quit Claude, which prints "Resume this session with:" and the
// command (its flags kept); that command is typed back at the shell. Sent from a
// mod, hc adds no <hc> tags (they come from a caller terminal). Works on any
// machine: hc reads and types there by the terminal's address.
const RESUME_HEAD = "Resume this session with:";
// Shared key the space menu writes: { space, at }.
const RESTART = "space-agents.restart";
const isClaude = (a) => /claude/i.test(a.app ?? "") || /claude/i.test(a.program?.name ?? "");
const pause = (s) => exec("sleep", [String(s)]).catch(() => null);
const headsIn = (text) => text.split(RESUME_HEAD).length - 1;

async function screen(addr) {
  const r = await hc(["read", addr, "--json", "--lines", "200"]);
  try { return JSON.parse(r.stdout).text ?? ""; } catch { return ""; }
}

// One agent: quit, read the resume line printed after the ones already there, type it.
async function restartAgent(addr) {
  const before = headsIn(await screen(addr));
  await hc(["keys", addr, "ctrl+d"]);
  await pause(0.4);
  await hc(["keys", addr, "ctrl+d"]);
  for (let i = 0; i < 30; i++) {
    await pause(0.5);
    const text = await screen(addr);
    if (headsIn(text) <= before) continue;
    const tail = text.slice(text.lastIndexOf(RESUME_HEAD) + RESUME_HEAD.length).replace(/\n/g, "");
    const cmd = tail.match(/claude\b.*?--resume\s+[0-9a-f-]{36}/)?.[0];
    if (!cmd) return "no resume line";
    // Typed before the shell's prompt is up, the line is echoed and lost: wait
    // for the shell in front and a still screen, then check Claude is in front.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await shellReady(addr))) return "the shell didn't come back";
      const r = await hc(["send", addr, cmd]);
      if (r.code !== 0) return "could not type the resume command";
      for (let k = 0; k < 20; k++) {
        await pause(0.5);
        if (!(await atShell(addr))) return null;
      }
    }
    return "Claude didn't start again";
  }
  return "didn't quit (a draft in its prompt?)";
}

// The terminal's own program (its shell) is the one in front.
async function atShell(addr) {
  const r = await hc(["get", addr, "--json"]);
  try { const g = JSON.parse(r.stdout); return g.foreground?.pid === g.pid; } catch { return false; }
}

// The shell is in front and its prompt done drawing (two reads alike).
async function shellReady(addr) {
  let last = null;
  for (let i = 0; i < 30; i++) {
    await pause(0.4);
    if (!(await atShell(addr))) { last = null; continue; }
    const now = await screen(addr);
    if (now === last) return true;
    last = now;
  }
  return false;
}

// The aside section, folded, speaks up only for what needs you: an agent waiting, or done.
function asideStatus(t, mine) {
  const has = (s) => mine.some((m) => m.a.status === s);
  if (has("blocked")) return div().size(7).mx(3).flex_none().rounded(4).bg(t.blocked);
  if (has("done")) return agentStatus(t, "done");
  return div().flex_none();
}

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    this.silent = new Map(); // terminal -> app, for agents that don't report a status
    cx.timer.every(5000, (cx) => this.checkSilent(cx));
  }

  // Claude Code asks the terminal at start whether it may report a status (OSC 7501
  // ; ?) and waits 2 s; with no answer in time (a busy machine) it never reports,
  // and the agent is missing from agents(). Such a pane may still carry the `app`
  // of an earlier report, or nothing at all (a restarted agent: Claude Code then
  // shows its version as the process name), so the terminal's foreground decides:
  // a known agent command, or anything but a shell in a pane that had an agent.
  async checkSilent(cx) {
    if (this.silentBusy) return;
    const candidates = panes().filter((p) => p.terminal && !p.terminal.includes("/") && !p.status);
    if (!candidates.length && !this.silent.size) return;
    this.silentBusy = true;
    try {
      const found = new Map();
      await Promise.all(candidates.map(async (p) => {
        try {
          const r = await hc(["get", p.terminal, "--json"]);
          if (r.code !== 0) return;
          const fg = JSON.parse(r.stdout).foreground ?? {};
          const name = (fg.name ?? "").replace(/^-/, "");
          const app = AGENT_COMMANDS[base(fg.argv?.[0] ?? "")] ?? (p.app && name && !SHELLS.has(name) ? p.app : null);
          if (app) found.set(p.terminal, app);
        } catch {}
      }));
      const changed = found.size !== this.silent.size || [...found].some(([t, app]) => this.silent.get(t) !== app);
      this.silent = found;
      if (changed) cx.notify();
    } finally { this.silentBusy = false; }
  }

  checkNew(cx) {
    this.takeRestart(cx);
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    // Our copy of the shipped menu: the same items plus "Restart agents".
    openOverlay({ mod: "deligoez-menu", kind: "popup", width: 200, height: 300, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  // The rows that stay in the list; the ones put aside go to `this.away`. A main
  // checkout's worktrees go with it, and a worktree put aside alone loses its branch glyph.
  split(rows) {
    const ids = new Set(aside());
    const kept = [], away = [];
    let lead = false;
    for (const r of rows) {
      if (!r.tree) { lead = ids.has(r.w.id); (lead ? away : kept).push(r); }
      else if (lead) away.push(r);
      else if (ids.has(r.w.id)) away.push({ ...r, tree: null });
      else kept.push(r);
    }
    this.away = away;
    return kept;
  }

  // Put a space aside, or bring it back.
  toggleAside(id, cx) {
    const ids = aside();
    setShared(ASIDE, ids.includes(id) ? ids.filter((a) => a !== id) : [...ids, id]);
    this.hot = null;
    cx.notify();
  }

  // The folded section at the list's bottom: "Aside (n)", opened by a click.
  asideSection(t) {
    const open = shared(ASIDE_OPEN) ?? false;
    const mine = this.away.flatMap((r) => this.agentsBySpace?.get(r.w.id) ?? []);
    const head = h_flex().id("aside").h(28).flex_none().px(8).gap(9).items_center().rounded(7)
      .text_size(11.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { setShared(ASIDE_OPEN, !open); cx.notify(); })
      .child(svg("mods/workspace-chrome/archive.svg").size(13).flex_none())
      .child(div().flex_1().child(`Aside (${this.away.length})`))
      .when(!open, (el) => el.child(asideStatus(t, mine)))
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none());
    return v_flex().flex_none().px(8).pt(4).pb(6).border_t_1().border_color(t.border)
      .child(head)
      .when(open, (el) => el.children(this.away.map((r) => this.row(r, t))));
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed) {
    const rows = this.split(this.ordered());
    const draw = (r) => (collapsed ? this.compact(r, t) : this.row(r, t));
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) return [loadingRow(null)];
      this.activeAt = rows.findIndex(r => r.w.active);
      return rows.map(draw);
    }
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg("mods/workspace-chrome/plus.svg").size(10))))
        .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const items = [cell(head), ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : cell(empty)])];
      const first = folded ? -1 : mine.findIndex(r => r.w.active);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
  }

  // Only what's unusual, after the name: the repo, then ahead/behind ("herdr ↑2 ↓1").
  // The repo goes when the name already says it, and in a worktree row. No branch:
  // Claude Code's status line shows it, and a long one crowded the name. When the
  // row is full, it and the name both start from their text's width and give way
  // in proportion.
  gitTail(g, tree, name, t) {
    const where = tree || g.name.toLowerCase() === name.toLowerCase() ? "" : g.name;
    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  // One read of agents, panes and tabs per render: every host read copies its whole list.
  prepareAgents() {
    const list = [...agents()];
    const all = panes();
    const leads = leadPanes(all);
    const sp = spaces();
    const tabs = new Map(sp.flatMap((s) => s.tabs ?? []).map((tab) => [tab.id, tab]));
    // Agents that don't report a status (see checkSilent), listed with no state.
    if (this.silent?.size) {
      const spaceOf = new Map(sp.flatMap((s) => (s.tabs ?? []).map((tab) => [tab.id, s.id])));
      const listed = new Set(list.map((a) => a.pane));
      for (const p of all) {
        if (!this.silent.has(p.terminal) || p.status || listed.has(p.pane)) continue;
        // A pane that lost its agent's report also lost its program: borrow it (the icon)
        // from another pane running the same app.
        const app = this.silent.get(p.terminal);
        const program = p.program?.icon ? p.program : all.find((q) => q.app === app && q.program?.icon)?.program ?? p.program;
        list.push({ address: p.terminal, pane: p.pane, space: spaceOf.get(p.tab), tab: p.tab, status: null, app, program, title: p.title, focused: p.focused });
      }
    }
    const perTab = new Map();
    for (const a of list) perTab.set(a.tab, (perTab.get(a.tab) ?? 0) + 1);
    const bySpace = new Map();
    for (const a of list) {
      const tab = tabs.get(a.tab);
      const many = perTab.get(a.tab) > 1;
      let label = tab ? agentTitle(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "");
      // An automatic tab number says nothing: name the program instead.
      if (/^\d+$/.test(label)) label = a.program?.name || label;
      if (!bySpace.has(a.space)) bySpace.set(a.space, []);
      bySpace.get(a.space).push({ a, label });
    }
    this.agentsBySpace = bySpace;
  }

  // An agent under its space: program icon, label, state; click focuses its pane.
  agentRow({ a, label }, indent, t) {
    const pic = programIcon(a.program, 14, t.foreground);
    const idle = a.status === "idle" && !a.focused;
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    return h_flex()
      .id(`ag-${a.address}`)
      .h(26)
      .flex_none()
      .pl(8 + indent)
      .pr(8)
      .gap(8)
      .items_center()
      .rounded(7)
      .text_size(12.5)
      .cursor_pointer()
      .when(a.focused, (el) => el.bg(t.raised))
      .when(!a.focused, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { cx.stop_propagation(); run("pane.focus", { pane: a.pane }); })
      .child(pic ?? div().size(14).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_color(a.focused ? t.foreground : idle ? t.muted : t.foreground).child(label))
      .when(Boolean(machine), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
      .child(agentStatus(t, a.status));
  }

  // A space and, right under it, its agents: one child of the list, so scrolling
  // to the active space still counts one item per space. A folded space hides them.
  row(r, t) {
    const mine = this.agentsBySpace?.get(r.w.id) ?? [];
    const head = this.spaceRow(r, t);
    if (!mine.length || folded().includes(r.w.id)) return head;
    // Under the space's name: past its avatar, or past the branch glyph of a worktree row.
    const indent = r.tree ? 44 : 27;
    return v_flex().flex_none().child(head).child(
      v_flex().flex_none().pt(1).pb(4).gap(1).children(mine.map((m) => this.agentRow(m, indent, t))),
    );
  }

  // The chevron at the end of a space row: down while its agents show, right while folded.
  // Its own mouse-down stops there, so a click neither selects nor starts dragging the space.
  foldButton(id, t) {
    const shut = folded().includes(id);
    return div()
      .id(`fold-${id}`)
      .size(18)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        setShared(FOLDED, shut ? folded().filter((f) => f !== id) : [...folded(), id]);
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/chevron-${shut ? "right" : "down"}.svg`).size(13));
  }

  // Restart the space's idle Claude agents, one after another. A working agent,
  // or one waiting on you, is left alone and named in the closing note.
  async restartAgents(w, cx) {
    const mine = (this.agentsBySpace?.get(w.id) ?? []).filter(({ a }) => isClaude(a));
    const skipped = [], failed = [];
    let done = 0;
    for (const { a, label } of mine) {
      if (a.status === "working" || a.status === "blocked") { skipped.push(label); continue; }
      const why = await restartAgent(a.address);
      if (why) failed.push(`${label}: ${why}`); else done++;
    }
    this.restarting = null;
    cx.notify();
    const lines = [
      skipped.length ? `Busy, skipped: ${skipped.join(", ")}` : null,
      ...failed,
    ].filter(Boolean);
    notify({
      title: `${w.name}: ${done} of ${mine.length} agent${mine.length === 1 ? "" : "s"} restarted`,
      body: lines.join("\n") || undefined,
      level: failed.length ? "warning" : "success",
    });
  }

  // The space menu's "Restart agents" (deligoez-menu) leaves a request in shared
  // state: the menu closes at once, and its tasks with it, so this mod, always
  // running, does the work. One request is taken once, by its time.
  takeRestart(cx) {
    const req = shared(RESTART);
    if (!req?.space || !req.at || req.at === this.restartTaken) return;
    this.restartTaken = req.at;
    if (this.restarting || Date.now() - req.at > 10000) return;
    const w = spaces().find((s) => s.id === req.space);
    if (!w) return;
    this.restarting = w.id;
    cx.spawn((cx) => this.restartAgents(w, cx));
  }

  // Shown while the pointer is on a space row, and always on one put aside (to bring it back).
  asideButton(id, back, t) {
    return div()
      .id(`aside-${id}`)
      .size(18)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(back ? "Bring back" : "Put aside")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleAside(id, cx); })
      .child(svg("mods/workspace-chrome/archive.svg").size(13));
  }

  spaceRow({ w, i, g, tree }, t) {
    const on = w.active;
    const back = aside().includes(w.id);
    const away = this.away?.some((r) => r.w.id === w.id);
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .on_hover((hovered, cx) => {
        const hot = hovered ? w.id : this.hot === w.id ? null : this.hot;
        if (hot !== this.hot) { this.hot = hot; cx.notify(); }
      })
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree, el => el.child(h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?")))
          .child(div().flex_initial().min_w(SIDE_MIN).truncate().text_color(t.foreground).child(w.name))
          .child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1())
          .when(back || (this.hot === w.id && !away), el => el.child(this.asideButton(w.id, back, t)))
          .when(folded().includes(w.id), el => {
            const status = foldedStatus(t, this.agentsBySpace?.get(w.id) ?? []);
            return status ? el.child(status) : el;
          })
          .when(Boolean(this.agentsBySpace?.get(w.id)?.length), el => el.child(this.foldButton(w.id, t))),
      );
  }

  compact({ w, i }, t) {
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded(6)
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .child(div().text_color(w.active ? t.foreground : t.muted).child(String(i + 1)))
      .child(div().absolute().right(5).text_color(tone(t, w.status)).child(glyph(w.status))));
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    if (!collapsed) this.prepareAgents();
    const list = this.grouped(t, collapsed);
    // Bring the active space into view when it, or its place in the list, changes; a row already in view stays put.
    const active = sp.find(p => p.active)?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(collapsed, el => el.pl(0).pr(0).justify_center())
        .when(!collapsed, el => el.child("Projects"))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(list))
      .when(!collapsed && this.away.length > 0, (el) => el.child(this.asideSection(t)))
      .when(collapsed, (el) => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("collapse").text_size(13).text_color(t.dim).hover((s) => s.text_color(t.foreground)).on_click(toggleSidebar).child("»"))));
  }
}
