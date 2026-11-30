// The terminals put away in a space (deligoez-pane's put-away button): still
// running, without a pane. Opened as a popup by deligoez-tabs' put-away button,
// props { space }. Each row: peek at it over the tab, put it back as a pane
// beside the one it was next to (or as a tab), or stop it (a second click).

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { terminals, panes, spaces, run, theme, home, props, openOverlay, closeOverlay } from "herdr";

// Labels deligoez-pane writes before terminal.park: space, tab, near (a pane
// beside it), name and cwd, all app ids.
const PARKED = "deligoez.parked.";
// A row's height, as the sidebar's space rows.
const ROW = 32;

// Live terminals put away in `space`. One Herdr has shown again since carries
// herdr.space once more and is no longer away.
export function parkedIn(space) {
  return terminals().filter(k => k.state === "live" && k.labels?.[`${PARKED}space`] === space && !k.labels?.["herdr.space"]);
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function nameOf(k) {
  return k?.labels?.[`${PARKED}name`] || k?.name || k?.title || k?.program?.name || k?.address || "";
}

function iconOf(t, k) {
  const p = k?.program;
  return p?.icon ? (p.tint ? svg(p.icon).size(14).flex_none().text_color(t.muted) : image(p.icon).w(14).h(14).flex_none()) : svg("icons/shell.svg").size(14).flex_none().text_color(t.muted);
}

// Two ways in: the list (popup, props { space }), or the bar over a peek of one
// terminal (props { bar: true, terminal }), the top block of the window peek() opens.
export default class Parked extends View {
  init() { this.stopping = null; this.hot = null; }

  close() { closeOverlay(props().overlay); }

  // Herdr's own peek offers only "keep as a tab" and ✕; ours puts the terminal
  // under a bar with this mod's choices: put back, put away (close), stop.
  peek(k) {
    this.close();
    openOverlay({
      kind: "dialog", width: 0.8, height: 0.8,
      layout: { type: "column", children: [
        { type: "block", size: { px: 36 }, content: { mod: "parked", props: { bar: true, terminal: k.address } } },
        { type: "block", content: { terminal: k.address } },
      ] },
    });
  }

  // Back beside the pane it was next to, when that pane is still there: focus
  // it (its tab with it), then keep the terminal to its right. Else a new tab.
  // The new pane's header (deligoez-pane) then scrolls it to the end and
  // clears the put-away labels: this window closes as focus moves, timers and all.
  putBack(k) {
    const near = k.labels?.[`${PARKED}near`];
    const there = near && panes().find(p => p.pane === near);
    this.close();
    if (there) {
      run("tab.select", { id: there.tab });
      run("pane.focus", { pane: there.pane });
      run("terminal.keep", { terminal: k.address, place: "right" });
    } else run("terminal.keep", { terminal: k.address, place: "tab" });
  }

  stop(k, cx) {
    if (this.stopping !== k.address) { this.stopping = k.address; cx.notify(); return; }
    this.stopping = null;
    run("terminal.kill", { terminal: k.address });
    if (props()?.bar) this.close();
    cx.notify();
  }

  action(t, id, label, onClick, danger = false) {
    return div().id(id).px(7).h(22).flex().items_center().rounded(5).flex_none().text_size(11.5)
      .text_color(danger ? t.blocked : t.muted).hover(s => s.bg(t.hover).text_color(danger ? t.blocked : t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  // An icon button as in the sidebar (space-agents' aside and fold buttons).
  button(t, id, icon, tip, onClick, danger = false) {
    return div().id(id).size(20).flex_none().flex().items_center().justify_center().rounded(5)
      .text_color(danger ? t.blocked : t.dim)
      .hover(s => s.bg(t.hover).text_color(danger ? t.blocked : t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg(`mods/parked/${icon}.svg`).size(13));
  }

  // One terminal, drawn like a sidebar row: its program's icon, its name, the
  // folder in dim to the right, and the buttons while the pointer is on it.
  // A click on the row peeks; a stop waits for a second click, shown in red.
  row(t, k) {
    const name = nameOf(k);
    const where = folder(k.labels?.[`${PARKED}cwd`]);
    const sure = this.stopping === k.address;
    const hot = this.hot === k.address || sure;
    return h_flex().id(`parked-${k.address}`).h(ROW).px(8).gap(9).rounded(7).items_center().flex_none()
      .cursor_pointer()
      .hover(s => s.bg(t.hover))
      .on_hover((on, cx) => {
        const next = on ? k.address : this.hot === k.address ? null : this.hot;
        if (next !== this.hot) { this.hot = next; cx.notify(); }
      })
      .on_click(() => this.peek(k))
      .child(h_flex().size(18).flex_none().items_center().justify_center().child(iconOf(t, k)))
      .child(div().flex_initial().min_w(48).truncate().text_color(t.foreground).child(name))
      .child(div().flex_auto().min_w(0).flex().justify_end().text_size(11.5).text_color(t.dim)
        .when(!hot && Boolean(where), el => el.child(div().min_w(0).truncate().child(where))))
      .when(hot, el => el
        .child(this.button(t, `peek-${k.address}`, "eye", "Peek", () => this.peek(k)))
        .child(this.button(t, `back-${k.address}`, "put-back", "Put back where it was", () => this.putBack(k)))
        .child(this.button(t, `stop-${k.address}`, "stop", sure ? "Click again to stop it" : "Stop", (cx) => this.stop(k, cx), sure)));
  }

  // The peek window's top: what it is, then put back, put away, stop.
  bar(t) {
    const addr = props().terminal;
    const k = terminals().find(x => x.address === addr);
    const sure = this.stopping === addr;
    return h_flex().id("parked-bar").size_full().px(12).gap(8).items_center().bg(t.surface).border_b(1).border_color(t.border).text_size(12)
      .child(iconOf(t, k))
      .child(div().truncate().font_semibold().text_color(t.foreground).child(nameOf(k) || addr))
      .child(div().flex_none().text_color(t.dim).child(k?.state === "live" ? "put away, still running" : "ended"))
      .child(div().flex_1())
      .when(k?.state === "live", el => el
        .child(this.action(t, "bar-back", "Put back", () => this.putBack(k)))
        .child(this.action(t, "bar-away", "Put away", () => this.close()))
        .child(this.action(t, "bar-stop", sure ? "Stop it?" : "Stop", (cx) => this.stop(k, cx), true)))
      .when(k?.state !== "live", el => el.child(this.action(t, "bar-close", "Close", () => this.close())));
  }

  render() {
    const t = theme();
    if (props()?.bar) return this.bar(t);
    // Opened without a space (`mod.open parked`): the shown one.
    const list = parkedIn(props()?.space ?? spaces().find(s => s.active)?.id);
    // A popup is as tall as its content, so the list gets a height of its own
    // (a row each, up to 8, then it scrolls): a flex_1 list there has none and
    // folded to nothing, rows and the empty line both gone.
    const tall = Math.min(8, Math.max(1, list.length)) * ROW;
    // The heading reads like the sidebar's "Aside (n)": icon, name, count.
    const head = h_flex().h(28).flex_none().px(8).gap(9).items_center().text_size(11.5).text_color(t.dim)
      .child(svg("mods/parked/parked.svg").size(13).flex_none())
      .child(div().flex_1().child(`Put away (${list.length})`))
      .child(div().flex_none().child("still running"));
    return v_flex().id("parked").w_full().bg(t.popover).p(6).text_size(12.8)
      .child(head)
      .child(v_flex().id("parked-list").h(tall).flex_none().overflow_y_scrollbar()
        .when(list.length === 0, el => el.child(div().h(ROW).px(8).flex().items_center().text_color(t.dim).child("Nothing put away in this space")))
        .children(list.map(k => this.row(t, k))));
  }
}
