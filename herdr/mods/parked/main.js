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
  init() { this.stopping = null; this.busy = false; }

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
  // Then its view goes to the end: reattached after a while away, it kept its
  // old place in a history that had grown, and showed blank rows until
  // scrolled back. This window stays until then (its timers end with it).
  putBack(k, cx) {
    if (this.busy) return;
    this.busy = true;
    const near = k.labels?.[`${PARKED}near`];
    const there = near && panes().find(p => p.pane === near);
    if (there) {
      run("tab.select", { id: there.tab });
      run("pane.focus", { pane: there.pane });
      run("terminal.keep", { terminal: k.address, place: "right" });
    } else run("terminal.keep", { terminal: k.address, place: "tab" });
    const t0 = Date.now();
    const wait = (cx) => {
      if (panes().some(p => p.terminal === k.address)) {
        cx.timer.after(250, () => { run("terminal.scroll", { terminal: k.address, to: "bottom" }); this.close(); });
      } else if (Date.now() - t0 > 3000) this.close();
      else cx.timer.after(100, wait);
    };
    cx.timer.after(100, wait);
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

  row(t, k) {
    const name = nameOf(k);
    const live = k.title && k.title !== name ? k.title : "";
    const where = folder(k.labels?.[`${PARKED}cwd`]);
    const sure = this.stopping === k.address;
    return h_flex().id(`parked-${k.address}`).h(44).px(9).gap(9).rounded(7).items_center().flex_none()
      .hover(s => s.bg(t.selected))
      .on_click(() => this.peek(k))
      .child(iconOf(t, k))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_color(t.foreground).child(name))
        .when(Boolean(live || where), el => el.child(div().truncate().text_size(11).text_color(t.dim).child([live, where].filter(Boolean).join(" · ")))))
      .child(this.action(t, `peek-${k.address}`, "Peek", () => this.peek(k)))
      .child(this.action(t, `back-${k.address}`, "Put back", (cx) => this.putBack(k, cx)))
      .child(this.action(t, `stop-${k.address}`, sure ? "Stop it?" : "Stop", (cx) => this.stop(k, cx), true));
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
        .child(this.action(t, "bar-back", "Put back", (cx) => this.putBack(k, cx)))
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
    // (44 px a row, up to 8, then it scrolls): a flex_1 list there has none and
    // folded to nothing, rows and the empty line both gone.
    const tall = Math.min(8, Math.max(1, list.length)) * 44;
    return v_flex().id("parked").w_full().bg(t.popover).p(5).text_size(12.8)
      .child(div().px(9).pt(4).pb(6).text_size(11).text_color(t.dim).child("Put away in this space, still running"))
      .child(v_flex().id("parked-list").h(tall).flex_none().overflow_y_scrollbar()
        .when(list.length === 0, el => el.child(div().h(44).px(9).flex().items_center().text_color(t.dim).child("Nothing put away")))
        .children(list.map(k => this.row(t, k))));
  }
}
