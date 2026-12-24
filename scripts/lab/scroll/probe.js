// The scroll lab's in-page probe (scripts/lab/scroll/jiggle.ts injects it into the app, `?demo&busy=N`).
// `__scrollLab.run(opts)` puts the session transcript into one of the lab's modes, records every
// frame for `seconds`, and returns what moved in what the frames painted: an intersection observer
// made in each frame's requestAnimationFrame gets its first entries computed in that frame's
// rendering, after layout and the resize observers, so a frame painted with a scroll write but
// without the row positions that go with it shows up. A sample taken in a task after the frame does
// not do: a task can run before it (a React commit; WebKit runs one first at times) and show a state
// no frame painted, the list's position corrected for rows the virtualiser moves in the next frame's
// resize observers (`afterFrame` in the result counts those, for comparison).
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const scroller = () => document.querySelector('[role="log"][aria-label="Transcript"]');

  /** Rows on screen: [id, top relative to the scroller's top, height] (the DOM now, not what was painted). */
  function rowsOnScreen(el) {
    const top = el.getBoundingClientRect().top;
    const h = el.clientHeight;
    const out = [];
    for (const r of el.querySelectorAll("[data-row-id]")) {
      const b = r.getBoundingClientRect();
      const y = b.top - top;
      if (y + b.height > 0 && y < h) out.push([r.dataset.rowId, y, b.height]);
    }
    return out;
  }

  /** The live task card: the row of the task call whose title names `match`. */
  function cardRow(el, match) {
    for (const r of el.querySelectorAll("[data-row-id]")) if (r.textContent.includes(match)) return r;
    return null;
  }

  /** Content offset of `row` (its top in the scroller's content). */
  const contentTop = (el, row) => row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;

  /**
   * Lets go of the bottom as a user does (a wheel turn up) and scrolls to `top` in the same task, as
   * the wheel's own scroll would: the scroll event a frame later reports `top`, not the bottom.
   */
  async function scrollAway(el, top) {
    for (let i = 0; i < 10; i++) {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
      el.scrollTop = top;
      await frame();
      await frame();
      await frame();
      if (pill()) return;
    }
  }

  /** Back to the bottom as a user scrolling there does (no "Jump to latest": that one glides). */
  async function follow(el) {
    for (let i = 0; i < 120; i++) {
      el.scrollTop = el.scrollHeight;
      await frame();
      if (el.scrollHeight - el.clientHeight - el.scrollTop <= 1 && !pill()) break;
    }
  }

  /**
   * The "Jump to latest" pill shows while the list does not follow the bottom (the transcript's own:
   * an ask card's option can say "Streaming" too).
   */
  const pill = () => [...(scroller()?.parentElement?.querySelectorAll("button") ?? [])].some((b) => /Jump to latest|Streaming|\d+ new/.test(b.textContent ?? ""));

  /**
   * Room in view below a transcript's rows (px): from below its last rendered row, its footer and the
   * content's padding down to the view's bottom (none for rows that don't fill the view); and how far
   * the view is from the content's end. Null while the list ends below its last rendered row (its last
   * rows are on their way in).
   */
  function room(el) {
    const rows = [...el.querySelectorAll("[data-row-id]")];
    const last = rows.at(-1);
    if (!last) return null;
    const content = el.firstElementChild;
    const list = last.parentElement;
    const bottom = last.getBoundingClientRect().bottom;
    if (list.getBoundingClientRect().bottom - bottom > 1.5) return null;
    const after = content.lastElementChild;
    const tail = (after && after !== list ? after.getBoundingClientRect().height : 0) + (Number.parseFloat(getComputedStyle(content).paddingBottom) || 0);
    const top = el.getBoundingClientRect().top;
    const end = bottom + tail;
    const short = end - top + el.scrollTop <= el.clientHeight + 1;
    return { blank: short ? 0 : top + el.clientHeight - end, fromEnd: el.scrollHeight - el.clientHeight - el.scrollTop };
  }

  /** Room below the rows held this long at a stretch is not the list letting it go (it does once the rows held still a moment). */
  const ROOM_HELD_MS = 1000;
  /** The app closes a session this long after it was last shown (its 8 s linger, and a little). */
  const CLOSED_MS = 9500;

  /** A click on `key`'s card (the board's; the phone's Flock row), as a person opens a session there. */
  function clickCard(key) {
    const card = document.querySelector(`[data-morph="surface"][data-morph-key="${CSS.escape(key)}"]`);
    const target = card?.querySelector('[data-morph="name"]') ?? card?.querySelector("span");
    if (!target) return false;
    target.scrollIntoView({ block: "center" });
    target.click();
    return true;
  }

  /**
   * One visit: `open()` and, every frame for 2.5 s once the transcript's first rows are in, the room in
   * view below its rows: the most, the longest stretch it stayed (ms), and where the view ended.
   */
  async function visit(label, open) {
    if (!open()) return { ...label, error: "no card to click" };
    const start = performance.now();
    while (!scroller()?.querySelector("[data-row-id]") && performance.now() - start < 15000) await frame();
    const t0 = performance.now();
    let worst = 0;
    let roomy = 0;
    let frames = 0;
    let last = null;
    let held = 0;
    let since = null;
    while (performance.now() - t0 < 2500) {
      await frame();
      const el = scroller();
      last = el && room(el);
      if (!last) continue;
      frames++;
      worst = Math.max(worst, last.blank);
      if (last.blank > 1) {
        roomy++;
        since ??= performance.now();
        held = Math.max(held, performance.now() - since);
      } else since = null;
    }
    return {
      ...label,
      frames,
      roomyFrames: roomy,
      maxBlank: +worst.toFixed(1),
      heldMs: Math.round(held),
      blank: last ? +last.blank.toFixed(1) : null,
      fromEnd: last ? +last.fromEnd.toFixed(1) : null,
      following: !pill(),
    };
  }

  /**
   * Mode `open`: opening a long transcript lands on its last rows, and stays on them. From the board
   * (the phone's Flock):
   * - by the address (as the sidebar opens a session), into each of `routes`, `rounds` times;
   * - by a click on the card of each of `cards` (on the phone a tap on its row: the card flies into
   *   the header, the session slides in), then once more after the app closed it: with the demo's
   *   `?lag=N` the host answers N ms late and what the app held of the session shows first, as a
   *   device's session cache does, replaced by the host's rows once they come.
   * Every frame for 2.5 s once the first rows are in: the room in view below the rows (estimates the
   * list was sized on, then measured shorter; rows that render shorter a moment later or come back
   * shorter from the host) must not keep the view in empty room under them: none at the end, and
   * never for `ROOM_HELD_MS` at a stretch, the list still following the bottom.
   */
  async function openInto(routes, rounds, cards) {
    const visits = [];
    for (let round = 0; round < rounds; round++) {
      for (const route of routes) {
        location.hash = "#/";
        await sleep(1200);
        visits.push(
          await visit({ how: "address", route }, () => {
            location.hash = `#/${route}`;
            return true;
          }),
        );
      }
    }
    for (const key of cards) {
      for (const how of ["card", "card again"]) {
        location.hash = "#/";
        await sleep(how === "card" ? 1200 : CLOSED_MS);
        visits.push(await visit({ how, route: `agent/${key.replace("::", "/")}` }, () => clickCard(key)));
      }
    }
    // Settled on the rows' end every time: no room below them, at the content's end (a live session's
    // view following its rows in), never held in room for long.
    const ok = visits.every((v) => !v.error && v.blank !== null && v.blank <= 1 && v.heldMs < ROOM_HELD_MS && v.following && (v.how !== "address" || v.fromEnd <= 1));
    return { ok, visits };
  }

  /**
   * Mode `output`: following the bottom while calls end whose output is hundreds of lines, shown cut to
   * its last ones. Every painted frame, the room in view below the rows: the most, and the longest
   * stretch it was `HELD_PX` or more; `ended`: how many such calls ended meanwhile.
   */
  async function outputEnds(el, seconds) {
    const HELD_PX = 40;
    await follow(el);
    await sleep(1500);
    const cut = () => [...el.querySelectorAll("[data-row-id]")].filter((row) => [...row.querySelectorAll("button")].some((b) => /^\D*\d{3}.*Show all$/.test(b.textContent ?? ""))).map((row) => row.dataset.rowId);
    const before = new Set(cut());
    const ended = new Set();
    let worst = 0;
    let held = 0;
    let since = null;
    let frames = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < seconds * 1000) {
      await frame();
      frames++;
      const blank = room(el)?.blank;
      if (blank === undefined) continue;
      worst = Math.max(worst, blank);
      if (blank >= HELD_PX) {
        since ??= performance.now();
        held = Math.max(held, performance.now() - since);
      } else since = null;
      for (const id of cut()) if (!before.has(id)) ended.add(id);
    }
    return { kept: !pill(), frames, ended: ended.size, maxBlank: +worst.toFixed(1), most: Math.round(el.clientHeight / 4) + 1, heldMs: Math.round(held) };
  }

  /**
   * Mode `follow`: stuck to the bottom. `below-card`: scrolled up so the live task card sits just
   * above the view. `in-card`: the view's top in the middle of the card. `history`: a third of the way down.
   */
  async function place(el, mode, card) {
    await follow(el);
    if (mode === "follow") return;
    if (mode === "history") return scrollAway(el, Math.round(el.scrollHeight / 3));
    // Near the first loaded rows, just outside the band where older ones page in.
    if (mode === "older") return scrollAway(el, 760);
    // Where the card is (rows above it are history: that stays), then until enough rows came in
    // below it that the view there is not at the bottom.
    const r = cardRow(el, card);
    if (!r) return { error: `no row with "${card}" near the bottom` };
    const top = contentTop(el, r);
    const height = r.offsetHeight;
    for (let i = 0; i < 900 && top + height + el.clientHeight * 1.6 > el.scrollHeight; i++) await sleep(100);
    const target = mode === "in-card" ? top + Math.min(height / 2, height - 200) : top + height + 40;
    await scrollAway(el, Math.round(target));
  }

  /**
   * What a reader's eye is on, as the keeper has it (keeper.ts): the first row whose top is in the
   * view's upper half, else the first block below the view's top in the row across it (a subagent's
   * card in a tall task card), else the first row on screen. Held by row and the path down to it
   * (`resolve`): a block React renders anew in place is the same place.
   */
  function anchorOf(el) {
    const found = anchorNode(el);
    if (!found) return null;
    const path = [];
    for (let n = found.node; n && !n.dataset?.rowId; n = n.parentElement) path.unshift([...n.parentElement.children].indexOf(n));
    return { ...found, path };
  }

  function resolve(el, anchor) {
    if (anchor.node.isConnected) return anchor.node;
    let n = el.querySelector(`[data-row-id="${CSS.escape(anchor.row)}"]`);
    for (const i of anchor.path) n = n?.children[i];
    if (n) anchor.node = n;
    return n ?? null;
  }

  function anchorNode(el) {
    const top = el.getBoundingClientRect().top;
    const h = el.clientHeight;
    const visible = [...el.querySelectorAll("[data-row-id]")]
      .map((r) => [r, r.getBoundingClientRect()])
      .filter(([, b]) => b.height > 0 && b.bottom > top && b.top < top + h)
      .sort((a, b) => a[1].top - b[1].top);
    const lead = visible.find(([, b]) => b.top >= top && b.top < top + h / 2);
    if (lead) return { node: lead[0], row: lead[0].dataset.rowId };
    const [first] = visible;
    if (!first) return null;
    const block = first[1].top < top ? blockBelow(first[0], top) : null;
    return { node: block ?? first[0], row: first[0].dataset.rowId };
  }

  /** The keeper's (keeper.ts `blockBelow`): the first block in `row` whose top is at or below `edge` (client px). */
  function blockBelow(row, edge) {
    const moves = (n) => {
      const s = getComputedStyle(n);
      return s.transform !== "none" || s.position === "fixed" || s.position === "sticky";
    };
    let node = row;
    let deepest = null;
    for (let depth = 0; depth < 16; depth++) {
      let across = null;
      for (const child of node.children) {
        const r = child.getBoundingClientRect();
        if (r.height === 0 || r.bottom <= edge || moves(child)) continue;
        if (r.top >= edge) return child;
        across = child;
        break;
      }
      if (across === null) return deepest;
      deepest = across;
      node = across;
    }
    return deepest;
  }

  /**
   * Churn (`churn: ms`): every so often a row somewhere changes size by a fractional amount, as rows do
   * when images load, folds open, Markdown renders late: one above the view, the one across its top
   * edge (above that edge), one on screen, one below; a spacer goes in at the row's start or comes out.
   * The list must hold still all the same (in follow mode: nothing moves down).
   */
  function churner(el, mode, log) {
    let n = 0;
    const names = mode === "follow" ? ["above", "across", "on screen", "below"] : ["above", "across", "below"];
    return () => {
      const top = el.getBoundingClientRect().top;
      const bottom = top + el.clientHeight;
      const rows = [...el.querySelectorAll("[data-row-id]")].map((r) => [r, r.getBoundingClientRect()]);
      const above = rows.filter(([, b]) => b.bottom < top);
      const across = rows.filter(([, b]) => b.top < top && b.bottom > top);
      const onScreen = rows.filter(([, b]) => b.top >= top && b.bottom <= bottom);
      const below = rows.filter(([, b]) => b.top > bottom);
      // Reading, a row on screen changing moves what is under it: only follow mode churns those.
      const pools = mode === "follow" ? [above, across, onScreen, below] : [above, across, below];
      const which = n++ % pools.length;
      const pool = pools[which];
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (!pick) return;
      const row = pick[0];
      const old = row.querySelector(":scope > [data-lab-churn]");
      if (old) old.remove();
      else {
        const s = document.createElement("div");
        s.dataset.labChurn = "";
        s.style.height = `${(6 + Math.random() * 40).toFixed(2)}px`;
        row.prepend(s);
      }
      log.push([Math.round(performance.now()), names[which], row.dataset.rowId, old ? "out" : "in"]);
    };
  }

  /** Debugging (`trace: true`): every write to the list's scroll position and its content's floor, with where it came from. */
  function tracer(el) {
    const log = [];
    const own = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get() {
        return own.get.call(this);
      },
      set(v) {
        const before = own.get.call(this);
        own.set.call(this, v);
        const where = (new Error().stack ?? "").split("\n").slice(1, 7).map((s) => s.trim().replace(/^.*\/src\//, "").replace(/^.*node_modules\/\.vite\/deps\//, "").replace(/\?[tv]=\w+/, "").slice(0, 60)).join(" < ");
        log.push([performance.now(), "write", +before.toFixed(1), +(+v).toFixed(1), +own.get.call(this).toFixed(1), where]);
      },
    });
    const list = el.querySelector("[data-row-id]")?.parentElement;
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        const t = r.target;
        if (t === el.firstElementChild) log.push([performance.now(), "floor", t.style.minHeight]);
        else if (t === list) log.push([performance.now(), "list", t.style.height]);
        else if (t.dataset?.rowId) log.push([performance.now(), "top", t.dataset.rowId, t.style.top]);
      }
    });
    if (el.firstElementChild) mo.observe(el.firstElementChild, { attributes: true, attributeFilter: ["style"] });
    if (list) mo.observe(list, { attributes: true, attributeFilter: ["style"], subtree: true });
    // The virtualiser (from the list's React fiber): every size it takes for a row, and from which node.
    const virt = (() => {
      const key = list && Object.keys(list).find((k) => k.startsWith("__reactFiber"));
      for (let f = key ? list[key] : null; f; f = f.return)
        for (let h = f.memoizedState; h && typeof h === "object" && "next" in h; h = h.next) {
          const v = Array.isArray(h.memoizedState) ? h.memoizedState[0] : h.memoizedState;
          if (v && typeof v.resizeItem === "function" && typeof v.measureElement === "function") return v;
        }
      return null;
    })();
    const resizeItem = virt?.resizeItem;
    if (virt) {
      virt.resizeItem = function (index, size) {
        const key = this.options.getItemKey(index);
        const before = this.itemSizeCache.get(key);
        // The node whose `data-index` says `index` (what the virtualiser took the size from); no layout read.
        const at = list.querySelector(`:scope > [data-index="${index}"]`);
        log.push([performance.now(), "size", index, key, before, size, at?.dataset.rowId ?? null]);
        return resizeItem.call(this, index, size);
      };
    }
    log.push([performance.now(), "virtualizer", !!virt]);
    const onScroll = () => log.push([performance.now(), "scroll", el.scrollTop]);
    el.addEventListener("scroll", onScroll, { passive: true });
    return {
      log,
      stop() {
        delete el.scrollTop;
        if (virt) virt.resizeItem = resizeItem;
        mo.disconnect();
        el.removeEventListener("scroll", onScroll);
      },
    };
  }

  /**
   * The reader of mode `older`, called in a task after each frame with the time since the recording
   * began: scrolls up into the band where older rows page in (the transcript loads a page under
   * 480 px from the top), on a little, then back up through the page that came in, a wheel's worth
   * (at most 300 px) a frame, into the band again, while live rows come in at the bottom. Returns
   * whether it scrolled: then the anchor is what is at the view's top.
   */
  function reader(el) {
    let phase = 0;
    const step = (up) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: up > 0 ? -100 : 100, bubbles: true, cancelable: true }));
      el.scrollTop -= up;
      return true;
    };
    return (since) => {
      if (phase === 0 && since >= 1500) return (phase = 1), step(el.scrollTop - 300);
      if (phase === 1 && since >= 3500) return (phase = 2), step(-160);
      if (phase !== 2 || since < 5000) return false;
      step(Math.min(300, el.scrollTop - 300));
      if (el.scrollTop <= 480) phase = 3;
      return true;
    };
  }

  /**
   * Every frame: what it painted (`painted`), from an intersection observer made at the frame's start,
   * whose first entries the browser computes in that frame's rendering, after layout and the resize
   * observers, whatever tasks run before they are delivered; and a sample at the frame's start
   * (`raf`) and after it (`post`) for the scroll height and the rows' sizes. A churn change goes in
   * after the `post` sample, in that task, like any change a task makes between frames.
   *
   * The anchor must stay where the first painted frame shows it. A reader's step (mode `older`) goes
   * in when the newest frame's entries arrive; the new anchor is what the reader's eye is on then: the
   * first row whose top is in the view's upper half, its place where that frame painted it moved by
   * the reader's scroll (not where the DOM has it at that moment: between frames the DOM can be half
   * way through a change, the list's position corrected in a task for rows the virtualiser moves in
   * the next frame's resize observers, a state no frame shows); with none, the block at the view's
   * top (`anchorOf`), its place from the next painted frame.
   */
  async function record(el, seconds, churn, mode, trace) {
    const samples = [];
    const painted = [];
    const churned = [];
    const traced = trace ? tracer(el) : null;
    const churnOnce = churn ? churner(el, mode, churned) : null;
    let churnAt = performance.now() + (churn || 0);
    const read = mode === "older" ? reader(el) : null;
    const scrolls = [];
    const onScroll = () => scrolls.push([performance.now(), el.scrollTop]);
    el.addEventListener("scroll", onScroll, { passive: true });
    // "ResizeObserver loop completed with undelivered notifications": a frame whose resize observers
    // changed the size of a box observed no deeper than the ones they were told about; the browser
    // holds that box's notification to the next frame.
    const roLoops = [];
    const onError = (e) => /ResizeObserver loop/.test(e.message ?? "") && roLoops.push(performance.now());
    window.addEventListener("error", onError);
    const start = performance.now();
    const until = start + seconds * 1000;
    const ch = new MessageChannel();
    const first = anchorOf(el);
    let anchor = first && { ...first, base: null };
    const picked = [[start, anchor?.row, anchor?.path.join("/"), null, el.scrollTop]];
    const sample = (phase) => {
      const n = anchor?.base != null && resolve(el, anchor);
      const y = n ? n.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.base : null;
      samples.push({ t: performance.now(), phase, st: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight, rows: rowsOnScreen(el), anchor: y });
    };
    let frames = 0;
    const step = (all, h) => {
      const before = el.scrollTop;
      if (!read(performance.now() - start)) return;
      const moved = before - el.scrollTop;
      // The first row whose top is in the view's upper half after the step, where the frame painted it
      // moved by the step (still there: the list may have let one go since); none, the keeper's block
      // (anchorOf), its place from the next painted frame.
      const lead = [...all]
        .map(([id, [y]]) => [id, y + moved])
        .filter(([, at]) => at >= 0 && at < h / 2)
        .sort((a, b) => a[1] - b[1])
        .map(([id, at]) => [el.querySelector(`[data-row-id="${CSS.escape(id)}"]`), id, at])
        .find(([node]) => node);
      const block = lead ? null : anchorOf(el);
      anchor = lead ? { node: lead[0], row: lead[1], path: [], base: lead[2] } : block && { ...block, base: null };
      picked.push([performance.now(), anchor?.row, anchor?.path.join("/"), anchor?.base == null ? null : +anchor.base.toFixed(1), el.scrollTop]);
      traced?.log.push([performance.now(), "step", moved, anchor?.row, anchor?.base == null ? null : +anchor.base.toFixed(1)]);
    };
    const observe = () => {
      const t = performance.now();
      const frame = ++frames;
      const held = anchor;
      const node = held && resolve(el, held);
      const nodes = [el, ...el.querySelectorAll("[data-row-id]")];
      if (node && !nodes.includes(node)) nodes.push(node);
      // The viewport's observer, the list among its targets: where the list's top was in the same
      // computation (an observer rooted at the list has, now and then, reported its bounds as zero).
      const io = new IntersectionObserver((entries) => {
        io.disconnect();
        const box = entries.find((e) => e.target === el)?.boundingClientRect;
        if (!box) return;
        const top = box.top;
        const h = el.clientHeight;
        const rows = [];
        const all = new Map();
        let y = null;
        for (const e of entries) {
          const at = e.boundingClientRect.top - top;
          const height = e.boundingClientRect.height;
          if (e.target === node) y = at;
          const id = e.target.dataset?.rowId;
          if (!id) continue;
          all.set(id, [at, height]);
          if (at + height > 0 && at < h) rows.push([id, at, height]);
        }
        if (y != null && held.base == null) held.base = y;
        painted.push({ t, phase: "painted", rows, anchor: y == null ? null : y - held.base, st: trace ? [top, h, entries.length, el.scrollTop] : undefined });
        // Only on the newest frame's entries: an older frame's are stale once a newer one painted.
        if (read && frame === frames) step(all, h);
      });
      for (const n of nodes) io.observe(n);
    };
    ch.port1.onmessage = () => {
      sample("post");
      const now = performance.now();
      if (churnOnce && now >= churnAt) {
        churnAt += churn;
        churnOnce();
      }
    };
    await new Promise((done) => {
      const tick = () => {
        sample("raf");
        observe();
        ch.port2.postMessage(0);
        if (performance.now() < until) requestAnimationFrame(tick);
        else setTimeout(done, 100);
      };
      requestAnimationFrame(tick);
    });
    el.removeEventListener("scroll", onScroll);
    window.removeEventListener("error", onError);
    ch.port1.close();
    traced?.stop();
    painted.sort((a, b) => a.t - b.t);
    const what = first && { row: first.row, tag: first.node.tagName.toLowerCase(), text: first.node.textContent.slice(0, 50) };
    const t0 = samples[0]?.t ?? 0;
    const rel = (rows) => rows.map(([t, ...rest]) => [Math.round(t - t0), ...rest]);
    // An older page coming in makes the list thousands of pixels taller at once.
    let pages = 0;
    for (let i = 1; i < samples.length; i++) if (samples[i].sh - samples[i - 1].sh > 2000) pages++;
    // When the rows changed on purpose (a churn, a reader's step): a move then is not a flip.
    const changes = [...churned.map((c) => c[0]), ...picked.slice(1).map((p) => p[0])];
    return { samples, painted, scrolls, anchor: what, anchors: rel(picked).slice(0, 12), steps: picked.length - 1, pages, changes, roLoops: roLoops.length, churned: rel(churned), trace: traced ? rel(traced.log) : null };
  }

  /** Rows whose height changed while recorded, most changes first (what makes the list move). */
  function heightChanges(el, samples) {
    const seen = new Map();
    for (const s of samples)
      for (const [id, , h] of s.rows) {
        const r = seen.get(id) ?? { id, changes: 0, last: h, min: h, max: h };
        if (Math.abs(h - r.last) > 0.01) r.changes++;
        r.last = h;
        r.min = Math.min(r.min, h);
        r.max = Math.max(r.max, h);
        seen.set(id, r);
      }
    return [...seen.values()]
      .filter((r) => r.changes > 0)
      .sort((a, b) => b.changes - a.changes)
      .slice(0, 8)
      .map(({ id, changes, min, max }) => ({ id, changes, min: +min.toFixed(2), max: +max.toFixed(2), text: el.querySelector(`[data-row-id="${CSS.escape(id)}"]`)?.textContent.slice(0, 60) ?? "" }));
  }

  /**
   * Mode (b): the anchor (`anchorOf`: at the start, and after each reader's step) must not move on
   * screen by more than `q.limit`; samples carry its move. And what is left over of a row's change
   * (a fraction of the scroll step) must neither grow (`maxAbsDev` stays within the limit for the
   * whole run) nor show as a move and back (`flips`: the anchor moved by more than a layout unit and
   * was back within two frames, with nothing changed in between, `changes`: churn, the reader's steps).
   */
  function analyseAnchor(samples, anchor, t0, q, changes = []) {
    const from = samples.findIndex((s) => s.anchor != null);
    if (!anchor || from < 0) return { error: "nothing to anchor on screen" };
    let max = 0;
    let off = 0;
    let excursions = 0;
    let inside = true;
    let missing = 0;
    let carried = 0;
    const missed = [];
    const events = [];
    const seen = samples.slice(from).filter((s) => {
      // Unmounted: the list scrolled it far away (its last jump is in `max`).
      if (s.anchor != null) return true;
      missing++;
      if (missed.length < 10) missed.push(Math.round(s.t - t0));
      return false;
    });
    for (const s of seen) {
      const d = s.anchor;
      max = Math.max(max, Math.abs(d));
      if (Math.abs(d) > q.unit) carried++;
      const out = Math.abs(d) > q.limit;
      if (out) off++;
      if (out && inside) {
        excursions++;
        if (events.length < 25) events.push({ t: Math.round(s.t - t0), phase: s.phase, d: +d.toFixed(2), st: s.st });
      }
      inside = !out;
    }
    const quiet = (a, b) => !changes.some((t) => t > a && t <= b);
    let flips = 0;
    const flipped = [];
    for (let i = 1; i + 1 < seen.length; i++) {
      const [a, b] = [seen[i - 1], seen[i]];
      if (Math.abs(b.anchor - a.anchor) <= q.unit) continue;
      const back = seen.slice(i + 1, i + 3).find((c) => Math.abs(c.anchor - a.anchor) <= q.unit);
      if (back && quiet(a.t, back.t)) {
        flips++;
        if (flipped.length < 10) flipped.push([Math.round(b.t - t0), +a.anchor.toFixed(2), +b.anchor.toFixed(2)]);
      }
    }
    return { anchor, maxAbsDev: +max.toFixed(2), samplesOff: off, excursions, missing, missed, carried, flips, flipped, events };
  }

  /**
   * What the browser keeps of a scroll position, measured on a scroller of the probe's own: fractional
   * positions written and read back, the step between the positions it keeps (0: any), and the
   * layout unit (box edges are multiples of it: 1/64 px in Chromium and WebKit). The keeper puts the
   * list on the nearest kept position, so a fraction of a row's change can be left over: up to half a
   * step, measured to a layout unit. That is `limit`, what no scroll logic can do better than here.
   */
  function quantum() {
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;left:0;top:0;width:50px;height:50px;overflow:auto;visibility:hidden;pointer-events:none";
    const fine = document.createElement("div");
    fine.style.height = "0.3px";
    const tall = document.createElement("div");
    tall.style.height = "100000px";
    box.append(fine, tall);
    document.body.append(box);
    const pairs = [1000.1, 1000.25, 1000.4, 1000.5, 1000.6, 1000.75, 1000.9, 1001.3].map((v) => {
      box.scrollTop = v;
      return [v, box.scrollTop];
    });
    const h = fine.getBoundingClientRect().height;
    box.remove();
    const exact = pairs.every(([v, r]) => Math.abs(v - r) < 1e-3);
    const kept = [...new Set(pairs.map(([, r]) => r))].sort((a, b) => a - b);
    const step = exact ? 0 : Math.min(1, ...kept.slice(1).map((r, i) => r - kept[i]));
    let k = 0;
    while (k < 12 && Math.abs(h * 2 ** k - Math.round(h * 2 ** k)) > 1e-6) k++;
    const unit = 1 / 2 ** k;
    const how = exact ? "keeps any" : pairs.every(([v, r]) => r <= v + 1e-6) ? "drops the fraction" : "rounds";
    return { step: +step.toFixed(4), how, read: pairs.filter(([v]) => v === 1000.4 || v === 1000.6), unit, dpr: devicePixelRatio, limit: +(step / 2 + unit).toFixed(4) };
  }

  /** Mode (a): no row on screen may move down (the view moving up) by more than `limit`, and no move up may come back. */
  function analyseFollow(samples, t0, limit) {
    let downs = 0;
    let maxDown = 0;
    let backs = 0;
    let lastUp = -Infinity;
    const events = [];
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1];
      const b = samples[i];
      const prev = new Map(a.rows.map(([id, y]) => [id, y]));
      let down = 0;
      let up = 0;
      const moved = [];
      for (const [id, y] of b.rows) {
        const p = prev.get(id);
        if (p === undefined) continue;
        down = Math.max(down, y - p);
        up = Math.max(up, p - y);
        if (Math.abs(y - p) > limit) moved.push([id, +p.toFixed(1), +y.toFixed(1)]);
      }
      if (up > limit) lastUp = i;
      if (down > limit) {
        downs++;
        maxDown = Math.max(maxDown, down);
        // A move down within a few samples of a move up: it came back.
        if (i - lastUp <= 8) backs++;
        // The frame before and this one, every row on screen (id, top, height): what grew, what moved.
        const rows = (s) => s.rows.map(([id, y, h]) => `${id}@${y.toFixed(1)}+${h.toFixed(1)}`).join(" ");
        if (events.length < 25)
          events.push({
            t: Math.round(b.t - t0),
            phase: b.phase,
            down: +down.toFixed(2),
            moved: moved.slice(0, 6),
            before: rows(a),
            after: rows(b),
            next: samples.slice(i + 1, i + 3).map(rows),
          });
      }
    }
    return { downMoves: downs, maxDown: +maxDown.toFixed(2), cameBack: backs, events };
  }

  /** Frames a view following the bottom may sit still above the content's end (the glide's step comes a frame later). */
  const STALL = 3;

  /**
   * Mode (a) too: the view keeps up with the bottom. After every frame (`post` samples), how far the
   * content's end is below the view: a view held still more than a pixel above it for `STALL` frames
   * or more stopped following (what comes in stays out of view). `stalls`, the longest one (frames),
   * how far above the end the view sat in them (px), and when the first ones began.
   */
  function keptUp(samples, t0) {
    let still = 0;
    let stalls = 0;
    let longest = 0;
    let behind = 0;
    const stalled = [];
    for (let i = 1; i < samples.length; i++) {
      const s = samples[i];
      const gap = s.sh - s.ch - s.st;
      still = gap > 1 && Math.abs(s.st - samples[i - 1].st) < 0.01 ? still + 1 : 0;
      if (still < STALL) continue;
      if (still === STALL) {
        stalls++;
        if (stalled.length < 10) stalled.push([Math.round(s.t - t0), +gap.toFixed(1)]);
      }
      longest = Math.max(longest, still);
      behind = Math.max(behind, gap);
    }
    return { stalls, stallFrames: STALL, longestStall: longest, stalledBehind: +behind.toFixed(1), stalled };
  }

  window.__scrollLab = {
    /** A mode's result, with the motion level the app ran at (html[data-motion]) and whether the page prefers reduced motion. */
    async run(opts) {
      const motion = { level: document.documentElement.dataset.motion ?? null, prefersReduced: matchMedia("(prefers-reduced-motion: reduce)").matches };
      return { ...(await runMode(opts)), motion };
    },
  };

  async function runMode({ mode = "follow", seconds = 60, card = "Audit every handler for per-request", settle = 1500, churn = 0, trace = false } = {}) {
    const el = scroller();
    if (!el) return { error: "no transcript" };
    const q = quantum();
    if (mode === "quantum") return { mode, kept: true, quantum: q };
    // By the address, sessions that hold still: the docs one's code card is estimated a screen taller than
    // it is. By their cards, live ones whose last rows change while the app has them closed and right
    // after they show (`?long`'s pool: board messages and replies; ci's running turn).
    if (mode === "open") return { mode, kept: true, quantum: q, ...(await openInto(["agent/forge/docs", "agent/forge/reconnect", "agent/forge/pricing"], 2, ["forge::pool", "forge::ci"])) };
    if (mode === "output") return { mode, seconds, quantum: q, ...(await outputEnds(el, seconds)) };
    const placed = await place(el, mode, card);
    if (placed?.error) return { mode, ...placed };
    await sleep(settle);
    const following = !pill();
    const { samples, painted, scrolls, anchor, anchors, steps, pages, changes, roLoops, churned, trace: log } = await record(el, seconds, churn, mode, trace);
    const frames = painted.length;
    const t0 = samples[0]?.t ?? 0;
    const analyse = (s) => (mode === "follow" ? analyseFollow(s, t0, q.limit) : analyseAnchor(s, anchor, t0, q, changes));
    const post = samples.filter((s) => s.phase === "post");
    const result = { ...analyse(painted), ...(mode === "follow" ? keptUp(post, t0) : {}), quantum: q, limit: q.limit, heightChanges: heightChanges(el, samples) };
    // The same checks on the samples taken in a task right after each frame: tasks that ran before
    // it (a React commit) can show states no frame painted (WebKit runs those first at times).
    const afterFrame = analyse(post);
    result.afterFrame = mode === "follow" ? { downMoves: afterFrame.downMoves, maxDown: afterFrame.maxDown } : { maxAbsDev: afterFrame.maxAbsDev, excursions: afterFrame.excursions };
    // The list must have stayed in the mode it was put in (a list that caught the bottom again measures nothing).
    const kept = following === (mode === "follow") && !pill() === following;
    // Tracing: what happened in the half second before each of the first moves (and an anchor gone).
    const around = log
      ? [...(result.events ?? []).slice(0, 3), ...(result.missed ?? []).slice(0, 2).map((t) => ({ t, missing: true }))].map((e) => {
          const from = e.t - 600;
          const at = (rows) => rows.filter((r) => r[0] >= from && r[0] <= e.t + 120);
          // The rows that moved (follow), else the first three.
          const ids = e.moved?.map(([id]) => id);
          const shown = (rows) => (ids ? rows.filter(([id]) => ids.includes(id)) : rows.slice(0, 3)).map(([id, y]) => `${id}@${y.toFixed(1)}`).join(" ");
          const frames = [...samples, ...painted].map((s) => [Math.round(s.t - t0), s.phase, typeof s.st === "number" ? +s.st.toFixed(1) : (s.st ?? ""), s.sh ?? "", s.anchor == null ? null : +s.anchor.toFixed(1), shown(s.rows)]);
          return { event: e, log: [...at(log), ...at(churned).map((c) => [c[0], "churn", ...c.slice(1)]), ...at(frames)].sort((a, b) => a[0] - b[0]) };
        })
      : undefined;
    return { mode, seconds, churn, frames, kept, pages, steps, anchors, roLoops, scrollEvents: scrolls.length, overflowAnchor: getComputedStyle(el).overflowAnchor, ...result, churned: churned.slice(0, 60), around };
  }
})();
