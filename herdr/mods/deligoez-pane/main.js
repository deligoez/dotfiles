// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "deligoez-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, spaces, terminals, props, run, exec, theme, home, layout, checking } from "herdr";

// Put away: the terminal keeps running without a pane, listed by the top bar's
// put-away button (the `parked` mod), which brings it back. terminal.park drops
// Herdr's own herdr.space and herdr.tab labels (else the terminal would show
// again), so these say where it was: its space and tab, a pane beside it to
// come back next to, and the name it had. App ids, `machine/` prefix and all.
const PARKED = "deligoez.parked.";
const PARKED_KEYS = ["space", "tab", "near", "name", "cwd"];

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

// Our mod panes: a name and an icon of their own instead of the mod's folder name.
const MODS = {
  "tp-map": ["Epics map", "mods/tp-map/map.svg"],
  "tp-board": ["Task board", "mods/tp-board/board.svg"],
  "tp-steps": ["Task steps", "mods/tp-steps/steps.svg"],
};

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
  init(_props, cx) {
    this.hovered = false;
    if (!checking()) cx.timer.after(300, (cx) => this.cameBack(cx, true));
  }

  // A terminal put back from the parked list: a header is made with its pane,
  // so this is where it's seen landing. Its view kept its old place in the
  // history, which grew while away, and showed blank rows until scrolled back
  // (the list can't fix it: a popup closes, timers and all, once the pane
  // takes focus). So: to the end, once more when the view has its size, then
  // the put-away labels go.
  cameBack(cx, first) {
    const p = this.me();
    const k = p?.terminal && terminals().find((x) => x.address === p.terminal);
    if (!k?.labels?.[`${PARKED}space`] || !k.labels["herdr.space"]) return;
    run("terminal.scroll", { terminal: p.terminal, to: "bottom" });
    if (first) { cx.timer.after(700, (cx) => this.cameBack(cx, false)); return; }
    cx.spawn(async () => { await exec("hc", ["label", p.terminal, ...PARKED_KEYS.map((key) => `${PARKED}${key}=`)]); });
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/deligoez-pane/${icon}.svg`).size(14));
  }

  // Label the terminal with where it was, then take its pane away. The label
  // goes first: a parked terminal without it would be listed nowhere. The `hc`
  // here is this computer's core, which reaches another machine's terminal by
  // its `machine/` address.
  park(p, cx) {
    const space = spaces().find(s => s.tabs.some(t => t.id === p.tab));
    const near = panes().find(q => q.tab === p.tab && q.pane !== p.pane);
    const name = p.name || p.title || p.program?.name || "shell";
    cx.spawn(async () => {
      const r = await exec("hc", ["label", p.terminal,
        `${PARKED}space=${space?.id ?? ""}`, `${PARKED}tab=${p.tab}`,
        `${PARKED}near=${near?.pane ?? ""}`, `${PARKED}name=${name}`, `${PARKED}cwd=${p.cwd ?? ""}`]);
      if (r.code === 0) run("terminal.park", { terminal: p.terminal });
    });
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    const own = MODS[p.mod];
    const name = own?.[0] ?? (((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell");
    const pic = own ? svg(own[1]).size(14).flex_none().text_color(t.dim) : icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.background)
      .when(bottom, el => el.border_t(1))
      .when(!bottom, el => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(t.foreground).child(name))
      .child(div().flex_1().truncate().text_color(t.dim).child(folder(p.cwd)))
      // A still arc for a working agent: the shipped mod spins it, this copy keeps it still.
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered && Boolean(p.terminal), el => el.child(div()
        .id(`ph-p-${pane}`).p(3).rounded(4).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Put away: hide this pane, the program keeps running")
        .on_click((_e, cx) => { cx.stop_propagation(); this.park(p, cx); })
        .child(svg("mods/deligoez-pane/put-away.svg").size(14))))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
