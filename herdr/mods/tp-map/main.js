// tp epics map: the project's epic graph as tp's dashboard lays it out
// (`tp epic layout --json`: one band per milestone, epics by layer and column,
// dependency curves, the critical path), read-only and live. Pinch (or Cmd/Ctrl and
// the wheel, or − / + / Fit) zooms, two fingers or a press and drag pan; click an epic to light up its
// dependencies and read it (description, acceptance, why it waits) in a panel.
// The search box in the header's corner finds an epic by a fuzzy match and goes to it.
// Opened from the tab bar's Epics button; see ./tp.js.
import { View, div, svg, PathBuilder, Background } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, settings, props, watchFolder, checking, exec } from "herdr";
import { tpRaw, serial, MONO, detailPanel, panelBox, dragPan, reloadKey, reloadedNote } from "./tp.js";

// A box holds an epic's id on two lines (a third of siyakat's ids pass the 17
// characters one line holds; the longest is 37).
const PAD = 16, NW = 118, NH = 32, GX = 12, ROW = 52, BAND_HEAD = 26;
// An id cut into lines of at most `per` characters, at spaces (a hyphen keeps
// its suffix: "Yöntemi-I", not "Yöntemi-" and "I"); the last line ends in …
// when the id doesn't fit in `lines` (7 of siyakat's 710).
function wrapId(id, per = 17, lines = 2) {
  const words = String(id).split(/(?<=\s)/), out = [""];
  for (const w of words) {
    if ((out[out.length - 1] + w).trimEnd().length <= per) out[out.length - 1] += w;
    else if (w.length > per) { let rest = w; while (rest.length) { if (out[out.length - 1].length >= per) out.push(""); const room = per - out[out.length - 1].length; out[out.length - 1] += rest.slice(0, room); rest = rest.slice(room); } }
    else out.push(w);
  }
  const kept = out.map(l => l.trim()).filter(Boolean);
  if (kept.length <= lines) return kept;
  const last = kept.slice(lines - 1).join(" ");
  return [...kept.slice(0, lines - 1), last.slice(0, per - 1) + "…"];
}

// Paths are drawn in percent of the canvas they fill, so a zoom (which only
// resizes the canvas) needs no new paths.
const pctX = (g) => (x) => `${(x / g.width) * 100}%`;
const pctY = (g) => (y) => `${(y / g.height) * 100}%`;

// One dependency curve, from the bottom middle of epic a to the top middle of b.
function curve(p, g, a, b) {
  const X = pctX(g), Y = pctY(g);
  const x0 = a.x + NW / 2, y0 = a.y + NH, x1 = b.x + NW / 2, y1 = b.y;
  const bend = Math.max(10, Math.abs(y1 - y0) / 2);
  return p.move_to(X(x0), Y(y0)).cubic_bezier_to(X(x1), Y(y1), X(x0), Y(y0 + bend), X(x1), Y(y1 - bend));
}

// The same curve as `n` straight pieces: n + 1 points, in layout units.
function polyline(a, b, n) {
  const x0 = a.x + NW / 2, y0 = a.y + NH, x1 = b.x + NW / 2, y1 = b.y;
  const bend = Math.max(10, Math.abs(y1 - y0) / 2), ay = y0 + bend, by = y1 - bend;
  const pts = [[x0, y0]];
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const x = (u * u * u + 3 * u * u * t) * x0 + (3 * u * t * t + t * t * t) * x1;
    const y = u * u * u * y0 + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * y1;
    pts.push([x, y]);
  }
  return pts;
}

// How finely the curves are cut, by zoom: the first of these at or above the
// scale. Each level is built once, on first use.
const LODS = [0.25, 0.5, 1, 2];
const lodOf = (s) => LODS.find(r => r >= s) ?? 2;
// The edges are cut into square cells (layout units); a render paints only the
// cells in view. A frame's cost grows with the straight pieces it paints, and
// 3671 curves drawn whole held a big map at about 28 fps while panning.
const CELL = 800;
// The most curve pieces one frame paints at full detail; past it, the coarse level.
const MAX_PIECES = 15000;
// How much of the map (px) a pan must leave in view, so it can't be lost.
const KEEP = 120;
// The furthest out a zoom or Fit goes: a big map (700 epics) whole in a small pane.
const MIN_ZOOM = 0.05;
// Empty columns between two milestones' blocks in a shared row.
const GAP_COLS = 2;
// The widest a milestone's block grows before a layer folds onto sub-lines.
const FOLD = 8;
// How epics move up in their row: "top" each milestone's block to the row's
// first layer, "node" each epic as far as what it waits on allows, "block" each
// milestone as one piece as far as that allows, "none" not at all (tp's layers).
const LIFT = "top";

// An epic's colour: tp's `status`, what its dashboard map colours by (tp ≥ 1.28).
// An older tp has only the lifecycle `state`: a planned epic whose dependencies are
// all done counts as ready.
const statusOf = (n, ready) => n.status ?? (n.state === "planned" ? (ready ? "ready" : "blocked") : n.state);

// Green is done and nothing else; blue can start; amber is being worked on
// (claimed, specced, in progress); red is held; grey can't move yet.
function look(t, s) {
  return ({
    ready: [t.ansi4, "can start"], blocked: [t.dim, "blocked"], held: [t.blocked, "held by a condition"],
    waiting: [t.dim, "milestone not open yet"], moot: [t.dim, "moot"],
    claimed: [t.working, "claimed"], specced: [t.working, "specced"], in_progress: [t.working, "in progress"],
    done: [t.ansi2, "done"],
  })[s] ?? [t.dim, s ?? "?"];
}

// What hangs on an epic, as tp's drawer counts it.
const downstream = (n) => {
  const d = n.downstream;
  return d ? `${d.dependents_open} of ${d.dependents} dependents open · longest chain ${d.longest_chain}` : null;
};

// Fuzzy search over an epic's title, id and milestone: case, Turkish dotless i
// and accents folded. The query's letters must appear in order; runs of them,
// word starts and a plain substring score higher, a long gap lower.
const fold = (s) => String(s ?? "").normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i").toLowerCase();
function fuzzy(q, text) {
  let at = 0, run = 0, score = text.includes(q) ? 20 : 0;
  for (const c of q) {
    if (c === " ") continue;
    const i = text.indexOf(c, at);
    if (i < 0) return -1;
    run = i === at ? run + 1 : 0;
    const start = i === 0 || /[\s\-_/·.,:()]/.test(text[i - 1]);
    score += 1 + run * 2 + (start ? 3 : 0) - Math.min(3, (i - at) * 0.1);
    at = i + 1;
  }
  return score - text.length * 0.005;
}

// tp orders a line's blocks by where their epics sit, so 01-elle-pilot came
// last, right of 04-ai-pilot. Read left to right they should go by milestone
// name: re-pack each line's blocks in that order from the line's first column,
// as far apart as tp put them, move their epics along and redraw the dividers.
function byMilestone(d) {
  const lines = new globalThis.Map(), shift = new globalThis.Map();
  for (const b of d.blocks) {
    const k = `${b.row}|${b.line}`;
    if (!lines.has(k)) lines.set(k, []);
    lines.get(k).push(b);
  }
  const blocks = [], dividers = [];
  for (const line of lines.values()) {
    const byCol = [...line].sort((a, b) => a.from_col - b.from_col);
    let gap = Infinity;
    for (let i = 1; i < byCol.length; i++) gap = Math.min(gap, byCol[i].from_col - byCol[i - 1].to_col);
    if (!Number.isFinite(gap)) gap = 2;
    const ys = (d.dividers ?? []).filter(v => v.row === line[0].row && v.line === line[0].line);
    const top = ys.length ? Math.min(...ys.map(v => v.from_y)) : line[0].line_y;
    const bottom = ys.length ? Math.max(...ys.map(v => v.to_y)) : Math.max(...line.map(b => b.to_y));
    let col = byCol[0].from_col;
    [...line].sort((a, b) => a.milestone.localeCompare(b.milestone)).forEach((b, i) => {
      if (i) dividers.push({ row: b.row, line: b.line, x: col - gap / 2, from_y: top, to_y: bottom });
      shift.set(b, col - b.from_col);
      blocks.push({ ...b, from_col: col, to_col: col + b.to_col - b.from_col });
      col += b.to_col - b.from_col + gap;
    });
  }
  // An epic belongs to its milestone's block whose rows hold it.
  const nodes = (d.nodes ?? []).map(n => {
    const b = d.blocks.find(b => b.milestone === n.milestone && n.y >= b.from_y && n.y <= b.to_y);
    const k = b ? shift.get(b) : 0;
    return k ? { ...n, x: n.x + k } : n;
  });
  return { blocks, dividers, nodes };
}

// tp's critical path counts open work only, so it starts below the done epics
// that led to it (Tedarik Zinciri-I, under the done Geliştirme Ortamı-I). The
// done chain into its start is drawn too, fainter: from that start back through
// the done epic with the longest done chain behind it, to a root. Edge keys are
// "from\nto".
function leadEdges(d) {
  const edges = d.edges ?? [], done = new Set((d.nodes ?? []).filter(n => n.state === "done").map(n => n.id));
  const ins = new globalThis.Map(), critTo = new Set();
  for (const e of edges) {
    if (!ins.has(e.to)) ins.set(e.to, []);
    ins.get(e.to).push(e.from);
    if (e.critical) critTo.add(e.to);
  }
  const depth = new globalThis.Map();
  const deep = (id) => {
    if (depth.has(id)) return depth.get(id);
    depth.set(id, 0);
    const k = Math.max(0, ...(ins.get(id) ?? []).filter(f => done.has(f)).map(f => deep(f) + 1));
    depth.set(id, k);
    return k;
  };
  const lead = new Set();
  for (const e of edges) {
    if (!e.critical || critTo.has(e.from)) continue;
    for (let at = e.from; ;) {
      const from = (ins.get(at) ?? []).filter(f => done.has(f)).sort((a, b) => deep(b) - deep(a))[0];
      if (!from || lead.has(`${from}\n${at}`)) break;
      lead.add(`${from}\n${at}`);
      at = from;
    }
  }
  return lead;
}
const HITS = 8;

export default class Map extends View {
  init(_props, cx) {
    // The search box in the header's corner: type to list matching epics,
    // ↑/↓ and Enter (or a click) to go to one, which folds the list; Esc clears.
    this.query = ""; this.at = 0; this.listOpen = false;
    this.search = InputState.new({ placeholder: "Search epics…" });
    this.search.on("change", (_e, cx) => { this.query = fold(this.search.value().trim()); this.at = 0; this.listOpen = true; cx.notify(); });
    this.search.on("focus", () => { this.typing = true; });
    this.search.on("blur", () => { this.typing = false; });
    this.keys = cx.focus_handle();   // `r` reloads: see reloadKey in tp.js
    this.search.on("submit", (_e, cx) => { const h = this.hits()[this.at]; if (h) this.goTo(h.n.id, cx, true); });
    this.root = props()?.root ?? null;
    this.data = null;
    this.error = null;
    this.scale = null;      // null: fit the width on first draw
    this.ox = 0; this.oy = 0;   // the viewport's offset into the scaled map
    this.selected = null;
    this.size = { width: 800, height: 600 };
    this.watches = [];
    if (checking()) return;
    if (!this.root) { this.error = "No project: open this view from the tab bar."; return; }
    this.reload(cx);
    cx.timer.every(30000, (cx) => this.reload(cx));
    cx.timer.every(16, (cx) => this.pump(cx));
    // .tp/ holds the epic graph; the task files feed each epic's lifecycle.
    for (const folder of [`${this.root}/.tp`, `${this.root}/spec`]) {
      const loop = { stopped: false, handle: null };
      loop.cancel = () => { loop.stopped = true; loop.handle?.cancel(); };
      this.watches.push(loop);
      cx.spawn(async (cx) => {
        while (!loop.stopped) {
          loop.handle = watchFolder(folder);
          let paths;
          try { paths = await loop.handle; } catch { return; }
          if (loop.stopped || !paths.length) return;
          this.reload(cx);
        }
      });
    }
  }

  async close() { for (const w of this.watches) w.cancel(); this.search?.release(); }

  // One load at a time (a burst of watch events is one more load). The same
  // layout as last time changes nothing: no parse, no new paths. force (the `r`
  // key) also reads the open epic's text again: an edited description leaves
  // the layout as it was.
  reload(cx, force) {
    if (force && this.selected) this.fetchEpic(this.selected, cx, true);
    this.load ??= serial(async (cx) => {
      try {
        const raw = await tpRaw(["epic", "layout", "--json"], this.root);
        this.error = null;
        if (raw === this.raw) return;
        this.data = JSON.parse(raw);
        this.raw = raw;
        // The graph file may have changed: refetch the open epic's text, showing
        // the old one until the new one is in.
        // An epic renamed or removed (`tp epic rename` keeps no history) is gone
        // from the selection, so the detail panel doesn't keep its room open.
        if (this.selected && !(this.data.nodes ?? []).some(n => n.id === this.selected)) this.selected = null;
        const old = this.epics, sel = this.selected;
        this.epics = new globalThis.Map();
        if (sel && old?.has(sel)) this.epics.set(sel, old.get(sel));
        if (sel) this.fetchEpic(sel, cx, true);
        this.refresh();
      } catch (e) {
        const m = String(e.message ?? e);
        this.error = /unknown command|layout/.test(m) && !this.data ? `This tp has no \`tp epic layout\` yet: ${m}` : m;
      } finally { cx.notify(); }
    });
    cx.spawn((cx) => this.load(cx));
  }

  // The layout carries no text: the selected epic's description, acceptance and
  // the why of each dependency come from the graph file, one epic at a time
  // through jq. A big project's file is megabytes: parsing it here held up the
  // views' renders ("interrupted").
  fetchEpic(id, cx, again) {
    if (!again && this.epics?.has(id)) return;
    const args = ["-c", "--arg", "id", id, ".epics[] | select(.id == $id) | {description, acceptance, tags, condition, depends_on}", `${this.root}/.tp/epics.json`];
    cx.spawn(async (cx) => {
      let r;
      try { r = await exec("jq", args); } catch { try { r = await exec("/opt/homebrew/bin/jq", args); } catch { return; } }
      try { this.epics.set(id, JSON.parse(r.stdout.trim().split("\n")[0] || "{}")); } catch { return; }
      cx.notify();
    });
  }

  // Select an epic (or nothing) and fetch its text.
  select(id, cx) {
    this.selected = id;
    if (id) this.fetchEpic(id, cx);
    this.refresh();
  }

  // Where everything goes at scale 1: rows by layer, a header above each band row.
  // A header keeps at least 15 screen px for its names, whatever the zoom.
  //
  // tp's bands can share layers: a band may carry others in `with` (merged), and
  // separate bands can overlap (02 on layers 4-13, 03 on 4-12, 04 on 13-15). Bands
  // that share a layer, directly or through another, form one row: one header,
  // one background, and in the header every milestone's own name and count, each
  // over its leftmost epic (pushed right where two would collide), so no count
  // reads as another's and no name sits on top of another.
  //
  // In a row of several milestones tp interleaves their epics in the same
  // columns. Each milestone gets its own block of columns instead: blocks left to
  // right by where tp put the milestone (its mean column), GAP_COLS empty columns
  // between blocks. A block is as narrow as the milestone's fullest layer, but no
  // wider than FOLD columns, or a third of that layer if wider: a layer with more
  // epics folds onto 2-3 sub-lines (11-buro-konsolu had 23 epics in one layer),
  // and every row of the map gets that layer's extra height. Blocks that don't
  // fit in tp's width wrap onto another line below, like text, so the map never
  // grows wider than tp drew it (13 milestones on layers 69-79 needed 103 columns
  // of 77). Each line is centred, which also brings a small row in from the far
  // edge (tp put the first milestone's few roots far right, over the rest).
  //
  // A row of one milestone is one block too: tp spread 05-ilk-yayin over 42
  // columns with wide empty runs, which read as separate milestones.
  //
  // A tp that lays this out itself (`rows`, `blocks`, `dividers`, nodes[].x/y)
  // is followed as given; the code below is for a tp that doesn't yet.
  geometry(s = 1) {
    const d = this.data, bands = d.bands ?? [], head = Math.max(BAND_HEAD, 15 / s);
    let nodes = d.nodes ?? [];
    if (d.rows?.length && d.blocks && nodes.every(n => n.x != null && n.y != null)) {
      // tp's x is a column index (0 to columns-1, a half where a block centres an
      // epic); its y a layer row, every line's header one row of its own. A
      // header row is drawn `head` high, the rest ROW.
      const U = NW + GX, X = (c) => PAD + c * U;
      const sorted = byMilestone(d);
      nodes = sorted.nodes;
      const heads = [...new Set(d.blocks.map(b => b.line_y))].sort((a, b) => a - b);
      const Y = (y) => { let k = 0; while (k < heads.length && heads[k] < y) k++; return PAD + y * ROW + k * (head - ROW); };
      const at = new globalThis.Map(nodes.map(n => [n.id, { n, x: X(n.x), y: Y(n.y) }]));
      const width = X(d.columns ?? 1) + PAD, height = Y(Math.max(0, (d.height ?? 1) - 1)) + NH + PAD;
      const px = Math.max(9.5, 11 * Math.min(s, 1)), wide = (text) => (text.length * px * 0.6 + 14) / s;
      const bandBoxes = d.rows.map((r, i) => {
        const top = Y(r.from_y), labels = [];
        const lines = new globalThis.Map();
        for (const b of sorted.blocks.filter(b => b.row === i)) {
          if (!lines.has(b.line)) lines.set(b.line, []);
          lines.get(b.line).push({ text: `${b.milestone} · ${b.count}`, dy: Y(b.line_y) - top, x: X(b.from_col) });
        }
        // Same de-overlap as below: push right, then pull back in from the edge.
        for (const mine of lines.values()) {
          mine.sort((a, b) => a.x - b.x);
          let end = -Infinity;
          for (const l of mine) { l.x = Math.max(l.x, end); end = l.x + wide(l.text); }
          let limit = width - PAD;
          for (const l of [...mine].reverse()) { l.x = Math.max(PAD, Math.min(l.x, limit - wide(l.text))); limit = l.x; }
          labels.push(...mine);
        }
        return { i, labels, top, bottom: Y(r.to_y) + NH + 10 };
      });
      const dividers = sorted.dividers.map(v => ({ x: X(v.x) + NW / 2, top: Y(v.from_y) + 4, bottom: Y(v.to_y) + NH + 6 }));
      return { at, width, height, bandBoxes, dividers, labelPx: px };
    }
    const rows = [];
    for (const b of [...bands].sort((a, c) => a.from_layer - c.from_layer)) {
      const r = rows[rows.length - 1];
      if (r && b.from_layer <= r.to) { r.to = Math.max(r.to, b.to_layer); r.bands.push(b); }
      else rows.push({ from: b.from_layer, to: b.to_layer, bands: [b] });
    }
    const rowOf = (layer) => Math.max(0, rows.findIndex(r => layer >= r.from && layer <= r.to));
    // tp lays a row's bands one after another: 04-ai-pilot (layers 13-15)
    // starts where 03 ends (12), though its epics wait on nothing below layer 9.
    // In its row each epic moves up to just under what it waits on there, or to
    // the row's first layer; layers no epic is left on take no height.
    {
      const preds = new globalThis.Map(), lifted = new globalThis.Map();
      for (const e of d.edges ?? []) { if (!preds.has(e.to)) preds.set(e.to, []); preds.get(e.to).push(e.from); }
      const old = new globalThis.Map(nodes.map(n => [n.id, n.layer]));
      for (const n of [...nodes].sort((a, b) => a.layer - b.layer)) {
        const r = rows[rowOf(n.layer)];
        let l = r ? r.from : n.layer;
        for (const p of preds.get(n.id) ?? []) if (lifted.has(p) && r && old.get(p) >= r.from && old.get(p) <= r.to) l = Math.max(l, lifted.get(p) + 1);
        lifted.set(n.id, Math.min(l, n.layer));
      }
      if (LIFT === "none") for (const n of nodes) lifted.set(n.id, n.layer);
      if (LIFT === "top") {
        // Every milestone's block starts on its row's first layer, its own shape
        // kept, whatever it waits on in the row (those edges then run up).
        const low = new globalThis.Map(), key = (n) => n.milestone + "@" + rowOf(n.layer);
        for (const n of nodes) low.set(key(n), Math.min(low.get(key(n)) ?? Infinity, n.layer));
        for (const n of nodes) { const r = rows[rowOf(n.layer)]; lifted.set(n.id, n.layer - low.get(key(n)) + (r ? r.from : 0)); }
      }
      if (LIFT === "block") {
        // A milestone moves up as one piece, by the least any of its epics can,
        // given where the other milestones' epics it waits on are now. Moving one
        // up never breaks another's room, so repeat until nothing moves.
        const key = (n) => n.milestone + "@" + rowOf(n.layer), groups = new globalThis.Map();
        for (const n of nodes) { if (!groups.has(key(n))) groups.set(key(n), []); groups.get(key(n)).push(n); lifted.set(n.id, n.layer); }
        for (let moved = true; moved;) {
          moved = false;
          for (const [k, g] of groups) {
            let room = Infinity;
            for (const n of g) {
              const r = rows[rowOf(n.layer)];
              let l = r ? r.from : n.layer;
              for (const p of preds.get(n.id) ?? []) {
                const q = old.get(p);
                if (q == null || !r || q < r.from || q > r.to) continue;
                if (groups.get(k).some(m => m.id === p)) continue;
                l = Math.max(l, lifted.get(p) + 1);
              }
              room = Math.min(room, lifted.get(n.id) - l);
            }
            if (room > 0 && room < Infinity) { for (const n of g) lifted.set(n.id, lifted.get(n.id) - room); moved = true; }
          }
        }
      }
      nodes = nodes.map(n => (lifted.get(n.id) === n.layer ? n : { ...n, layer: lifted.get(n.id) }));
    }
    const x = (col) => PAD + col * (NW + GX);
    const colOf = new globalThis.Map(), lineOf = new globalThis.Map(), subOf = new globalThis.Map();
    const byRow = rows.map(() => new globalThis.Map());
    for (const n of nodes) {
      const m = byRow[rowOf(n.layer)];
      if (!m) continue;
      if (!m.has(n.milestone)) m.set(n.milestone, []);
      m.get(n.milestone).push(n);
    }
    let cols = d.columns ?? 1;
    // Milestones in a row can wait on each other both ways (an epic of A on one
    // of B and another of B on one of A), so no order keeps every edge pointing
    // down once a block wraps; tp's own order (mean column) bent the fewest
    // (12 of 3713 in siyakat, 17 with a dependency-first order).
    const lay = byRow.map((ms) => {
      if (!ms.size) return null;
      return [...ms.values()].map(l => {
        const layers = new globalThis.Map();
        for (const n of l) { if (!layers.has(n.layer)) layers.set(n.layer, []); layers.get(n.layer).push(n); }
        const widest = Math.max(...[...layers.values()].map(v => v.length));
        return { l, layers, w: widest > FOLD ? Math.max(FOLD, Math.ceil(widest / 3)) : widest, mean: l.reduce((a, n) => a + n.col, 0) / l.length };
      }).sort((a, b) => a.mean - b.mean);
    });
    for (const bl of lay) if (bl) cols = Math.max(cols, ...bl.map(b => b.w));   // a block wider than tp's map
    const layerCount = Math.max(1, d.layers ?? 1), deep = new Array(layerCount).fill(0);
    for (const n of nodes) deep[n.layer] = 1;
    const lines = rows.map(() => 1), cuts = [];
    lay.forEach((bl, i) => {
      if (!bl) return;
      const rowLines = [[]];
      let next = 0;
      for (const b of bl) {
        if (next > 0 && next + b.w > cols) { rowLines.push([]); next = 0; }
        b.at = next; rowLines[rowLines.length - 1].push(b);
        next += b.w + GAP_COLS;
      }
      rowLines.forEach((line, k) => {
        const end = line[line.length - 1], off = (cols - (end.at + end.w)) / 2;
        // Between two blocks of a line, a divider in the middle of the gap.
        for (const b of line.slice(1)) cuts.push({ i, k, col: off + b.at - GAP_COLS / 2 });
        // Each layer's epics side by side in tp's order, b.w to a sub-line, each
        // sub-line centred in the block.
        for (const b of line) for (const [layer, v] of b.layers) {
          v.sort((p, q) => p.col - q.col);
          deep[layer] = Math.max(deep[layer] ?? 1, Math.ceil(v.length / b.w));
          v.forEach((n, j) => {
            const sub = Math.floor(j / b.w), here = Math.min(b.w, v.length - sub * b.w);
            colOf.set(n.id, off + b.at + (b.w - here) / 2 + (j % b.w)); lineOf.set(n.id, k); subOf.set(n.id, sub);
          });
        }
      });
      lines[i] = rowLines.length;
    });
    // A layer's top: the layers above it, each as tall as its deepest fold.
    const top = [0];
    for (let l = 0; l < layerCount; l++) top.push(top[l] + (deep[l] ?? 1) * ROW);
    const ly = (layer) => top[Math.min(Math.max(0, layer), layerCount)];
    // A row's line is its layers plus a header; lines after the first push later rows down.
    const lineH = rows.map(r => ly(r.to + 1) - ly(r.from) + head);
    const extra = [];
    rows.forEach((_r, i) => { extra.push(i ? extra[i - 1] + (lines[i - 1] - 1) * lineH[i - 1] : 0); });
    const y = (layer, line = 0, sub = 0) => { const i = rowOf(layer); return PAD + ly(layer) + sub * ROW + (i + 1) * head + (extra[i] ?? 0) + line * (lineH[i] ?? 0); };
    // The top of a layer's last sub-line; for an empty layer, of the last one above it.
    const yEnd = (layer, line = 0) => y(layer, line) + ly(layer + 1) - ly(layer) - ROW;
    const col = (n) => colOf.get(n.id) ?? n.col;
    const at = new globalThis.Map();
    for (const n of nodes) at.set(n.id, { n, x: x(col(n)), y: y(n.layer, lineOf.get(n.id) ?? 0, subOf.get(n.id) ?? 0) });
    const width = x(cols) + PAD;
    const lastLayer = Math.max(0, (d.layers ?? 1) - 1);
    const height = yEnd(lastLayer, lines[rowOf(lastLayer)] - 1) + NH + PAD;
    const count = new globalThis.Map(), left = new globalThis.Map();
    for (const { n, x: nx } of at.values()) {
      count.set(n.milestone, (count.get(n.milestone) ?? 0) + 1);
      left.set(n.milestone, Math.min(left.get(n.milestone) ?? Infinity, nx));
    }
    const lineOfMs = new globalThis.Map();
    for (const n of nodes) if (lineOf.has(n.id)) lineOfMs.set(n.milestone, lineOf.get(n.id));
    // A label's width in layout units, from its text size on screen.
    const px = Math.max(9.5, 11 * Math.min(s, 1)), wide = (text) => (text.length * px * 0.6 + 14) / s;
    const bandBoxes = rows.map((r, i) => {
      const all = r.bands.flatMap(b => [b.milestone, ...(b.with ?? [])]);
      const labels = [];
      for (let k = 0; k < lines[i]; k++) {
        const mine = all.filter(m => (lineOfMs.get(m) ?? 0) === k)
          .map(m => ({ text: `${m} · ${count.get(m) ?? 0}`, dy: k * lineH[i], x: left.get(m) ?? PAD }))
          .sort((a, b) => a.x - b.x);
        // Push each right of the one before; then, from the right edge back,
        // pull the ones pushed off the map left again.
        let end = -Infinity;
        for (const l of mine) { l.x = Math.max(l.x, end); end = l.x + wide(l.text); }
        let limit = width - PAD;
        for (const l of [...mine].reverse()) { l.x = Math.max(PAD, Math.min(l.x, limit - wide(l.text))); limit = l.x; }
        labels.push(...mine);
      }
      return { i, labels, lines: lines[i], lineH: lineH[i], top: y(r.from) - head, bottom: yEnd(r.to, lines[i] - 1) + NH + 10 };
    });
    // A divider runs down its own line of its row only, header to last layer.
    const dividers = cuts.map(({ i, k, col: c }) => {
      const r = rows[i], x0 = x(c) - GX / 2;
      return { x: x0, top: y(r.from, k) - head + 4, bottom: yEnd(r.to, k) + NH + 6 };
    });
    return { at, width, height, bandBoxes, dividers, labelPx: px };
  }

  // The map's visible area: the pane under the header, less the detail panel.
  pane() { return { width: this.size.width, height: this.size.height - 34 }; }
  view() {
    const p = this.pane(), box = this.selected ? panelBox(p) : null;
    return !box ? p : box.side ? { width: p.width - box.w, height: p.height } : { width: p.width, height: p.height - box.h };
  }

  // Where a pointer event is in the visible area, in layout px.
  local(e) {
    const z = Number(settings()?.zoom) || 1;
    const p = e.local_position ?? { x: e.position.x - (e.bounds?.x ?? 0), y: e.position.y - (e.bounds?.y ?? 0) };
    return { x: p.x / z, y: p.y / z };
  }

  // While the map pans or zooms, its edges are drawn coarse (three straight
  // pieces a curve), which keeps a frame within budget; 150 ms after the last
  // move they are drawn in full again.
  moved(cx) {
    this.movedAt = Date.now();
    this.moving = true;
    if (this.settling) return;
    this.settling = true;
    const check = (cx) => {
      if (Date.now() - this.movedAt < 150) { cx.timer.after(60, check); return; }
      this.settling = false;
      this.moving = false;
      this.refresh();
      cx.notify();
    };
    cx.timer.after(160, check);
  }

  // Scale by k around (px, py) in the visible area, so that point stays put.
  zoomAt(k, px, py) {
    const s = this.scale ?? 1, next = Math.max(MIN_ZOOM, Math.min(2, s * k)), r = next / s;
    this.ox = (this.ox + px) * r - px;
    this.oy = (this.oy + py) * r - py;
    this.scale = next;
    this.refresh();
  }

  // The scale the layout is made at. From 15/26 up the layout is the same at any
  // zoom (band heads and hold marks have their full size); below, it goes in
  // steps, never above the zoom, so a pinch rebuilds only when it crosses one.
  gscale(s) {
    if (s >= 0.58) return 1;
    return 0.58 * Math.pow(0.87, Math.ceil(Math.log(s / 0.58) / Math.log(0.87)));
  }

  // After the data, the scale or the selection change (from an event or a task, never
  // from render): fit the first time the size is known, then lay the map out and
  // build its paths. The paths are in percent of the canvas, so a zoom only
  // resizes the canvas; a selection builds only its own few curves. A render (one
  // per pointer move while panning) only places them.
  refresh() {
    if (!this.data) return;
    if (this.scale == null) { if (!this.sized) return; this.scale = this.fit(this.geometry()); }
    const qs = this.gscale(this.scale), b = this.built;
    if (!b || b.data !== this.data || b.qs !== qs) this.built = this.build(qs);
    // The edges are built a slice at a time by pump(): the coarse level first, so
    // the map soon has its curves, then the zoom's level once the map stops moving.
    this.want = ["fast", ...(this.moving ? [] : [lodOf(this.scale)])];
    const sel = this.selected;
    if (this.chosenFor !== sel || this.chosenOf !== this.built) {
      this.chosenFor = sel; this.chosenOf = this.built;
      this.chosen = sel ? this.buildChosen(this.built, sel) : null;
    }
  }

  // The layout at the current scale: the one refresh() made, unless that is stale.
  layout() {
    if (!this.data) return null;
    const qs = this.gscale(this.scale ?? 1), b = this.built;
    return b && b.data === this.data && b.qs === qs ? b.g : this.geometry(qs);
  }

  // Everything that depends on the data and the layout's scale alone.
  build(qs) {
    const d = this.data, g = this.geometry(qs), edges = d.edges ?? [], nodes = d.nodes ?? [];
    const ins = new globalThis.Map(), outs = new globalThis.Map();
    const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    for (const e of edges) { push(ins, e.to, e.from); push(outs, e.from, e.to); }
    const doneIds = new Set(nodes.filter(n => n.state === "done").map(n => n.id));
    const claimed = nodes.filter(n => ["claimed", "specced", "in_progress"].includes(n.state)).length;
    return {
      data: d, qs, g, ins, outs, doneIds, counts: { done: doneIds.size, claimed },
      lods: new globalThis.Map(), boxes: this.buildBoxes(g, ins, doneIds, qs),
    };
  }

  // The scale that fits the map's width (whole: its height too) in the pane.
  fit(g, whole) {
    const w = this.size.width - 4, h = this.size.height - 80;
    const s = whole ? Math.min(w / g.width, h / g.height) : w / g.width;
    return Math.max(MIN_ZOOM, Math.min(1, s));
  }

  header(t, g) {
    const nodes = this.data?.nodes ?? [];
    const { done, claimed } = this.built?.counts ?? { done: 0, claimed: 0 };
    const btn = (id, label, fn) => div().id(id).px(7).h(22).flex().items_center().rounded(5).text_size(12).text_color(t.muted)
      .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { fn(); cx.notify(); }).child(label);
    const s = this.scale ?? 1;
    return h_flex().h(34).px(10).gap(8).items_center().flex_none().border_b(1).border_color(t.border)
      .child(div().text_size(12.5).text_color(t.foreground).child("Epics"))
      .when(nodes.length > 0, el => el.child(div().text_size(11).text_color(t.muted)
        .child(`${nodes.length} epics · ${done} done · ${claimed} started · ${new Set(nodes.map(n => n.milestone)).size} milestones`)))
      .child(div().flex_1())
      .when(Boolean(reloadedNote(t, this)), el => el.child(reloadedNote(t, this)))
      // What the colours mean: shown while the pointer is on the button, kept
      // open by a click (another click closes it).
      .when(nodes.length > 0, el => el.child(div().id("legend-btn").px(7).h(22).flex().items_center().rounded(5).text_size(12).cursor_pointer()
        .text_color(this.legendOpen ? t.foreground : t.muted).when(this.legendOpen, d => d.bg(t.hover))
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_hover((h, cx) => { if (this.legendHover !== h) { this.legendHover = h; cx.notify(); } })
        .on_click((_e, cx) => { this.legendOpen = !this.legendOpen; cx.notify(); })
        .child("Legend")))
      .when(nodes.length > 0, el => el.child(h_flex().id("search").w(220).h(24).px(7).gap(6).items_center().rounded(6)
        .border_1().border_color(this.query ? t.accent : t.border).bg(t.background)
        .on_key_down((e, cx) => {
          const n = this.hits().length;
          if (e.key === "escape") { this.search.set_value(""); this.query = ""; this.search.blur(); this.keys.focus(); }
          // The first arrow after a pick shows the list again, where it was.
          else if ((e.key === "down" || e.key === "up") && n && !this.listOpen) this.listOpen = true;
          else if (e.key === "down" && n) this.at = (this.at + 1) % n;
          else if (e.key === "up" && n) this.at = (this.at + n - 1) % n;
          else return;
          cx.stop_propagation();
          cx.notify();
        })
        .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
        .child(Input.new(this.search).flex_1().h_full().text_size(12).text_color(t.foreground))))
      .when(Boolean(g), el => el
        .child(btn("zoom-out", "−", () => { const v = this.view(); this.zoomAt(1 / 1.25, v.width / 2, v.height / 2); }))
        .child(div().text_size(11).text_color(t.dim).w(38).flex().justify_center().child(`${Math.round(s * 100)}%`))
        .child(btn("zoom-in", "+", () => { const v = this.view(); this.zoomAt(1.25, v.width / 2, v.height / 2); }))
        .child(btn("zoom-fit", "Fit", () => {
          // The whole map, in the middle of the view.
          const s = this.scale = this.fit(g, true), v = this.view();
          this.ox = (g.width * s - v.width) / 2; this.oy = (g.height * s - v.height) / 2;
          this.refresh();
        })));
  }

  canvas(t, g) {
    const s = this.scale ?? 1;
    const edges = this.data.edges ?? [];
    const sel = this.selected;

    // Edges by kind: plain, critical, and the selected epic's, built in refresh()
    // (outside render: a render that built them beside another busy pane ran out
    // of time, "interrupted"). Only the edge cells that reach into the view are
    // painted, plain first so the critical ones draw on top, then the selected
    // epic's; while the map moves, at the coarse level.
    const v = this.view(), m = 200;
    const vx0 = this.ox / s, vy0 = this.oy / s, vx1 = (this.ox + v.width) / s, vy1 = (this.oy + v.height) / s;
    const lods = this.built?.lods;
    const inView = (cs) => (cs ?? []).filter((c) => !(c.x1 < vx0 || c.x0 > vx1 || c.y1 < vy0 || c.y0 > vy1));
    const fast = inView(lods?.get("fast"));
    let cells = this.moving ? fast : inView(lods?.get(lodOf(s)));
    // A wide view of a big map holds too many pieces at full detail for one frame
    // (siyakat's whole map on a 3440 px screen: "interrupted"): it stays coarse.
    if (!cells.length || cells.reduce((n, c) => n + c.n, 0) > MAX_PIECES) cells = fast;
    const plain = [], critical = [];
    for (const c of cells) for (const kp of c.paths) (kp[0] === "plain" ? plain : critical).push(kp);
    const strokes = [...plain, ...critical, ...(this.chosen ? [["chosen", this.chosen]] : [])];
    const faint = Math.max(0.08, Math.min(0.35, 120 / Math.max(1, edges.length)));
    const stroke = { plain: Background.solid(t.dim).opacity(sel ? faint / 2 : faint), critical: Background.solid(t.blocked).opacity(0.75), lead: Background.solid(t.blocked).opacity(0.3), chosen: Background.solid(t.accent) };
    // Labels only from 45% up, and only for the epics in view (and a margin).
    const labels = s < 0.45 ? [] : [...g.at.values()].filter(({ x, y }) => (x + NW) * s >= this.ox - m && x * s <= this.ox + v.width + m
      && (y + NH) * s >= this.oy - m && y * s <= this.oy + v.height + m);
    const at = sel ? g.at.get(sel) : null;
    const boxes = this.built?.boxes ?? { fills: [], borders: [], holds: [] };
    const paint = (path, bg) => window.paint_path(path, bg).absolute().top(0).left(0).size_full();

    // The epics are a few prebuilt paths (fill, border and hold mark, one per
    // colour), not hundreds of elements: a render then costs the same at any
    // zoom, which keeps panning smooth. The viewport finds the epic under a click (hit()).
    return div().relative().w(g.width * s).h(g.height * s).flex_none()
      .children(g.bandBoxes.map(({ i, labels, top, bottom }) => div().absolute().left(0).top(top * s).w(g.width * s).h((bottom - top) * s)
        .bg(i % 2 ? t.surface : t.background).border_t(1).border_color(t.border)
        // Each milestone's name and count stay readable at any zoom.
        .children(labels.map(l => div().absolute().left(l.x * s).top(2 + (l.dy ?? 0) * s).whitespace_nowrap()
          .text_size(Math.max(9.5, 11 * Math.min(s, 1))).text_color(t.muted).child(l.text)))))
      .children(g.dividers.map(v => div().absolute().left(v.x * s).top(v.top * s).w(1).h((v.bottom - v.top) * s).bg(t.border)))
      .children(strokes.map(([k, path]) => paint(path, stroke[k])))
      .children(boxes.fills.map(([st, done, path]) => paint(path, Background.solid(look(t, st)[0]).opacity(done ? 0.25 : 0.4))))
      .children(boxes.borders.map(([st, path]) => paint(path, Background.solid(look(t, st)[0]))))
      // A started epic that is also held or blocked: a mark at its right end.
      .children(boxes.holds.map(([hold, path]) => paint(path, Background.solid(hold === "held" ? t.blocked : t.dim))))
      .when(Boolean(at), el => el.child(div().absolute().left(at.x * s - 1).top(at.y * s - 1).w(NW * s + 2).h(NH * s + 2)
        .rounded(3).border(2).border_color(t.foreground)))
      .children(labels.map(({ n, x, y }) => div().absolute().left(x * s + 5 * s).top(y * s).w((NW - 10) * s).h(NH * s)
        .flex().flex_col().justify_center().font_family(MONO).text_size(10.5 * s).line_height(`${12.5 * s}px`).text_color(t.foreground)
        .children(wrapId(n.id).map(line => div().w_full().whitespace_nowrap().child(line)))));
  }

  // The epic boxes as built paths, grouped by colour: fills [status, done, path],
  // borders [status, path], hold marks [hold, path]. At most CHUNK boxes a path.
  // In percent of the canvas, like the curves.
  buildBoxes(g, incoming, doneIds, s) {
    const CHUNK = 200, nodes = [...g.at.values()];
    const groups = new globalThis.Map(), built = [];
    const add = (key, make, rect) => {
      let o = groups.get(key);
      if (!o || o.n >= CHUNK) { o = { key, p: make(), n: 0 }; groups.set(key, o); built.push(o); }
      o.p = o.p.add_polygon(rect, true);
      o.n++;
    };
    const X = pctX(g), Y = pctY(g);
    const rect = (x0, y0, x1, y1) => [[X(x0), Y(y0)], [X(x1), Y(y0)], [X(x1), Y(y1)], [X(x0), Y(y1)]];
    for (const { n, x, y } of nodes) {
      const st = statusOf(n, (incoming.get(n.id) ?? []).every(f => doneIds.has(f)));
      const done = n.state === "done";
      const box = rect(x, y, x + NW, y + NH);
      add(`fill|${st}|${done ? 1 : 0}`, () => PathBuilder.fill(), box);
      add(`border|${st}`, () => PathBuilder.stroke(1), box);
      if (n.hold) add(`hold|${n.hold}`, () => PathBuilder.fill(), rect(x + NW - Math.max(4 / s, 8), y, x + NW, y + NH));
    }
    const out = { fills: [], borders: [], holds: [] };
    for (const o of built) {
      const [kind, a, b] = o.key.split("|"), path = o.p.build();
      if (kind === "fill") out.fills.push([a, b === "1", path]);
      else if (kind === "border") out.borders.push([a, path]);
      else out.holds.push([a, path]);
    }
    return out;
  }

  // The epic under a pointer event in the viewport, if any.
  hit(e) {
    const g = this.layout(), s = this.scale ?? 1, p = this.local(e);
    const mx = (this.ox + p.x) / s, my = (this.oy + p.y) / s;
    for (const { n, x, y } of g.at.values()) if (mx >= x && mx <= x + NW && my >= y && my <= y + NH) return n.id;
    return null;
  }

  // Builds the edge levels refresh() asked for, a few ms each tick: built in one
  // go, a big project's levels (3678 curves, tens of thousands of pieces) ran a
  // callback past its time and the view stopped as "interrupted". A level drawn
  // before it is done would miss curves, so the canvas uses only finished ones.
  pump(cx) {
    const b = this.built;
    if (!b) return;
    const t0 = Date.now();
    while (Date.now() - t0 < 8) {
      if (this.job?.b !== b) {
        const k = (this.want ?? []).find((k) => !b.lods.has(k));
        if (k == null) { this.job = null; return; }
        this.job = { b, k, lod: k === "fast" ? 0 : k, pieces: k === "fast" ? 3 : null, i: 0, cells: new globalThis.Map() };
      }
      if (!this.strokeStep(this.job, t0)) return;
      b.lods.set(this.job.k, this.strokeCells(this.job));
      this.job = null;
      cx.notify();
    }
  }

  // The edges at one level of detail, cut into cells: each curve becomes about
  // one straight piece per 40 screen px (at the level's scale), and each piece
  // goes to the cell its middle is in. A cell keeps the box its pieces cover,
  // for the view test, and its paths as [kind, path]; at most CHUNK pieces a path.
  // `pieces`, when given, is the count for every curve (the in-motion level).
  // Goes on from edge `job.i` until 8 ms after t0; true once every edge is in.
  strokeStep(job, t0) {
    const CHUNK = 1500, width = { plain: 1, critical: 1.6, lead: 1.6 };
    const lead = job.lead ??= leadEdges(job.b.data);
    const g = job.b.g, edges = job.b.data.edges ?? [], lod = job.lod, cells = job.cells;
    const X = pctX(g), Y = pctY(g);
    for (; job.i < edges.length; job.i++) {
      if (job.i % 64 === 0 && Date.now() - t0 >= 8) return false;
      const e = edges[job.i];
      const a = g.at.get(e.from), b = g.at.get(e.to);
      if (!a || !b) continue;
      const kind = e.critical ? "critical" : lead.has(`${e.from}\n${e.to}`) ? "lead" : "plain";
      const len = Math.hypot(b.x - a.x, b.y - a.y - NH) * lod;
      const pts = polyline(a, b, job.pieces ?? Math.max(2, Math.min(24, Math.ceil(len / 40))));
      for (let i = 1; i < pts.length; i++) {
        const [px, py] = pts[i - 1], [qx, qy] = pts[i];
        const key = `${Math.floor((px + qx) / 2 / CELL)},${Math.floor((py + qy) / 2 / CELL)}`;
        let c = cells.get(key);
        if (!c) cells.set(key, c = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, n: 0, open: {}, done: [] });
        c.n++;
        c.x0 = Math.min(c.x0, px, qx); c.x1 = Math.max(c.x1, px, qx);
        c.y0 = Math.min(c.y0, py, qy); c.y1 = Math.max(c.y1, py, qy);
        let o = c.open[kind];
        if (!o || o.n >= CHUNK) { o = c.open[kind] = { p: PathBuilder.stroke(width[kind]), n: 0, last: null }; c.done.push([kind, o]); }
        // A piece that goes on from the last one in this path continues the line.
        if (o.last !== pts[i - 1]) o.p = o.p.move_to(X(px), Y(py));
        o.p = o.p.line_to(X(qx), Y(qy));
        o.last = pts[i];
        o.n++;
      }
    }
    return true;
  }

  strokeCells(job) {
    return [...job.cells.values()].map(c => ({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, n: c.n, paths: c.done.map(([k, o]) => [k, o.p.build()]) }));
  }

  // The selected epic's curves, in and out: one small path drawn over the rest.
  buildChosen(b, sel) {
    const at = b.g.at, me = at.get(sel);
    if (!me) return null;
    let p = PathBuilder.stroke(2), n = 0;
    for (const id of b.ins.get(sel) ?? []) { const a = at.get(id); if (a) { p = curve(p, b.g, a, me); n++; } }
    for (const id of b.outs.get(sel) ?? []) { const c = at.get(id); if (c) { p = curve(p, b.g, me, c); n++; } }
    return n ? p.build() : null;
  }

  // The selected epic: what it is, why it waits on what, and what it frees.
  detail(t, g) {
    const a = g.at.get(this.selected);
    if (!a) return null;
    const n = a.n, e = this.epics?.get(n.id) ?? {}, b = this.built;
    const ins = b?.ins.get(n.id) ?? [], outs = b?.outs.get(n.id) ?? [], doneIds = b?.doneIds ?? new Set();
    const [color, word] = look(t, statusOf(n, ins.every(f => doneIds.has(f))));
    const whys = (e.depends_on ?? []).filter(d => d.why).map(d => `${d.id}: ${d.why}`).join("\n\n");
    const d = {
      id: n.id, title: n.title ?? e.title, color, word: `${word}${n.hold ? ` · ${n.hold}` : ""}`,
      meta: [
        [n.milestone, (e.tags ?? []).length ? e.tags.join(", ") : null, e.condition ? "condition" : null].filter(Boolean).join(" · "),
        downstream(n),
      ].filter(Boolean),
      links: [["After", ins], ["Frees", outs]],
      sections: [["Description", e.description], ["Acceptance", e.acceptance], ["Why it waits", whys]],
    };
    return detailPanel(t, this.pane(), d, (id, cx) => this.goTo(id, cx), () => { this.selected = null; this.refresh(); });
  }

  // Select an epic and bring it to the middle of the view; from a search, also
  // zoom in far enough to read its name.
  goTo(id, cx, readable) {
    if (readable && (this.scale ?? 1) < 0.8) { this.scale = 0.8; this.refresh(); }
    const g = this.layout(), b = g?.at.get(id);
    if (!b) return;
    // Select first: the detail panel it opens narrows the view to center in.
    this.select(id, cx);
    if (readable) this.listOpen = false;
    const s = this.scale ?? 1, v = this.view();
    this.ox = (b.x + NW / 2) * s - v.width / 2;
    this.oy = (b.y + NH / 2) * s - v.height / 2;
    cx.notify();
  }

  // The epics the search box matches, best first.
  hits() {
    const q = this.query, nodes = this.data?.nodes;
    if (!q || !nodes) return [];
    // A match in the epic's own id or title beats one in its milestone's name,
    // which every epic of that milestone shares.
    if (this.folded?.data !== this.data) this.folded = { data: this.data, text: nodes.map(n => [fold(`${n.title ?? ""} ${n.id}`), fold(n.milestone)]) };
    if (this.found?.q === q && this.found.data === this.data) return this.found.hits;
    const hits = [];
    nodes.forEach((n, i) => {
      const [own, ms] = this.folded.text[i], a = fuzzy(q, own), b = fuzzy(q, ms);
      const sc = Math.max(a, b < 0 ? -1 : b - 30);
      if (a >= 0 || b >= 0) hits.push({ n, sc });
    });
    hits.sort((a, b) => b.sc - a.sc);
    this.found = { q, data: this.data, hits: hits.slice(0, HITS), total: hits.length };
    return this.found.hits;
  }

  // The colours' key, under the header's right side: each status as its box is
  // drawn (counted on this map), then the curves and the hold mark.
  legend(t) {
    const nodes = this.data?.nodes ?? [], n = (st) => nodes.filter(x => (x.status ?? x.state) === st).length;
    const box = (c, done) => div().w(22).h(10).flex_none().rounded(2).border_1().border_color(c).bg(c).opacity(done ? 0.5 : 0.8);
    const line = (c, w, o) => div().w(22).h(w).flex_none().bg(c).opacity(o);
    const row = (mark, label, count) => h_flex().h(20).gap(8).items_center()
      .child(h_flex().w(22).flex_none().justify_center().child(mark))
      .child(div().flex_1().text_color(t.foreground).child(label))
      .when(count != null, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(count))));
    const head = (s) => div().pt(6).pb(2).text_size(10.5).text_color(t.dim).child(s);
    const statuses = [
      ["ready", "Ready: its dependencies are done, can start"],
      ["held", "Held: waits on a decision (a condition epic)"],
      ["blocked", "Blocked: a dependency isn't done"],
      ["waiting", "Waiting: its milestone isn't open yet"],
      ["moot", "Moot: an alternative not taken"],
      ["claimed", "Claimed"], ["specced", "Specced"], ["in_progress", "In progress"],
      ["done", "Done"],
    ].filter(([st]) => n(st) > 0 || ["ready", "held", "blocked", "done"].includes(st));
    return v_flex().id("legend").absolute().top(34).right(10).w(330).px(10).pb(8).rounded(8)
      .border_1().border_color(t.border).bg(t.popover).text_size(12)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(head("EPICS"))
      .children(statuses.map(([st, label]) => row(box(look(t, st)[0], st === "done"), label, n(st))))
      .child(head("CURVES"))
      .child(row(line(t.blocked, 2, 0.75), "Critical path: the longest chain still open"))
      .child(row(line(t.dim, 1, 0.6), "Depends on (from above to below)"))
      .child(row(line(t.accent, 2, 1), "The selected epic's links"))
      .child(head("MARK"))
      .child(row(h_flex().w(22).h(10).flex_none().justify_end().border_1().border_color(t.working).child(div().w(4).h_full().bg(t.blocked)),
        "Started but held (red) or blocked (grey)"));
  }

  // The search's results, under the box. Mouse downs stop here, so a click on a
  // row doesn't also reach the map underneath (a pan, or a select there).
  results(t) {
    const hits = this.hits();
    if (!this.query) return null;
    const total = this.found?.total ?? 0;
    return v_flex().id("search-results").absolute().top(34).right(10).w(380).p(4).rounded(8)
      .border_1().border_color(t.border).bg(t.popover).text_size(12)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .when(!hits.length, el => el.child(div().px(8).py(6).text_color(t.dim).child("No epic matches")))
      .children(hits.map(({ n }, i) => h_flex().id(`hit-${i}`).h(30).px(8).gap(8).items_center().rounded(6).cursor_pointer()
        .when(i === this.at, el => el.bg(t.hover))
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.goTo(n.id, cx, true); })
        .child(div().size(8).flex_none().rounded(2).bg(look(t, n.status ?? n.state)[0]))
        .child(div().flex_1().truncate().text_color(t.foreground).child(n.title || n.id))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(n.id))))
      .when(total > hits.length, el => el.child(div().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child(`${total - hits.length} more: type more letters`)));
  }

  render() {
    const t = theme();
    const g = this.layout();
    if (g) {
      // Pan freely, like a canvas: the map may sit anywhere in the view, even
      // when it is smaller than the view, as long as KEEP px of it stay in sight.
      const s = this.scale ?? 1, view = this.view(), mw = g.width * s, mh = g.height * s;
      const kx = Math.min(KEEP, mw), ky = Math.min(KEEP, mh);
      this.ox = Math.max(kx - view.width, Math.min(this.ox, mw - kx));
      this.oy = Math.max(ky - view.height, Math.min(this.oy, mh - ky));
    }
    // `r` reloads; the map view takes the keyboard when pressed (dragPan), not
    // the whole pane, so a click in the search box keeps its keys.
    const root = reloadKey(v_flex().id("root").size_full().bg(t.surface).text_color(t.foreground).relative(), this, (cx) => this.reload(cx, true))
      // Reported in window pixels; the layout's px are scaled by the app's zoom.
      .on_size_change((size, cx) => {
        const z = Number(settings()?.zoom) || 1;
        this.size = { width: size.width / z, height: size.height / z };
        const first = !this.sized;
        this.sized = true;
        if (first) this.refresh();
        cx.notify();
      })
      .child(this.header(t, g))
      .child(this.withDetail(t, g, !g ? v_flex().flex_1().items_center().justify_center().px(20).text_size(12.5).text_color(t.muted)
          .child(this.error ?? "Loading the epic map…")
        // Our own viewport, so a zoom can keep the point under the fingers in place:
        // a pinch (or Cmd/Ctrl and the wheel) zooms there; two fingers, the wheel or
        // a press and drag pan. A click (no drag) selects the epic under it (again:
        // clears it), or clears on empty space.
        : dragPan(div().id("map-view").flex_1().min_h(0).relative().overflow_hidden(), this,
            (dx, dy, cx) => { this.ox -= dx; this.oy -= dy; this.moved(cx); },
            (e, cx) => {
              // A double-click zooms in on that spot (with Shift, out) and leaves
              // the selection as the first click made it.
              if (e.click_count >= 2) { this.moved(cx); const p = this.local(e); this.zoomAt(e.modifiers?.shift ? 1 / 1.6 : 1.6, p.x, p.y); cx.notify(); return; }
              const id = this.hit(e); this.select(id && id !== this.selected ? id : null, cx);
            })
          // A right double-click zooms out around the pointer.
          .on_mouse_down("right", (e, cx) => {
            if (e.click_count < 2) return;
            this.moved(cx); const p = this.local(e); this.zoomAt(1 / 1.6, p.x, p.y); cx.notify();
          })
          .on_pinch((e, cx) => { this.moved(cx); const p = this.local(e); this.zoomAt(1 + e.delta, p.x, p.y); cx.notify(); })
          .on_scroll_wheel((e, cx) => {
            cx.stop_propagation();
            this.moved(cx);
            const d = e.delta_lines ? { x: e.delta_lines.x * 40, y: e.delta_lines.y * 40 } : e.delta;
            if (e.modifiers?.platform || e.modifiers?.control) { const p = this.local(e); this.zoomAt(Math.exp(d.y / 300), p.x, p.y); }
            else { this.ox -= d.x; this.oy -= d.y; }
            cx.notify();
          })
          .child(this.canvas(t, g).absolute().left(-this.ox).top(-this.oy))));
    // Last, so the results draw over the map.
    const results = Boolean(this.query && this.listOpen && g);
    return root.when(results, el => el.child(this.results(t)))
      .when(!results && Boolean(g) && (this.legendOpen || this.legendHover), el => el.child(this.legend(t)));
  }

  // The map, and beside or under it the selected epic.
  withDetail(t, g, map) {
    const panel = g && this.selected ? this.detail(t, g) : null;
    if (!panel) return map;
    // h_flex centres its children: stretch them, or the map gets no height.
    const side = panelBox(this.pane()).side;
    return (side ? h_flex().items_stretch() : v_flex()).flex_1().min_h(0).min_w(0)
      .child(v_flex().flex_1().min_h(0).min_w(0).child(map))
      .child(panel);
  }
}
