// The terminals put away in a space (deligoez-pane's put-away button): still
// running, without a pane. Opened as a popup by deligoez-tabs' put-away button,
// props { space }. Each row: peek at it over the tab, put it back as a pane
// beside the one it was next to (or as a tab), or stop it (a second click).

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { terminals, panes, spaces, run, theme, home, props, closeOverlay } from "herdr";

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

export default class Parked extends View {
  init() { this.stopping = null; }

  close() { closeOverlay(props().overlay); }

  // Back beside the pane it was next to, when that pane is still there: focus
  // it (its tab with it), then keep the terminal to its right. Else a new tab.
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

  action(t, id, label, onClick, danger = false) {
    return div().id(id).px(7).h(22).flex().items_center().rounded(5).flex_none().text_size(11.5)
      .text_color(danger ? t.blocked : t.muted).hover(s => s.bg(t.hover).text_color(danger ? t.blocked : t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  row(t, k) {
    const name = k.labels?.[`${PARKED}name`] || k.name || k.title || k.program?.name || k.address;
    const live = k.title && k.title !== name ? k.title : "";
    const where = folder(k.labels?.[`${PARKED}cwd`]);
    const p = k.program;
    const pic = p?.icon ? (p.tint ? svg(p.icon).size(14).flex_none().text_color(t.muted) : image(p.icon).w(14).h(14).flex_none()) : svg("icons/shell.svg").size(14).flex_none().text_color(t.muted);
    const sure = this.stopping === k.address;
    return h_flex().id(`parked-${k.address}`).h(44).px(9).gap(9).rounded(7).items_center().flex_none()
      .hover(s => s.bg(t.selected))
      .on_click(() => { this.close(); run("terminal.peek", { terminal: k.address }); })
      .child(pic)
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_color(t.foreground).child(name))
        .when(Boolean(live || where), el => el.child(div().truncate().text_size(11).text_color(t.dim).child([live, where].filter(Boolean).join(" · ")))))
      .child(this.action(t, `peek-${k.address}`, "Peek", () => { this.close(); run("terminal.peek", { terminal: k.address }); }))
      .child(this.action(t, `back-${k.address}`, "Put back", () => this.putBack(k)))
      .child(this.action(t, `stop-${k.address}`, sure ? "Stop it?" : "Stop", (cx) => {
        if (!sure) { this.stopping = k.address; cx.notify(); return; }
        this.stopping = null;
        run("terminal.kill", { terminal: k.address });
        cx.notify();
      }, true));
  }

  render() {
    const t = theme();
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
