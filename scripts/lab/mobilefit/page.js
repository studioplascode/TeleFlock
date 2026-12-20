// MobileFit's in-page side (classic script, no imports): `window.__mf`.
//
//   __mf.scaler   Android WebView's text zoom, emulated for Chromium (CDP has no setting for it).
//   __mf.touch    the phone's media features (hover: none, pointer: coarse) for an engine on a desktop.
//   __mf.detect   what the audit reports, as JSON.
//   __mf.h        helpers the scenes drive the app with.
//
// The text zoom. A WebView whose embedder never calls `setTextZoom` gets the system font scale as its
// text zoom (AwSettings.updateFontScaleLocked: textZoom = fontScale × 100; aw_settings.cc hands it to
// Blink as the frame's text zoom factor). Blink multiplies every computed font size by it
// (FontBuilder::GetComputedSizeFromSpecifiedSize) and every line height given as a length
// (StyleBuilderConverter::ConvertLineHeight; a number follows the font). em and rem keep resolving
// against the specified, unzoomed font size (CSSToLengthConversionData::FontSizes), so a box sized in
// em keeps its size; ex, ch, cap, ic and lh come from the zoomed font and grow with it. getComputedStyle
// reports the zoomed sizes. `text-size-adjust` changes none of it: it only steers the text autosizer,
// which a WebView runs only in the TEXT_AUTOSIZING layout mode.
//
// The scaler. Each element's font size, and its line height where that is a length, is pinned inline
// to its value at scale 1 × `--mf-s`, measured with the element's region and everything above it at
// scale 1; a MutationObserver re-pins whatever changes (nodes, attributes, inline font styles) before
// the task that changed it ends. Style sheets are rewritten once: a length in em outside the font
// properties becomes `em / --mf-s` (Blink's em, the unzoomed size), and a pseudo-element's own font
// size or line height given as an absolute length is multiplied. Every change the scaler makes runs
// with transitions at zero duration and is read in before they come back: the app's reduced-motion
// rule gives every property a 0.01 ms transition, and a read right after a change returns the
// transition's start value, the old scaled size, which a pin measured from it would scale again.
// `scaler.verify()`, the self-test the audit runs with each detection, checks every element and
// pseudo-element against the page with every pin lifted: font size and line height × the scale.
// Where it differs from Blink: rlh (the root's line height stays unzoomed here); SVG text is left alone.
(() => {
  if (window.__mf) return;
  // what went wrong in the page, for a scene that never got ready
  window.__mfErrors = [];
  window.addEventListener("error", (e) => window.__mfErrors.push(String(e.message || e.error)));
  window.addEventListener("unhandledrejection", (e) => window.__mfErrors.push(String(e.reason?.message ?? e.reason)));
  const VAR = "--mf-s";

  // ------------------------------------------------------------------ text scaler (Chromium)
  const scaler = (() => {
    const XHTML = "http://www.w3.org/1999/xhtml";
    const S = `var(${VAR}, 1)`;
    const NOPIN = new Set(["SCRIPT", "STYLE", "HEAD", "META", "LINK", "TITLE", "TEMPLATE", "NOSCRIPT", "BASE"]);
    const FONT_PROPS = new Set(["font", "font-size", "line-height"]);
    /** A length in em (not rem): `$1` what precedes it, `$2` the number. */
    const EM = /(^|[^\w.-])(-?(?:\d+\.?\d*|\.\d+))em\b/g;
    const PSEUDO = /::(?:before|after|placeholder|marker|first-letter|first-line|file-selector-button|-webkit-input-placeholder|details-content)/;
    const VAR_REF = /var\(\s*(--[\w-]+)/g;
    /** element → { [property]: { was: [value, priority] the pin replaced, pin: its value, priority } } */
    const pins = new WeakMap();
    const pending = new Set();
    /** style sheets already rewritten (or unreadable) */
    const rewritten = new WeakSet();
    let observer = null;
    let scale = 1;
    let still = null;

    const pinnable = (el) => el.namespaceURI === XHTML && el !== document.documentElement && !NOPIN.has(el.tagName);

    /**
     * Runs `fn` with every transition at zero duration and reads the styles it changed in before they
     * come back, so none of them animates (or hands a read its start value). The layer is the first one
     * declared, so its !important outranks the app's (`html[data-motion=reduced] *`). A font size or line
     * height already on its way (an inline size the app wrote, read before the scaler saw it) is
     * finished first.
     */
    function quiet(fn) {
      if (!still?.isConnected) {
        still = document.createElement("style");
        still.textContent = "@layer mf-still { *, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; } }";
        document.head.prepend(still);
      }
      still.disabled = false;
      for (const a of document.getAnimations()) if (a instanceof CSSTransition && (a.transitionProperty === "font-size" || a.transitionProperty === "line-height")) a.finish();
      try {
        return fn();
      } finally {
        void document.documentElement.offsetWidth;
        still.disabled = true;
        // the scaler's own writes: nothing to re-pin
        observer?.takeRecords();
      }
    }

    /** A declaration block's declarations: [property, value, important]. */
    function decls(text) {
      const out = [];
      let depth = 0;
      let quote = "";
      let start = 0;
      for (let i = 0; i <= text.length; i++) {
        const ch = text[i];
        if (quote) {
          if (ch === quote && text[i - 1] !== "\\") quote = "";
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
        else if ((ch === ";" && depth === 0) || i === text.length) {
          const d = text.slice(start, i).trim();
          start = i + 1;
          const colon = d.indexOf(":");
          if (colon <= 0) continue;
          const name = d.slice(0, colon).trim();
          let value = d.slice(colon + 1).trim();
          const important = /!\s*important$/i.test(value);
          if (important) value = value.replace(/\s*!\s*important$/i, "");
          out.push([name.startsWith("--") ? name : name.toLowerCase(), value, important]);
        }
      }
      return out;
    }

    function* styleRules(rules) {
      for (const r of rules) {
        if (r instanceof CSSImportRule) {
          try {
            if (r.styleSheet) yield* styleRules(r.styleSheet.cssRules);
          } catch {
            /* another origin */
          }
          continue;
        }
        if (r instanceof CSSKeyframesRule) continue;
        if (r.style && (r instanceof CSSStyleRule || r.constructor.name === "CSSNestedDeclarations")) yield r;
        if (r.cssRules) yield* styleRules(r.cssRules);
      }
    }

    /** `var(--x, fallback)` as the root has it (the theme's sizes), else as given. */
    function resolve(value, depth = 0) {
      const m = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^]*))?\)$/.exec(value.trim());
      if (!m || depth > 5) return value.trim();
      return resolve(getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim() || m[2] || "", depth + 1);
    }
    /** An absolute length (px, rem, …) with nothing relative to the parent's font in it. */
    function absolute(value) {
      const v = resolve(value);
      return /(?:\d|\.)(?:px|rem|pt|pc|in|cm|mm|q)\b/i.test(v) && !/(?:\d|\.)(?:em|ex|ch|cap|ic|lh|rlh)\b|%|\b(?:smaller|larger|inherit|initial|unset|revert|revert-layer)\b|var\(/i.test(v);
    }

    /**
     * Rewrites the style sheets not rewritten yet: a length in em outside the font properties (and
     * outside custom properties a font size or line height reads) becomes `em / --mf-s`, the size
     * Blink's em has under text zoom; a pseudo-element's own font size or line height given as an
     * absolute length is multiplied by `--mf-s` (a pseudo-element can't be pinned inline).
     */
    function rewriteSheets() {
      const fresh = [];
      const all = [];
      for (const sheet of document.styleSheets) {
        if (sheet.ownerNode === still) continue;
        let rules;
        try {
          rules = sheet.cssRules;
        } catch {
          rewritten.add(sheet);
          continue;
        }
        const isNew = !rewritten.has(sheet);
        rewritten.add(sheet);
        for (const r of styleRules(rules)) {
          const d = decls(r.style.cssText);
          all.push(d);
          if (isNew) fresh.push([r, d]);
        }
      }
      if (fresh.length === 0) return;
      // custom properties a font size or line height reads, directly or through another one
      const defs = new Map();
      const fontVars = new Set();
      for (const d of all) {
        for (const [name, value] of d) {
          if (name.startsWith("--")) defs.set(name, [...(defs.get(name) ?? []), value]);
          else if (FONT_PROPS.has(name)) for (const [, v] of value.matchAll(VAR_REF)) fontVars.add(v);
        }
      }
      for (const name of fontVars) for (const value of defs.get(name) ?? []) for (const [, v] of value.matchAll(VAR_REF)) fontVars.add(v);
      for (const [r, d] of fresh) {
        const pseudo = PSEUDO.test(r.selectorText ?? r.parentRule?.selectorText ?? "");
        for (const [name, value, important] of d) {
          let next = value;
          if (FONT_PROPS.has(name)) {
            if (pseudo && name !== "font" && absolute(value)) next = `calc(${value} * ${S})`;
          } else if (!fontVars.has(name)) {
            next = value.replace(EM, `$1calc($2em / ${S})`);
          }
          if (next !== value) r.style.setProperty(name, next, important ? "important" : "");
        }
      }
    }

    /** Puts back what the pins replaced; a value the app wrote over a pin since is the element's own now. */
    function unpin(el) {
      const p = pins.get(el);
      if (!p) return;
      pins.delete(el);
      for (const prop in p) {
        const { was, pin, priority } = p[prop];
        if (el.style.getPropertyValue(prop) !== pin || el.style.getPropertyPriority(prop) !== priority) continue;
        if (was[0]) el.style.setProperty(prop, was[0], was[1]);
        else el.style.removeProperty(prop);
      }
    }

    /** The values a pin needs, read at scale 1: the font size, and the line height when it is a length (a number scales with the font and inherits as itself). */
    function measure(el) {
      const cs = getComputedStyle(el);
      const lh = el.computedStyleMap().get("line-height");
      return [cs.fontSize, lh instanceof CSSUnitValue && lh.unit === "number" ? null : lh instanceof CSSKeywordValue ? null : cs.lineHeight];
    }

    function pin(el, [fs, lh]) {
      const p = {};
      const put = (prop, value, priority) => {
        const was = [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)];
        el.style.setProperty(prop, value, priority);
        p[prop] = { was, pin: el.style.getPropertyValue(prop), priority };
      };
      put("font-size", `calc(${fs} * ${S})`, "important");
      if (lh) put("line-height", `calc(${lh} * ${S})`, "important");
      // em in the element's own style: Blink's em is the unzoomed size
      const inline = el.getAttribute("style");
      if (inline && /\dem\b/.test(inline)) {
        for (const [name, value, important] of decls(el.style.cssText)) {
          if (FONT_PROPS.has(name) || name.startsWith("--") || p[name]) continue;
          const next = value.replace(EM, `$1calc($2em / ${S})`);
          if (next !== value) put(name, next, important ? "important" : "");
        }
      }
      pins.set(el, p);
    }

    /**
     * Pins each root's subtree, measured at scale 1: `--mf-s` is 1 from the nearest pinned element above
     * each root down, so what the subtree inherits is its unscaled value.
     */
    function pinRoots(roots) {
      const list = [];
      const anchors = new Set();
      for (const r of roots) {
        if (!r.isConnected) continue;
        let a = r.parentElement;
        while (a && a !== document.documentElement && !pins.has(a)) a = a.parentElement;
        anchors.add(a ?? document.documentElement);
        const walk = document.createTreeWalker(r, NodeFilter.SHOW_ELEMENT);
        for (let el = r; el; el = walk.nextNode()) if (pinnable(el)) list.push(el);
      }
      if (list.length === 0) return 0;
      for (const el of list) unpin(el);
      for (const a of anchors) a.style.setProperty(VAR, "1");
      const vals = list.map(measure);
      for (let i = 0; i < list.length; i++) pin(list[i], vals[i]);
      for (const a of anchors) {
        if (a === document.documentElement) a.style.setProperty(VAR, String(scale));
        else a.style.removeProperty(VAR);
      }
      readIn(list);
      return list.length;
    }

    /**
     * Reads each element's style in, while transitions are off. A layout pass leaves out what
     * `content-visibility: auto` skips (Activity's days below the fold): measured at scale 1, such an
     * element would update only when it comes into view, outside `quiet`, and animate from that size.
     */
    function readIn(els) {
      for (const el of els) void getComputedStyle(el).fontSize;
    }

    /** Inline declarations text sizes can depend on: the font ones and custom properties. */
    function fontish(text) {
      const m = new Map();
      for (const [name, value] of decls(text ?? "")) if (FONT_PROPS.has(name) || name.startsWith("--")) m.set(name, value);
      return m;
    }

    function collect(records) {
      for (const r of records) {
        if (r.type === "childList") {
          let elements = false;
          for (const n of r.addedNodes) {
            if (n.nodeType !== 1 || NOPIN.has(n.tagName)) continue;
            pending.add(n);
            elements = true;
          }
          for (const n of r.removedNodes) if (n.nodeType === 1) elements = true;
          // siblings and the parent itself can match differently now (:first-child, :has(), …)
          if (elements && r.target.nodeType === 1 && pinnable(r.target)) pending.add(r.target);
        } else if (r.type === "attributes") {
          const el = r.target;
          if (!pinnable(el)) continue;
          if (r.attributeName === "style") {
            // a transform or an opacity: nothing a text size depends on
            const a = fontish(r.oldValue);
            const b = fontish(el.getAttribute("style"));
            if (a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)) continue;
          }
          pending.add(el);
        }
      }
    }

    /** Re-pins what changed since the last flush (and rewrites new style sheets). */
    function flush() {
      if (!observer) return 0;
      collect(observer.takeRecords());
      let fresh = false;
      for (const sheet of document.styleSheets) {
        if (!rewritten.has(sheet) && sheet.ownerNode !== still) {
          fresh = true;
          break;
        }
      }
      if (pending.size === 0 && !fresh) return 0;
      // the topmost of the pending elements: a pending descendant is pinned with its root
      const roots = [];
      for (const el of pending) {
        if (!el.isConnected) continue;
        let top = true;
        for (let a = el.parentElement; a; a = a.parentElement) {
          if (pending.has(a)) {
            top = false;
            break;
          }
        }
        if (top) roots.push(el);
      }
      pending.clear();
      return quiet(() => {
        if (fresh) rewriteSheets();
        return pinRoots(roots);
      });
    }

    function start() {
      if (observer) return;
      document.documentElement.style.setProperty(VAR, String(scale));
      observer = new MutationObserver((records) => {
        collect(records);
        flush();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeOldValue: true });
      quiet(() => {
        rewriteSheets();
        pinRoots([document.body]);
      });
    }

    /** Sets the scale, everything measured again (a new viewport can move media and container queries). */
    function set(s) {
      start();
      flush();
      scale = s;
      return quiet(() => pinRoots([document.body]));
    }

    /**
     * The self-test: every element's and pseudo-element's font size and line height must be its value
     * with every pin lifted and `--mf-s` at 1 (the page at scale 1) × the scale, within `tol` px, and no
     * transition of either may be running. The pins are lifted and put back within one task, nothing
     * renders in between. `root` limits what is checked (the pins lifted are all of them).
     */
    function verify(tol = 0.5, root = document.body) {
      start();
      flush();
      const all = [];
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      for (let el = document.body; el; el = walk.nextNode()) if (pinnable(el)) all.push(el);
      const els = root === document.body ? all : all.filter((el) => root.contains(el));
      const parts = [];
      for (const el of els) {
        parts.push([el, null]);
        for (const pe of ["::before", "::after"]) {
          const c = getComputedStyle(el, pe).content;
          if (c !== "none" && c !== "normal") parts.push([el, pe]);
        }
        if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.placeholder) parts.push([el, "::placeholder"]);
        if (getComputedStyle(el).display === "list-item") parts.push([el, "::marker"]);
      }
      const read = ([el, pe]) => {
        const c = getComputedStyle(el, pe);
        return [parseFloat(c.fontSize), c.lineHeight === "normal" ? null : parseFloat(c.lineHeight)];
      };
      const cur = parts.map(read);
      const running = document.getAnimations().filter((a) => a instanceof CSSTransition && (a.transitionProperty === "font-size" || a.transitionProperty === "line-height") && a.playState === "running").length;
      const base = quiet(() => {
        const back = [];
        for (const el of all) {
          const p = pins.get(el);
          if (!p) continue;
          for (const prop in p) {
            const { was, pin, priority } = p[prop];
            if (el.style.getPropertyValue(prop) !== pin || el.style.getPropertyPriority(prop) !== priority) continue;
            back.push([el, prop, pin, priority]);
            if (was[0]) el.style.setProperty(prop, was[0], was[1]);
            else el.style.removeProperty(prop);
          }
        }
        document.documentElement.style.setProperty(VAR, "1");
        const b = parts.map(read);
        for (const [el, prop, v, pr] of back) el.style.setProperty(prop, v, pr);
        document.documentElement.style.setProperty(VAR, String(scale));
        readIn(all);
        return b;
      });
      const bad = [];
      for (let i = 0; i < parts.length; i++) {
        const [fs, lh] = cur[i];
        const [bfs, blh] = base[i];
        const offFs = Math.abs(fs - bfs * scale) > tol;
        const offLh = (lh == null) !== (blh == null) || (lh != null && Math.abs(lh - blh * scale) > tol);
        if (!offFs && !offLh) continue;
        const [el, pe] = parts[i];
        bad.push({ selector: selector(el) + (pe ?? ""), text: snippet(el).slice(0, 40), fontSize: `${bfs} → ${fs} (want ${Math.round(bfs * scale * 100) / 100})`, lineHeight: `${blh ?? "normal"} → ${lh ?? "normal"}` });
      }
      return { scale, checked: parts.length, running, bad: bad.length, worst: bad.slice(0, 10) };
    }

    /**
     * Churn the app may not happen to do while a scene runs, on a fixture of its own: a transition on
     * every property, em and inherited sizes, number and length line heights, inline sizes the app
     * writes over and removes, a class, an attribute selector and a custom property that move a size,
     * a pseudo-element with a size of its own, a subtree moved under another font size, nodes added
     * deep. After each step (and the observer's flush) the fixture is verified, and its sizes are held
     * to what its own CSS says × the scale (a truth that doesn't go through the scaler). Returns the
     * failed steps.
     */
    async function selftest() {
      const css = document.createElement("style");
      css.textContent = `
        #__mf_fixture { position: fixed; left: -9999px; top: 0; width: 320px; font-size: 15px; line-height: 1.4; transition: all 0.3s; }
        #__mf_fixture * { transition: all 0.3s; }
        #__mf_fixture .big { font-size: 22px; line-height: 30px; }
        #__mf_fixture .em { font-size: 0.8em; }
        #__mf_fixture [data-size="l"] { font-size: 1.5rem; line-height: 120%; }
        #__mf_fixture .var { font-size: calc(var(--k, 1) * 10px); }
        #__mf_fixture .tag::before { content: "x"; font-size: 9px; line-height: 11px; }
        #__mf_fixture .fit { display: inline-block; width: 2em; letter-spacing: 0.1em; }
        #__mf_fixture ul li:first-child { font-size: 18px; }
      `;
      document.head.append(css);
      const fx = document.createElement("div");
      fx.id = "__mf_fixture";
      fx.innerHTML = `<p class="a">a <b>bold <i class="em">em</i></b></p><div class="b"><span class="tag">t</span><span class="var" style="--k: 1.2">v</span><span class="fit">w</span></div><ul><li>one</li><li>two</li></ul><section data-size="s"><p>deep <em>x</em></p></section>`;
      document.body.append(fx);
      const tick = async () => {
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      };
      const q = (s) => fx.querySelector(s);
      // [step, change, expected: [selector, pseudo-element, font size, line height?] at scale 1]
      const steps = [
        ["inserted", () => {}, [["p.a", null, 15, 21], ["i.em", null, 12], [".tag", "::before", 9, 11], [".var", null, 12], ["li:nth-child(1)", null, 18], ["li:nth-child(2)", null, 15]]],
        ["class grows a subtree", () => q("p.a").classList.add("big"), [["p.a", null, 22, 30], ["b", null, 22, 30], ["i.em", null, 17.6]]],
        ["attribute selector", () => q("section").setAttribute("data-size", "l"), [["section", null, 24, 28.8], ["section p", null, 24]]],
        ["custom property inline", () => q(".var").style.setProperty("--k", "1.6"), [[".var", null, 16]]],
        ["app writes a font size over the pin", () => (q("b").style.fontSize = "19px"), [["b", null, 19], ["i.em", null, 15.2]]],
        ["app removes it", () => (q("b").style.fontSize = ""), [["b", null, 22], ["i.em", null, 17.6]]],
        ["subtree moved under another size", () => q("section").append(q("b")), [["section > b", null, 24], ["i.em", null, 19.2]]],
        ["nodes added deep", () => q("section p").insertAdjacentHTML("beforeend", `<span class="em">new <u>deeper</u></span>`), [["section p span.em", null, 19.2], ["section p u", null, 19.2]]],
        ["first child replaced", () => q("ul").prepend(Object.assign(document.createElement("li"), { textContent: "zero" })), [["li:nth-child(1)", null, 18], ["li:nth-child(2)", null, 15]]],
        ["class removed", () => q("p.a").classList.remove("big"), [["p.a", null, 15, 21]]],
      ];
      const failed = [];
      for (const [name, act, expected] of steps) {
        act();
        await tick();
        // the fixture's elements (the page's own are verified with each detection)
        const v = verify(0.5, fx);
        const off = [];
        for (const [sel, pe, fs, lh] of expected) {
          const c = getComputedStyle(q(sel), pe);
          if (Math.abs(parseFloat(c.fontSize) - fs * scale) > 0.5 || (lh && Math.abs(parseFloat(c.lineHeight) - lh * scale) > 0.5)) off.push({ selector: sel + (pe ?? ""), fontSize: `${c.fontSize} (want ${fs * scale}px)`, lineHeight: lh ? `${c.lineHeight} (want ${lh * scale}px)` : undefined });
        }
        if (v.running || v.bad || off.length) failed.push({ step: name, running: v.running, worst: [...off, ...v.worst].slice(0, 4) });
      }
      // Blink's em: the box stays its unscaled size
      const fit = q(".fit");
      const w = parseFloat(getComputedStyle(fit).width);
      const want = parseFloat(getComputedStyle(fit).fontSize) / scale * 2;
      if (Math.abs(w - want) > 0.5) failed.push({ step: "em box keeps its unscaled size", worst: [{ width: w, want }] });
      fx.remove();
      css.remove();
      await tick();
      return failed;
    }

    return {
      start,
      set,
      /** Re-measures everything. */
      repin() {
        start();
        flush();
        return quiet(() => pinRoots([document.body]));
      },
      flush,
      verify,
      selftest,
      get scale() {
        return scale;
      },
    };
  })();

  // ------------------------------------------------------------------ phone media features (WebKitGTK on a desktop), or a mouse's (headless Chromium has no pointing device: hover none)
  const touch = (() => {
    const NEVER = "(max-width: 0px)";
    const ALWAYS = "(min-width: 0px)";
    // touch: no hover, a coarse pointer; mouse (`install("mouse")`): the reverse
    let map = [];
    const media = (phone) => [
      [/\(\s*hover\s*:\s*hover\s*\)/g, phone ? NEVER : ALWAYS],
      [/\(\s*hover\s*:\s*none\s*\)/g, phone ? ALWAYS : NEVER],
      [/\(\s*any-hover\s*:\s*hover\s*\)/g, phone ? NEVER : ALWAYS],
      [/\(\s*any-hover\s*:\s*none\s*\)/g, phone ? ALWAYS : NEVER],
      [/\(\s*pointer\s*:\s*fine\s*\)/g, phone ? NEVER : ALWAYS],
      [/\(\s*pointer\s*:\s*coarse\s*\)/g, phone ? ALWAYS : NEVER],
      [/\(\s*any-pointer\s*:\s*fine\s*\)/g, phone ? NEVER : ALWAYS],
      [/\(\s*any-pointer\s*:\s*coarse\s*\)/g, phone ? ALWAYS : NEVER],
      [/\(\s*hover\s*\)/g, phone ? NEVER : ALWAYS],
    ];
    const rewrite = (q) => map.reduce((t, [re, to]) => t.replace(re, to), q);
    const done = new WeakSet();
    function walk(rules) {
      for (const rule of rules) {
        if (rule.media && typeof rule.media.mediaText === "string") {
          const t = rule.media.mediaText;
          const n = rewrite(t);
          if (n !== t) rule.media.mediaText = n;
        }
        if (rule.cssRules) walk(rule.cssRules);
      }
    }
    function sheets() {
      for (const sheet of document.styleSheets) {
        if (done.has(sheet)) continue;
        try {
          walk(sheet.cssRules);
          done.add(sheet);
        } catch {
          /* not loaded yet or cross-origin */
        }
      }
    }
    return {
      install(kind = "touch") {
        if (window.__mfTouch) return;
        window.__mfTouch = true;
        map = media(kind === "touch");
        const mm = window.matchMedia.bind(window);
        window.matchMedia = (q) => mm(rewrite(String(q)));
        try {
          Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 });
        } catch {}
        const scan = () => sheets();
        new MutationObserver(scan).observe(document, { childList: true, subtree: true });
        document.addEventListener("DOMContentLoaded", scan);
        window.addEventListener("load", scan);
        setInterval(scan, 500);
      },
      sheets,
    };
  })();

  // ------------------------------------------------------------------ detection
  const INTERACTIVE =
    'button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="slider"], [contenteditable="true"]';

  const csCache = new Map();
  const css = (el) => {
    let c = csCache.get(el);
    if (!c) {
      c = getComputedStyle(el);
      csCache.set(el, c);
    }
    return c;
  };

  const clipsX = (c) => c.overflowX !== "visible";
  const clipsY = (c) => c.overflowY !== "visible";
  const scrollsX = (c) => c.overflowX === "auto" || c.overflowX === "scroll";
  const scrollsY = (c) => c.overflowY === "auto" || c.overflowY === "scroll";
  const fixedCb = (c) => c.transform !== "none" || c.filter !== "none" || c.perspective !== "none" || /paint|layout|strict|content/.test(c.contain) || /transform|filter/.test(c.willChange) || (c.backdropFilter && c.backdropFilter !== "none") || (c.containerType && c.containerType !== "normal");
  const absCb = (c) => c.position !== "static" || fixedCb(c);

  /** Ancestors whose overflow clips `el`, nearest first (containing blocks respected), each with what it does per axis. */
  function clippers(el) {
    const out = [];
    let pos = css(el).position;
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const c = css(a);
      let applies = true;
      if (pos === "fixed") {
        if (fixedCb(c)) pos = c.position;
        else applies = false;
      } else if (pos === "absolute") {
        if (absCb(c)) pos = c.position;
        else applies = false;
      } else {
        pos = c.position;
      }
      if (!applies) continue;
      if (clipsX(c) || clipsY(c) || (c.contain && /paint|strict|content/.test(c.contain))) {
        out.push({ el: a, c, x: clipsX(c) || /paint|strict|content/.test(c.contain), y: clipsY(c) || /paint|strict|content/.test(c.contain), sx: scrollsX(c), sy: scrollsY(c) });
      }
    }
    return out;
  }

  /** The clip box of a clipping ancestor: its padding box minus scrollbars, in viewport coordinates. */
  function clipBox(a) {
    const r = a.getBoundingClientRect();
    const l = r.left + a.clientLeft;
    const t = r.top + a.clientTop;
    return { left: l, top: t, right: l + a.clientWidth, bottom: t + a.clientHeight };
  }

  /** A sideways scroller laid out as one (a chip row, a tab strip, a code block): not a page that scrolls both ways. */
  function intendedHScroller(a, c) {
    if (!scrollsX(c)) return false;
    if (a.hasAttribute("data-hscroll") || a.tagName === "PRE" || a.closest("pre, table, .xterm, [data-code]") || a.querySelector(":scope > table, :scope > pre, :scope > code")) return true;
    if (!scrollsY(c)) return true;
    // overflow-x: auto turns a visible overflow-y into auto: a row that doesn't scroll down is a sideways row
    return a.scrollHeight <= a.clientHeight + 1;
  }

  function hiddenByAncestors(el) {
    let opacity = 1;
    for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
      const c = css(a);
      if (c.display === "none" || c.visibility === "hidden" || c.visibility === "collapse") return true;
      if (a.getAttribute("aria-hidden") === "true" || a.hasAttribute("inert")) return true;
      opacity *= parseFloat(c.opacity) || 0;
      if (opacity < 0.08) return true;
      if (c.clipPath && c.clipPath !== "none" && /inset\(50%|circle\(0/.test(c.clipPath)) return true;
      if (c.position === "absolute" && c.clip === "rect(0px, 0px, 0px, 0px)") return true;
    }
    return false;
  }

  function selector(el) {
    const part = (e) => {
      let s = e.tagName.toLowerCase();
      if (e.id) return `${s}#${e.id}`;
      const role = e.getAttribute("role");
      const label = e.getAttribute("aria-label");
      if (label) s += `[aria-label="${label.slice(0, 40)}"]`;
      else if (role) s += `[role="${role}"]`;
      for (const a of e.getAttributeNames()) {
        if (a.startsWith("data-") && !/^data-(state|status|side|align|orientation|radix|highlighted|disabled|motion|morph-key|row-id|index)/.test(a)) {
          const v = e.getAttribute(a);
          s += v && v.length < 24 ? `[${a}="${v}"]` : `[${a}]`;
          break;
        }
      }
      const cls = [...e.classList].filter((k) => !/[:[\]/]/.test(k) && k.length < 22).slice(0, 3);
      if (cls.length) s += `.${cls.join(".")}`;
      return s;
    };
    const parts = [];
    let e = el;
    for (let i = 0; e && e !== document.body && i < 4; i++, e = e.parentElement) {
      parts.unshift(part(e));
      if (e.id || e.getAttribute("aria-label")) break;
    }
    return parts.join(" > ");
  }

  const snippet = (el) => (el.getAttribute?.("aria-label") || el.textContent || el.getAttribute?.("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 70);
  const R = (r) => ({ x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, w: Math.round((r.right - r.left) * 10) / 10, h: Math.round((r.bottom - r.top) * 10) / 10 });
  const intersects = (r, b) => r.right > b.left + 0.5 && r.left < b.right - 0.5 && r.bottom > b.top + 0.5 && r.top < b.bottom - 0.5;

  /** The layer the audit looks at: an open modal (dialog, sheet) with what floats over it, else the page. */
  function layers() {
    const modals = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && css(d).visibility !== "hidden" && d.getAttribute("data-state") !== "closed";
    });
    const top = modals[modals.length - 1];
    const floats = [...document.querySelectorAll('[data-radix-popper-content-wrapper], [role="status"], [role="alert"], ol[tabindex="-1"], [data-sonner-toaster], [data-mf-layer]')];
    return top ? [top, ...floats.filter((f) => !top.contains(f))] : [document.body];
  }

  function textBlocks(el) {
    // the nearest ancestor (or self) that lays out lines: where text-overflow and line-clamp live
    for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
      const d = css(a).display;
      if (!d.startsWith("inline") || d === "inline-block" || d === "inline-flex" || d === "inline-grid") return a;
    }
    return el;
  }

  /**
   * Whether the text is cut on purpose inside `clip`: its block truncates it with an ellipsis, clamps its
   * lines, or a fade (mask) says there is more (a collapsed "Show more" body).
   */
  function ellipsized(textEl, clipEl, axis) {
    for (let a = textEl; a && a !== document.documentElement; a = a.parentElement) {
      const c = css(a);
      if (axis === "x" && c.textOverflow === "ellipsis" && c.overflowX !== "visible") return true;
      if (axis === "y" && ((c.webkitLineClamp && c.webkitLineClamp !== "none") || (c.lineClamp && c.lineClamp !== "none"))) return true;
      if ((c.maskImage && c.maskImage !== "none") || (c.webkitMaskImage && c.webkitMaskImage !== "none")) return true;
      if (a === clipEl) break;
    }
    return false;
  }

  /** A colour's alpha: rgb()/rgba() and color() (what color-mix() computes to). */
  function alphaOf(color) {
    if (!color || color === "transparent") return 0;
    const slash = /\/\s*([\d.]+)(%?)\s*\)\s*$/.exec(color);
    if (slash) return parseFloat(slash[1]) / (slash[2] ? 100 : 1);
    const m = /rgba?\(([^)]+)\)/.exec(color);
    return m ? parseFloat(m[1].split(/[ ,]+/).filter(Boolean)[3] ?? "1") : 1;
  }

  function background(c) {
    return alphaOf(c.backgroundColor) > 0.04 || (c.backgroundImage && c.backgroundImage !== "none") || (c.boxShadow && c.boxShadow !== "none" && /inset/.test(c.boxShadow)) || parseFloat(c.borderTopWidth) > 0.4;
  }

  /** A box that draws itself: a background, a border on any side, a shadow (a chip's tint, a pill's glass, a card's edge). */
  function paints(c) {
    if (alphaOf(c.backgroundColor) > 0.04 || (c.backgroundImage && c.backgroundImage !== "none") || (c.boxShadow && c.boxShadow !== "none")) return true;
    return ["Top", "Right", "Bottom", "Left"].some((s) => parseFloat(c[`border${s}Width`]) > 0.4 && c[`border${s}Style`] !== "none" && alphaOf(c[`border${s}Color`]) > 0.04);
  }

  /**
   * The painted box `el`'s content is drawn in: the nearest box that draws itself or is a control, from `el` itself (its
   * text) or from its parent (its own box). null where an out-of-flow box comes first (absolute or fixed: set where it
   * is on purpose, as a badge or a popover is) or none does.
   */
  function paintedOwner(el, self) {
    for (let a = self ? el : el.parentElement; a && a !== document.body; a = a.parentElement) {
      const c = css(a);
      if (c.display === "contents") continue;
      if (paints(c) || a.matches(INTERACTIVE)) return a;
      if (c.position === "absolute" || c.position === "fixed") return null;
    }
    return null;
  }

  /**
   * How far a text's glyphs sit inside its line box (Range rects are the font's whole ascent and descent: a box
   * with tight leading holds them, not the glyphs' empty room above): the font's box less the ink's, at the top and
   * the bottom, for this text's characters.
   */
  function inkInset(el, text) {
    const ctx = (inkInset.ctx ??= document.createElement("canvas").getContext("2d"));
    const c = css(el);
    ctx.font = `${c.fontStyle} ${c.fontWeight} ${c.fontSize} ${c.fontFamily}`;
    const m = ctx.measureText(text);
    return { top: Math.max(0, m.fontBoundingBoxAscent - m.actualBoundingBoxAscent), bottom: Math.max(0, m.fontBoundingBoxDescent - m.actualBoundingBoxDescent) };
  }

  /**
   * The stratum `el` is drawn in: its nearest out-of-flow ancestor (absolute, fixed or sticky: a bar the page scrolls
   * under, a badge, a popup, a virtual list's row), else the flow (null). Things in different strata lie on each other
   * on purpose; the floating checks above see to those.
   */
  function stratum(el) {
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const p = css(a).position;
      if (p === "absolute" || p === "fixed" || p === "sticky") return a;
    }
    return null;
  }

  /**
   * What floats over the content on purpose. The transcript's jump pills and message steppers, over the
   * log's bottom edge while it is scrolled up: they may lie on text given a backdrop that keeps them
   * readable over it, and on controls the content scrolls out from under them, never on ones that stay
   * (the composer). A popup a control opened (a listbox, a menu) lies over the page while it is open,
   * text and controls alike, given that backdrop.
   */
  const PILLS = '[role="log"] + .pointer-events-none';
  // with the toasts: a notification lies over whatever is there until it goes
  const POPUPS = '[role="listbox"], [role="menu"], ol[tabindex="-1"]';

  /**
   * The backdrop `el` has over what lies under it: its own or the nearest painted box above it up to
   * the float `root` and the box around it (a popup's panel around its list). Opaque, or translucent and
   * blurred enough that text behind doesn't read through; a gradient counts by its most transparent stop.
   */
  function readableBackdrop(el, root) {
    const stop = root.parentElement;
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const c = css(a);
      const stops = /gradient\(/.test(c.backgroundImage) ? (c.backgroundImage.match(/(?:rgba?|color)\([^()]*\)/g) ?? []) : [];
      const alpha = Math.max(alphaOf(c.backgroundColor), stops.length ? Math.min(...stops.map(alphaOf)) : 0);
      if (alpha > 0.04) {
        const blur = /blur\(([\d.]+)px\)/.exec(c.backdropFilter || c.webkitBackdropFilter || "");
        return alpha >= 0.9 || (alpha >= 0.6 && blur !== null && parseFloat(blur[1]) >= 8);
      }
      if (a === stop) break;
    }
    return false;
  }

  /** The nearest ancestor that draws a rounded box (the composer, a card, a chip row's pill). */
  function roundedBox(el) {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const c = css(a);
      const rad = parseFloat(c.borderTopLeftRadius) || 0;
      if (rad >= 6 && background(c)) return { el: a, c, rad };
      if (c.position === "fixed") break;
    }
    return null;
  }

  /**
   * Effective tap target: the box, grown by a positioned ::before/::after (touch-hit) the element doesn't clip; a
   * field's label (a tap on it toggles a checkbox or a radio, focuses a text box: the Steer field's row).
   */
  function tapSize(el, r) {
    let w = r.width;
    let h = r.height;
    if (el.matches("input, textarea, select")) {
      const label = el.closest("label") ?? (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null);
      if (label) {
        const lr = label.getBoundingClientRect();
        w = Math.max(w, lr.width);
        h = Math.max(h, lr.height);
      }
    }
    const a = hitArea(el, r);
    if (a) {
      w = Math.max(w, a.right - a.left);
      h = Math.max(h, a.bottom - a.top);
    }
    return { w, h };
  }

  /** An element's own scale (`scale`, a transform's): what it draws, its pseudo-elements included, is drawn at it. */
  function ownScale(c) {
    let sx = 1;
    let sy = 1;
    if (c.scale && c.scale !== "none") {
      const [x, y = x] = c.scale.split(/\s+/).map((v) => parseFloat(v) / (v.endsWith("%") ? 100 : 1));
      sx *= x;
      sy *= y;
    }
    if (c.transform && c.transform !== "none") {
      const m = new DOMMatrixReadOnly(c.transform);
      sx *= Math.hypot(m.a, m.b);
      sy *= Math.hypot(m.c, m.d);
    }
    return { sx, sy };
  }

  /** The area a positioned ::before/::after (touch-hit) grows `el`'s box `r` to, less what a clipping ancestor cuts; null without one. */
  function hitArea(el, r) {
    const own = css(el);
    if (own.overflowX !== "visible" || own.overflowY !== "visible") return null;
    // drawn at the element's scale (the chosen swatch at 1.25×: its 26 px area is 32.5 px on screen)
    const scale = ownScale(own);
    let out = null;
    for (const pe of ["::after", "::before"]) {
      const c = getComputedStyle(el, pe);
      if (!c || c.content === "none" || c.content === "normal" || c.position !== "absolute" || c.pointerEvents === "none") continue;
      const pw = parseFloat(c.width) * scale.sx;
      const ph = parseFloat(c.height) * scale.sy;
      // the area: centred (touch-hit) or grown by its insets (-inset-2 and the like); an unpositioned element's is
      // placed in its positioned ancestor (touch-hit-row: a glossary term over its row)
      const grow = (v) => (v.endsWith("px") ? -parseFloat(v) : 0);
      const cx = (r.left + r.right) / 2;
      const cy = (r.top + r.bottom) / 2;
      let a;
      if (own.position === "static" && pw > 0 && ph > 0) {
        let cb = el.parentElement;
        while (cb && cb !== document.body && !absCb(css(cb))) cb = cb.parentElement;
        const b = (cb ?? document.body).getBoundingClientRect();
        const m = new DOMMatrixReadOnly(c.transform === "none" ? undefined : c.transform);
        const left = b.left + (cb?.clientLeft ?? 0) + (parseFloat(c.left) || 0) + m.e;
        const top = b.top + (cb?.clientTop ?? 0) + (parseFloat(c.top) || 0) + m.f;
        a = { left, top, right: left + pw, bottom: top + ph };
      } else {
        a =
          pw > 0 && ph > 0
            ? { left: cx - pw / 2, right: cx + pw / 2, top: cy - ph / 2, bottom: cy + ph / 2 }
            : { left: r.left - grow(c.left), right: r.right + grow(c.right), top: r.top - grow(c.top), bottom: r.bottom + grow(c.bottom) };
      }
      // what an ancestor that clips without scrolling that way cuts off can't be tapped (a card's
      // overflow-hidden, a sideways row's overflow-y); one outside a scroller that way cuts only what is
      // scrolled to its edge (the screen around a page), which scrolling brings back
      let sx = false;
      let sy = false;
      for (const k of clippers(el)) {
        const b = clipBox(k.el);
        if (k.x && !k.sx && !sx) a = { ...a, left: Math.max(a.left, b.left), right: Math.min(a.right, b.right) };
        if (k.y && !k.sy && !sy) a = { ...a, top: Math.max(a.top, b.top), bottom: Math.min(a.bottom, b.bottom) };
        sx ||= k.sx;
        sy ||= k.sy;
      }
      out = out ? { left: Math.min(out.left, a.left), right: Math.max(out.right, a.right), top: Math.min(out.top, a.top), bottom: Math.max(out.bottom, a.bottom) } : a;
    }
    return out;
  }

  /** An element's place in the tree: tag and index among its own tag's siblings, from body down. */
  function domPath(el) {
    const parts = [];
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      let i = 1;
      for (let s = e.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === e.tagName) i++;
      parts.unshift(`${e.tagName.toLowerCase()}${i > 1 ? `:${i}` : ""}`);
    }
    return parts.join(">");
  }

  /**
   * Each element holding text, by its place in the tree (to compare engines): its computed font size
   * and line height (WebKit reports them unzoomed, Blink zoomed), and what its first text node renders:
   * the advance (its boxes' widths) and the number of boxes (lines).
   */
  function fonts() {
    const out = {};
    const seen = new Set();
    const range = document.createRange();
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      const el = t.parentElement;
      if (!el || seen.has(el) || !t.data.trim() || el.closest("svg, script, style, [data-mf-ignore]")) continue;
      seen.add(el);
      const c = getComputedStyle(el);
      range.selectNodeContents(t);
      const boxes = [...range.getClientRects()].filter((r) => r.width > 0.5);
      out[domPath(el)] = {
        fs: parseFloat(c.fontSize),
        lh: c.lineHeight === "normal" ? null : parseFloat(c.lineHeight),
        text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40),
        chars: t.data.trim().length,
        adv: boxes.reduce((n, r) => n + r.width, 0),
        lines: boxes.length,
        tracked: c.letterSpacing !== "normal" && parseFloat(c.letterSpacing) !== 0,
      };
    }
    return out;
  }

  /** In running text (a link in a sentence): exempt from the target size, as WCAG exempts inline targets. */
  function inlineInText(el) {
    if (!css(el).display.startsWith("inline")) return false;
    // a sentence: the line it sits on is laid out inline (no flex or grid row), with words of its own
    let p = el.parentElement;
    while (p && css(p).display.startsWith("inline")) p = p.parentElement;
    if (!p || /flex|grid/.test(css(p).display)) return false;
    return (p.textContent || "").trim().length > (el.textContent || "").trim().length + 12;
  }

  /**
   * On a larger target: a control inside another or lying on one (a glossary term on a meter that is a button), the
   * first control under it where it is, whose target is 32 px or more.
   */
  function onTarget(el) {
    const r = el.getBoundingClientRect();
    const stack = document.elementsFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    // what takes a tap there that misses it: the control under it, around it, or (covered where it is: a sheet's
    // header over it) the one on top
    const i = stack.indexOf(el);
    const under = stack.slice(i + 1).find((s) => s.matches(INTERACTIVE) && !el.contains(s)) ?? el.parentElement?.closest(INTERACTIVE);
    if (!under) return false;
    const t = tapSize(under, under.getBoundingClientRect());
    return t.w >= 32 - 0.5 && t.h >= 32 - 0.5;
  }

  /**
   * A row's own target laid over it (the inspector's context meter, which opens the X-ray): absolute over its positioned
   * box, transparent and empty, under the row's text and controls.
   */
  function overlayTarget(el) {
    const c = css(el);
    if (c.position !== "absolute" || background(c) || el.childElementCount > 0 || (el.textContent || "").trim()) return false;
    const box = el.offsetParent?.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return !!box && Math.abs(r.left - box.left) <= 1 && Math.abs(r.top - box.top) <= 1 && Math.abs(r.right - box.right) <= 1 && Math.abs(r.bottom - box.bottom) <= 1;
  }

  /**
   * A badge set on another control on purpose: absolute, a third of its size at most, centred on it (a card's "✓ Added ·
   * Open", a thumbnail's remove ×, a tile's corner link). `p`, `q`: a control and its box ({ el, r }).
   */
  function badge(p, q) {
    if (css(p.el).position !== "absolute" || p.r.width * p.r.height > (q.r.width * q.r.height) / 3) return false;
    const cx = (p.r.left + p.r.right) / 2;
    const cy = (p.r.top + p.r.bottom) / 2;
    return cx >= q.r.left && cx <= q.r.right && cy >= q.r.top && cy <= q.r.bottom;
  }

  /**
   * What the checks let through on purpose, each with why. The finding kinds each applies to: `tap-small` (a target under
   * 32 px), `tap-overlap` (a hit area reaching into another control's box: `a` the control whose area it is, `b` the
   * other), `control-overlap` (two controls on each other: `a` on `b`), `control-over-text` (a control laid over text: `a`).
   * `detect()` lists what each let through (`exempt`), and the report counts them under their reasons. An exemption without
   * a test is applied by its check's geometry.
   */
  const EXEMPT = [
    {
      id: "inline-text",
      kinds: ["tap-small"],
      why: "a link or a term inside a sentence: WCAG 2.5.8 exempts inline targets, which the sentence's line spacing limits",
      test: (a) => inlineInText(a.el),
    },
    {
      id: "covered",
      kinds: ["tap-small"],
      why: "a control covered at its middle (scrolled under a sheet's handle): a tap there lands on what covers it, and scrolling brings the control out",
      test: (a) => {
        const r = a.el.getBoundingClientRect();
        const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        return !!top && !a.el.contains(top) && !top.contains(a.el);
      },
    },
    {
      id: "on-target",
      kinds: ["tap-small"],
      why: "a control inside or on a larger target (the ctx term on the inspector's context meter, which opens the X-ray): a tap that misses it lands on that target",
      test: (a) => onTarget(a.el),
    },
    {
      id: "under-bar",
      kinds: ["tap-overlap"],
      why: "the part of a hit area inside a fixed or sticky bar (a page's header): the bar covers what scrolls under it, so only what reaches past the bar counts",
    },
    {
      id: "pill",
      kinds: ["tap-overlap"],
      why: "a transcript pill (jump to the end, the message steppers) over rows that scroll out from under it",
      test: (a, b) => {
        const pill = a.el.closest(PILLS);
        return !!pill && !pill.contains(b.el) && b.cl.some((k) => k.sy && !k.el.contains(pill));
      },
    },
    {
      id: "other-layer",
      kinds: ["tap-overlap"],
      why: "a control in another layer than the one it reaches into (an open menu over a toast): the layer on top takes the taps there by design",
      test: (a, b) => {
        const roots = layers();
        const of = (el) => roots.find((r) => r.contains(el)) ?? document.body;
        return of(a.el) !== of(b.el);
      },
    },
    {
      id: "badge",
      kinds: ["tap-overlap", "control-overlap"],
      why: "a badge set on a control on purpose (a card's ✓ Added · Open, an attachment's ×, a tile's corner link): it and its area take that corner of the control",
      test: (a, b) => badge(a, b),
    },
    {
      id: "overlay-target",
      kinds: ["control-overlap", "control-over-text"],
      why: "a row's own target laid transparent and empty over it (the inspector's context meter): it hides none of the row's text, and the row's controls lie on it",
      test: (a, b) => (b ? overlayTarget(b.el) && a.r.left >= b.r.left - 1 && a.r.right <= b.r.right + 1 && a.r.top >= b.r.top - 1 && a.r.bottom <= b.r.bottom + 1 : overlayTarget(a.el)),
    },
  ];
  const exemption = (kind, a, b) => EXEMPT.find((x) => x.kinds.includes(kind) && x.test?.(a, b)) ?? null;

  /**
   * A scroller in `cl` that can't scroll `r` into view sideways: the part past it is cut, not scrolled
   * (a vertical list whose rows contain their overflow, so it never scrolls sideways).
   */
  function cutBy(r, k) {
    const b = clipBox(k.el);
    const left = r.left - b.left + k.el.scrollLeft;
    const right = r.right - b.left + k.el.scrollLeft;
    return right > k.el.scrollWidth + 1 || left < -1;
  }

  /** `r` cut down to what the clippers in `cl` let through (each in the axes it clips); null when nothing shows. */
  function visiblePart(r, cl) {
    let v = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    for (const k of cl) {
      const b = clipBox(k.el);
      if (k.x) v = { ...v, left: Math.max(v.left, b.left), right: Math.min(v.right, b.right) };
      if (k.y) v = { ...v, top: Math.max(v.top, b.top), bottom: Math.min(v.bottom, b.bottom) };
      if (v.right - v.left < 0.5 || v.bottom - v.top < 0.5) return null;
    }
    return v;
  }

  /**
   * The box `el` floats in over the content around it: its nearest fixed or sticky ancestor (a bar, a
   * floating button the page scrolls under), else its nearest absolute one inside a scroller (an overlay
   * in the content); null when it is in the flow.
   */
  function floatingBox(el, root) {
    let abs = null;
    for (let a = el; a && a !== root && a !== document.body; a = a.parentElement) {
      const c = css(a);
      if (c.position === "fixed" || c.position === "sticky") return { el: a, pinned: true };
      // the nearest scroller: what is in its flow scrolls with the content (a screen's stage around it doesn't count)
      if (scrollsY(c) || scrollsX(c)) return abs && { el: abs, pinned: false };
      if (c.position === "absolute" && !abs) abs = a;
    }
    return abs && { el: abs, pinned: false };
  }

  /** The element holding text under `exclude` at a point (below it in the stacking order), or null. */
  function textAt(x, y, exclude) {
    const stack = document.elementsFromPoint(x, y);
    const at = stack.findIndex((s) => exclude.contains(s));
    // covered here (a toast over it): what is under a covered control is not this check's business
    if (at < 0) return null;
    for (const s of stack.slice(at)) {
      if (exclude.contains(s) || s.contains(exclude)) continue;
      if (s === document.body || s === document.documentElement) return null;
      if (s.closest("svg, .xterm, canvas, [data-mf-ignore]") || hiddenByAncestors(s)) continue;
      const range = document.createRange();
      for (const n of s.childNodes) {
        if (n.nodeType !== 3 || !n.data.trim()) continue;
        range.selectNodeContents(n);
        for (const tr of range.getClientRects()) if (x >= tr.left && x <= tr.right && y >= tr.top && y <= tr.bottom) return s;
      }
    }
    return null;
  }

  /** The placeholder doesn't fit an empty field that can't wrap it. */
  function placeholderCut(el) {
    if (!el.placeholder || el.value) return null;
    const c = css(el);
    const wraps = el.tagName === "TEXTAREA" && !/nowrap|pre$/.test(c.whiteSpace) && c.textWrapMode !== "nowrap";
    if (wraps) return null;
    const ctx = (placeholderCut.ctx ??= document.createElement("canvas").getContext("2d"));
    const pc = getComputedStyle(el, "::placeholder");
    ctx.font = `${pc.fontStyle} ${pc.fontWeight} ${pc.fontSize} ${pc.fontFamily}`;
    const w = ctx.measureText(el.placeholder).width;
    const room = el.clientWidth - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight);
    if (w <= room + 1) return null;
    // An input's ellipsis reaches its placeholder. A textarea's placeholder ellipsizes when it clips and the
    // field or (WebKit) the placeholder has an ellipsis: Chromium ignores text-overflow on ::placeholder.
    if (el.tagName === "INPUT" ? c.textOverflow === "ellipsis" || pc.textOverflow === "ellipsis" : (c.textOverflow === "ellipsis" || pc.textOverflow === "ellipsis") && pc.overflowX !== "visible") return null;
    return { w, room };
  }

  /** What of rectangle `a` lies outside `box`: up to four rectangles (above it, below it, then beside it between those). */
  function outside(a, box) {
    const out = [];
    if (a.top < box.top) out.push({ ...a, bottom: Math.min(a.bottom, box.top) });
    if (a.bottom > box.bottom) out.push({ ...a, top: Math.max(a.top, box.bottom) });
    const top = Math.max(a.top, box.top);
    const bottom = Math.min(a.bottom, box.bottom);
    if (bottom > top && a.left < box.left) out.push({ left: a.left, right: Math.min(a.right, box.left), top, bottom });
    if (bottom > top && a.right > box.right) out.push({ left: Math.max(a.left, box.right), right: a.right, top, bottom });
    return out;
  }

  /** What doesn't fit. `desktop`: a mouse points, so no tap-target sizes. `board`: the board's cards and sections too. */
  function detect({ desktop = false, board = false } = {}) {
    csCache.clear();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const screen = { left: 0, top: 0, right: vw, bottom: vh };
    const issues = [];
    const add = (kind, el, rect, detail, extra = {}) => issues.push({ kind, selector: selector(el), text: snippet(el), rect: R(rect), detail, ...extra });
    // what an exemption let through (EXEMPT), and into what
    const exempt = [];
    const excuse = (x, kind, el, other) => exempt.push({ id: x.id, kind, why: x.why, selector: selector(el), text: snippet(el), other: other ? snippet(other).slice(0, 40) : undefined });
    const roots = layers();
    const layerOf = (el) => roots.find((r) => r.contains(el)) ?? document.body;
    const last = (el) => selector(el).split(" > ").pop();

    // the page scrolls sideways
    const sw = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
    if (sw > vw + 1) issues.push({ kind: "page-scroll-x", selector: "html", text: "", rect: { x: 0, y: 0, w: sw, h: 1 }, detail: `document is ${sw}px wide in a ${vw}px viewport` });

    const all = [];
    for (const root of roots) {
      if (root !== document.body) all.push(root);
      for (const el of root.querySelectorAll("*")) all.push(el);
    }

    // scrollers that scroll sideways by accident, and sideways rows with no sign that they scroll
    for (const el of all) {
      const c = css(el);
      if (!scrollsX(c) || el.scrollWidth <= el.clientWidth + 1 || el.clientWidth === 0) continue;
      if (hiddenByAncestors(el)) continue;
      const r = el.getBoundingClientRect();
      if (!intersects(r, screen)) continue;
      if (intendedHScroller(el, c)) {
        if (el.tagName === "PRE" || el.closest("pre, table, .xterm, [data-code]") || el.querySelector(":scope > pre, :scope > table, :scope > code")) continue;
        // a fade mask on the row says that more scrolls in
        const masked = (c.maskImage && c.maskImage !== "none") || (c.webkitMaskImage && c.webkitMaskImage !== "none");
        if (!masked && !el.hasAttribute("data-hscroll-plain")) add("hscroll-no-fade", el, r, `scrolls ${Math.round(el.scrollWidth - el.clientWidth)}px sideways with no edge fade`);
      } else {
        add("scroll-x", el, r, `scrolls sideways by ${Math.round(el.scrollWidth - el.clientWidth)}px (overflow ${c.overflowX}/${c.overflowY})`);
      }
    }

    // text
    const seen = new Set();
    for (const root of roots) {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let t = walk.nextNode(); t; t = walk.nextNode()) {
        if (!t.data.trim()) continue;
        const el = t.parentElement;
        if (!el || seen.has(el)) continue;
        seen.add(el);
        if (el.closest("svg, script, style, textarea, .xterm, canvas, [data-mf-ignore]")) continue;
        if (hiddenByAncestors(el)) continue;
        const range = document.createRange();
        range.selectNodeContents(t);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
        if (rects.length === 0) continue;
        const cl = clippers(el);
        // inside a row made to scroll sideways: its overflow is the point
        const hscroll = cl.some((k) => k.x && intendedHScroller(k.el, k.c));
        for (const r of rects) {
          const v = visiblePart(r, cl);
          if (!v || !intersects(v, screen)) continue;
          // cut by the nearest container that clips without scrolling (or scrolls, but not that far)
          const kx = cl.find((k) => k.x && (k.sx || intendedHScroller(k.el, k.c) || r.right > clipBox(k.el).right + 1 || r.left < clipBox(k.el).left - 1));
          if (kx && (!kx.sx || (!hscroll && cutBy(r, kx))) && !hscroll) {
            const b = clipBox(kx.el);
            if (!ellipsized(el, kx.el, "x")) {
              add("text-cut", el, r, `text cut off at the ${r.right > b.right + 1 ? "right" : "left"} by ${last(kx.el)} with no ellipsis (${Math.round(Math.max(r.right - b.right, b.left - r.left))}px hidden)`, { clip: R(b) });
              break;
            }
          }
          const ky = cl.find((k) => k.y && (k.sy || r.bottom > clipBox(k.el).bottom + 1.5 || r.top < clipBox(k.el).top - 1.5));
          if (ky && !ky.sy) {
            const b = clipBox(ky.el);
            if (!ellipsized(el, ky.el, "y")) {
              add("text-cut-y", el, r, `text cut off at the ${r.bottom > b.bottom + 1.5 ? "bottom" : "top"} by ${last(ky.el)} (${Math.round(Math.max(r.bottom - b.bottom, b.top - r.top))}px hidden)`, { clip: R(b) });
              break;
            }
          }
          if (!hscroll && (v.right > vw + 1 || v.left < -1)) {
            add("text-offscreen", el, r, `text runs ${Math.round(Math.max(v.right - vw, -v.left))}px past the ${v.right > vw + 1 ? "right" : "left"} edge of the screen`);
            break;
          }
          // spilling out of its own block (overflow visible) over whatever sits beside it
          const blk = textBlocks(el);
          const bc = css(blk);
          if (!hscroll && bc.overflowX === "visible" && !/^(inline|contents)/.test(bc.display) && bc.whiteSpace !== "pre" && !blk.closest('pre, [role="log"] .font-mono')) {
            const br = blk.getBoundingClientRect();
            // pre-wrap keeps a line's trailing space, hanging past the box: blank, so nothing shows outside
            const hang = /pre-wrap|break-spaces/.test(bc.whiteSpace) ? parseFloat(css(el).fontSize) * 0.4 : 0;
            const spill = Math.max(r.right - br.right, br.left - r.left);
            if (br.width > 0 && spill > 2 && spill > hang) {
              add("text-spill", el, r, `text spills ${Math.round(spill)}px out of its box ${last(blk)}`, { clip: R(br) });
              break;
            }
          }
        }
      }
    }

    // interactive elements
    const live = [];
    for (const el of all) {
      if (!el.matches(INTERACTIVE) || el.closest("svg, .xterm, [data-mf-ignore]")) continue;
      if (hiddenByAncestors(el)) continue;
      const c = css(el);
      const r = el.getBoundingClientRect();
      // visually hidden (sr-only): 1 px boxes that screen readers read
      if (r.width < 0.5 || r.height < 0.5 || ((r.width <= 1.5 || r.height <= 1.5) && (c.overflow === "hidden" || c.clip !== "auto"))) continue;
      if (el.tagName === "INPUT" && el.type === "file") continue;
      const cl = clippers(el);
      const v = visiblePart(r, cl);
      if (!v || !intersects(v, screen)) continue;
      const hscroll = cl.some((k) => k.x && intendedHScroller(k.el, k.c));
      // what shows of it: a row scrolled half out of its list overlaps nothing above the list
      live.push({ el, r, v, cl, hscroll });
      // cut by the nearest container that clips it without scrolling (or scrolls, but not that far)
      const kx = cl.find((k) => k.x && (k.sx || hscroll || r.right > clipBox(k.el).right + 1 || r.left < clipBox(k.el).left - 1));
      const ky = cl.find((k) => k.y && (k.sy || r.bottom > clipBox(k.el).bottom + 1.5 || r.top < clipBox(k.el).top - 1.5));
      let cut = false;
      if (kx && (!kx.sx || cutBy(r, kx)) && !hscroll && !ellipsized(el, kx.el, "x")) {
        const b = clipBox(kx.el);
        add("control-cut", el, r, `control cut off by ${last(kx.el)} (${Math.round(Math.max(r.right - b.right, b.left - r.left))}px sideways)`, { clip: R(b) });
        cut = true;
      } else if (ky && !ky.sy) {
        const b = clipBox(ky.el);
        add("control-cut", el, r, `control cut off by ${last(ky.el)} (${Math.round(Math.max(r.bottom - b.bottom, b.top - r.top))}px vertically)`, { clip: R(b) });
        cut = true;
      }
      if (!cut && !hscroll && (v.right > vw + 1 || v.left < -1)) add("control-offscreen", el, r, `control runs ${Math.round(Math.max(v.right - vw, -v.left))}px past the ${v.right > vw + 1 ? "right" : "left"} edge of the screen`);
      // outside its container's rounded box (a container that clips cuts it instead: control-cut); what
      // shows of it: a row scrolled half out of a list inside the box doesn't stick out of the box
      const box = roundedBox(el);
      if (box && !hscroll && box.c.overflowX === "visible" && box.c.overflowY === "visible") {
        const b = box.el.getBoundingClientRect();
        const out = Math.max(v.right - b.right, b.left - v.left, v.bottom - b.bottom, b.top - v.top);
        const whole = Math.abs(v.left - r.left) < 0.5 && Math.abs(v.right - r.right) < 0.5 && Math.abs(v.top - r.top) < 0.5 && Math.abs(v.bottom - r.bottom) < 0.5;
        if (out > 1 && intersects(v, b)) {
          add("control-outside-box", el, r, `control sticks ${Math.round(out)}px out of its rounded container ${last(box.el)}`, { clip: R(b) });
        } else if (out <= 1 && whole && background(c)) {
          // inside the rectangle; the rounded corners still have to hold a control that draws a box
          const rad = Math.min(box.rad, b.width / 2, b.height / 2);
          const er = parseFloat(c.borderTopLeftRadius) || 0;
          // the control's own rounded corner pulls its corner point in
          const inset = Math.min(er, r.width / 2, r.height / 2) * (1 - Math.SQRT1_2);
          for (const [px, py, cx, cy, sx, sy] of [
            [r.left, r.top, b.left + rad, b.top + rad, -1, -1],
            [r.right, r.top, b.right - rad, b.top + rad, 1, -1],
            [r.left, r.bottom, b.left + rad, b.bottom - rad, -1, 1],
            [r.right, r.bottom, b.right - rad, b.bottom - rad, 1, 1],
          ]) {
            const qx = px - sx * inset;
            const qy = py - sy * inset;
            if ((qx - cx) * sx > 0 && (qy - cy) * sy > 0 && Math.hypot(qx - cx, qy - cy) > rad + 2) {
              add("control-outside-box", el, r, `control's corner sits outside the rounded corner of ${last(box.el)}`, { clip: R(b) });
              break;
            }
          }
        }
      }
      // the placeholder of an empty field that can't show it
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        const p = placeholderCut(el);
        if (p) add("placeholder-cut", el, r, `placeholder "${el.placeholder}" needs ${Math.round(p.w)}px, the field has ${Math.round(p.room)}px (cut with no ellipsis)`);
      }
      // tap target
      if (!desktop) {
        const t = tapSize(el, r);
        if (t.w < 32 - 0.5 || t.h < 32 - 0.5) {
          const x = exemption("tap-small", { el, r });
          if (x) excuse(x, "tap-small", el);
          else add("tap-small", el, r, `tap target ${Math.round(t.w)}×${Math.round(t.h)}px (under 32)`);
        }
      }
    }

    // a hit area that reaches into another control's box takes the taps meant for it there (touch-hit on chips in rows
    // that wrap, a legend's items on two lines), unless an exemption lets it through (EXEMPT)
    if (!desktop) {
      const areas = live.map((x) => hitArea(x.el, x.r));
      /** How far area `p` of control `a` reaches into `b`'s box where it is on top (there it takes the tap), or null. */
      const reach = (p, a, b) => {
        const ix = Math.min(p.right, b.v.right) - Math.max(p.left, b.v.left);
        const iy = Math.min(p.bottom, b.v.bottom) - Math.max(p.top, b.v.top);
        // a sliver along the edge (under 6 px deep) is where a finger is ambiguous anyway
        if (ix < 6 || iy < 6) return null;
        const top = document.elementFromPoint((Math.max(p.left, b.v.left) + Math.min(p.right, b.v.right)) / 2, (Math.max(p.top, b.v.top) + Math.min(p.bottom, b.v.bottom)) / 2);
        return top && (top === a.el || a.el.contains(top)) && !b.el.contains(top) ? { ix, iy } : null;
      };
      const underBar = EXEMPT.find((x) => x.id === "under-bar");
      for (let i = 0; i < live.length; i++) {
        const a = areas[i];
        if (!a) continue;
        const ai = live[i];
        // a bar the page scrolls under (fixed or sticky, taking the taps on it)
        const bar = floatingBox(ai.el, layerOf(ai.el));
        const barBox = bar?.pinned && css(bar.el).pointerEvents !== "none" ? bar.el.getBoundingClientRect() : null;
        for (const b of live) {
          if (b === ai || ai.el.contains(b.el) || b.el.contains(ai.el)) continue;
          // the bar covers what scrolls under it: only the part of the area past the bar reaches the content
          const trim = barBox && !bar.el.contains(b.el);
          const hit = trim ? outside(a, barBox).reduce((found, p) => found ?? reach(p, ai, b), null) : reach(a, ai, b);
          if (!hit) {
            if (trim && reach(a, ai, b)) excuse(underBar, "tap-overlap", ai.el, b.el);
            continue;
          }
          const x = exemption("tap-overlap", ai, b);
          if (x) excuse(x, "tap-overlap", ai.el, b.el);
          else add("tap-overlap", ai.el, ai.r, `its hit area reaches ${Math.round(hit.ix)}×${Math.round(hit.iy)}px into ${last(b.el)} "${snippet(b.el).slice(0, 30)}" and takes its taps there`, { other: R(b.r) });
        }
      }
    }

    // a text box's mirror (its references' chips, Rambler's marks: ComposerRefs' useMirrorBox) lays the text out as
    // the box does: same box, same font size (both engines report the two in the same terms)
    for (const m of document.querySelectorAll("[data-ref-mirror], [data-rambler-marks]")) {
      const ta = m.parentElement?.querySelector(":scope > textarea");
      if (!ta || hiddenByAncestors(ta)) continue;
      const a = m.getBoundingClientRect();
      const b = ta.getBoundingClientRect();
      const off = Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.width - b.width), Math.abs(a.height - b.height));
      const fm = parseFloat(css(m).fontSize);
      const ft = parseFloat(css(ta).fontSize);
      if (off > 1 || Math.abs(fm - ft) > 0.5) add("mirror-off", ta, b, `its mirror ${last(m)} draws the text at ${fm}px over the box's ${ft}px${off > 1 ? `, its box ${Math.round(off)}px off` : ""}: what it marks drifts off the text`);
    }

    // controls on top of each other: not a bar the page scrolls under, not a button set on a card on purpose
    for (let i = 0; i < live.length; i++) {
      const a = live[i];
      for (let j = i + 1; j < live.length; j++) {
        const b = live[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const ix = Math.min(a.v.right, b.v.right) - Math.max(a.v.left, b.v.left);
        const iy = Math.min(a.v.bottom, b.v.bottom) - Math.max(a.v.top, b.v.top);
        if (ix < 3 || iy < 3) continue;
        // floating on purpose: a popup over anything while open; a pill over what scrolls out from under it, never over a control that stays
        const popA = a.el.closest(POPUPS);
        const popB = b.el.closest(POPUPS);
        if (popA !== popB && (popA || popB)) continue;
        const pillA = a.el.closest(PILLS);
        const pillB = b.el.closest(PILLS);
        if (pillA !== pillB && (pillA || pillB)) {
          const under = pillA ? b : a;
          if (under.cl.some((k) => k.sy && !k.el.contains(pillA ?? pillB))) continue;
          const over = pillA ? a : b;
          add("control-overlap", over.el, over.r, `floats over ${last(under.el)} "${snippet(under.el).slice(0, 30)}", a control that doesn't scroll out from under it`, { other: R(under.r) });
          continue;
        }
        // a bar or floating button the page scrolls under: the content comes out from under it
        const fa = floatingBox(a.el, layerOf(a.el));
        const fb = floatingBox(b.el, layerOf(b.el));
        if (fa?.el !== fb?.el && (fa?.pinned || fb?.pinned)) continue;
        const top = document.elementFromPoint((Math.max(a.v.left, b.v.left) + Math.min(a.v.right, b.v.right)) / 2, (Math.max(a.v.top, b.v.top) + Math.min(a.v.bottom, b.v.bottom)) / 2);
        if (!top || !(a.el.contains(top) || b.el.contains(top) || top.contains(a.el) || top.contains(b.el))) continue;
        // set on the other on purpose (EXEMPT: a badge, a row's overlay target)
        const x = exemption("control-overlap", a, b) ?? exemption("control-overlap", b, a);
        if (x) excuse(x, "control-overlap", a.el, b.el);
        else add("control-overlap", a.el, a.r, `overlaps ${last(b.el)} "${snippet(b.el).slice(0, 30)}" by ${Math.round(ix)}×${Math.round(iy)}px`, { other: R(b.r) });
      }
    }

    // what each text draws (its glyphs' boxes, each line's) where it shows, for the painted-box and overlap checks:
    // every text node, drawn in a colour or by a background clipped to it (gradient text)
    const inks = [];
    const clipCache = new Map();
    for (const root of roots) {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let t = walk.nextNode(); t; t = walk.nextNode()) {
        const data = t.data.trim();
        const el = t.parentElement;
        if (!data || !el || el.closest("svg, script, style, textarea, .xterm, canvas, [data-mf-ignore]") || hiddenByAncestors(el)) continue;
        const c = css(el);
        if (alphaOf(c.webkitTextFillColor || c.color) <= 0.04 && !/text/.test(c.backgroundClip || c.webkitBackgroundClip || "")) continue;
        const range = document.createRange();
        range.selectNodeContents(t);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
        if (rects.length === 0) continue;
        const ink = inkInset(el, data);
        if (!clipCache.has(el)) {
          // a box that truncates or clamps its own text cuts it too (a Range's rects are the whole text's)
          const own = !c.display.startsWith("inline") || /^inline-(block|flex|grid)$/.test(c.display) ? { el, c, x: clipsX(c), y: clipsY(c), sx: scrollsX(c), sy: scrollsY(c) } : null;
          clipCache.set(el, own && (own.x || own.y) ? [own, ...clippers(el)] : clippers(el));
        }
        for (const r of rects) {
          const v = visiblePart({ left: r.left, right: r.right, top: r.top + ink.top, bottom: Math.max(r.top + ink.top + 1, r.bottom - ink.bottom) }, clipCache.get(el));
          if (v && intersects(v, screen)) inks.push({ el, v, text: data });
        }
      }
    }

    // text drawn outside the painted box it is in (a chip's word past its pill, an inline-flex chip's too), once per element
    const spilled = new Set();
    for (const t of inks) {
      if (spilled.has(t.el)) continue;
      const owner = paintedOwner(t.el, true);
      if (!owner) continue;
      const ob = owner.getBoundingClientRect();
      const out = Math.max(ob.left - t.v.left, t.v.right - ob.right, ob.top - t.v.top, t.v.bottom - ob.bottom);
      if (out <= 1.5) continue;
      spilled.add(t.el);
      add("outside-box", t.el, t.v, `text "${t.text.slice(0, 30)}" drawn ${Math.round(out)}px outside ${last(owner)}, the box it is in`, { clip: R(ob) });
    }
    // a box drawn outside the painted box it is in (an icon past its pill, a chip past its card): what draws itself in
    // the flow (an out-of-flow box is set where it is on purpose: a badge, a popover)
    for (const el of all) {
      const svg = el instanceof SVGSVGElement;
      if ((el instanceof SVGElement && !svg) || (svg && el.parentElement?.closest("svg"))) continue;
      const c = css(el);
      if (c.position === "absolute" || c.position === "fixed" || c.display === "contents") continue;
      if (!svg && !/^(IMG|CANVAS|VIDEO)$/.test(el.tagName) && !paints(c)) continue;
      if (el.closest(".xterm, [data-mf-ignore]") || hiddenByAncestors(el)) continue;
      const v = visiblePart(el.getBoundingClientRect(), clippers(el));
      if (!v || !intersects(v, screen)) continue;
      const owner = paintedOwner(el, false);
      if (!owner) continue;
      const ob = owner.getBoundingClientRect();
      const out = Math.max(ob.left - v.left, v.right - ob.right, ob.top - v.top, v.bottom - ob.bottom);
      if (out > 1.5) add("outside-box", el, v, `its box drawn ${Math.round(out)}px outside ${last(owner)}, the box it is in`, { clip: R(ob) });
    }

    // text drawn over other text, or over a control it isn't part of, in one layer and stratum (`stratum`: in different
    // ones they lie on each other on purpose: a bar over what scrolls under it, a popup), unless an exemption lets it through
    const strata = new Map();
    const stratumOf = (el) => {
      if (!strata.has(el)) strata.set(el, stratum(el));
      return strata.get(el);
    };
    const apart = (a, b) => a === b || a.contains(b) || b.contains(a) || layerOf(a) !== layerOf(b) || stratumOf(a) !== stratumOf(b);
    const meet = (a, b) => {
      const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return ix > 1.5 && iy > 1.5 ? { ix, iy } : null;
    };
    const byTop = [...inks].sort((a, b) => a.v.top - b.v.top);
    for (let i = 0; i < byTop.length; i++) {
      const a = byTop[i];
      for (let j = i + 1; j < byTop.length && byTop[j].v.top < a.v.bottom; j++) {
        const b = byTop[j];
        const hit = meet(a.v, b.v);
        if (!hit || apart(a.el, b.el)) continue;
        const x = exemption("text-overlap", { el: a.el, r: a.v }, { el: b.el, r: b.v });
        if (x) excuse(x, "text-overlap", a.el, b.el);
        else add("text-overlap", a.el, a.v, `text "${a.text.slice(0, 30)}" drawn over the text "${b.text.slice(0, 30)}" (${Math.round(hit.ix)}×${Math.round(hit.iy)}px)`, { other: R(b.v) });
      }
    }
    for (const ctl of live) {
      // a link in a sentence is its line boxes, not the rectangle around them
      const d = css(ctl.el).display;
      const boxes = d === "inline" ? [...ctl.el.getClientRects()] : [ctl.v];
      for (const t of inks) {
        const hit = boxes.reduce((found, b) => found ?? meet(t.v, b), null);
        if (!hit || apart(t.el, ctl.el)) continue;
        const x = exemption("text-overlap", { el: t.el, r: t.v }, { el: ctl.el, r: ctl.r });
        if (x) excuse(x, "text-overlap", t.el, ctl.el);
        else add("text-overlap", t.el, t.v, `text "${t.text.slice(0, 30)}" drawn over ${last(ctl.el)} "${snippet(ctl.el).slice(0, 30)}", a control it isn't part of (${Math.round(hit.ix)}×${Math.round(hit.iy)}px)`, { other: R(ctl.r) });
      }
    }

    // the board: each card (a Flock row, a Kanban card) drawn inside its own section, no two sections on each other
    if (board) {
      const bySection = new Map();
      for (const card of document.querySelectorAll('[data-agent-key], [data-morph="surface"][data-morph-key]')) {
        const s = card.closest("section");
        if (!s || hiddenByAncestors(card)) continue;
        if (!bySection.has(s)) bySection.set(s, []);
        bySection.get(s).push(card);
      }
      for (const [s, cards] of bySection) {
        const b = s.getBoundingClientRect();
        for (const card of cards) {
          const r = card.getBoundingClientRect();
          // a lane that scrolls: a card scrolled out of it lies within its content, past the lane's box
          let top = b.top;
          let bottom = b.bottom;
          for (let a = card.parentElement; a && a !== s; a = a.parentElement) {
            if (!scrollsY(css(a))) continue;
            const k = clipBox(a);
            top = Math.min(top, k.top - a.scrollTop);
            bottom = Math.max(bottom, k.top - a.scrollTop + a.scrollHeight);
          }
          const out = Math.max(b.left - r.left, r.right - b.right, top - r.top, r.bottom - bottom);
          if (out > 2) add("board-card", card, r, `card drawn ${Math.round(out)}px outside its section ${last(s)}`, { clip: R(b) });
        }
      }
      const sections = [...bySection.keys()];
      for (let i = 0; i < sections.length; i++) {
        for (let j = i + 1; j < sections.length; j++) {
          const a = sections[i].getBoundingClientRect();
          const b = sections[j].getBoundingClientRect();
          const hit = meet(a, b);
          if (hit) add("board-sections", sections[i], a, `overlaps the section ${last(sections[j])} by ${Math.round(hit.ix)}×${Math.round(hit.iy)}px`, { other: R(b) });
        }
      }
    }

    // a control laid over the content (not a bar or button the page scrolls under) on top of its text
    const checked = new Set();
    for (const { el, r } of live) {
      const box = floatingBox(el, layerOf(el));
      if (!box || box.pinned || checked.has(el)) continue;
      checked.add(el);
      const f = box.el;
      // floating on purpose (a pill, a popup): over text it needs a backdrop that keeps it readable
      const float = el.closest(PILLS) ?? el.closest(POPUPS);
      if (float && readableBackdrop(el, float)) continue;
      const pts = [];
      for (const fx of [0.15, 0.5, 0.85]) for (const fy of [0.25, 0.5, 0.75]) pts.push([r.left + r.width * fx, r.top + r.height * fy]);
      for (const [x, y] of pts) {
        if (x < 0 || y < 0 || x >= vw || y >= vh) continue;
        const under = textAt(x, y, f);
        if (!under) continue;
        const ok = exemption("control-over-text", { el, r });
        if (ok) excuse(ok, "control-over-text", el, under);
        else add("control-over-text", el, r, `floats over the text "${snippet(under).slice(0, 40)}"${float ? " with a see-through backdrop" : ""}`, { other: R(under.getBoundingClientRect()) });
        break;
      }
    }

    // one finding per element and kind (one exemption per element and exemption)
    const once = (list, key) => {
      const keys = new Set();
      return list.filter((i) => !keys.has(key(i)) && keys.add(key(i)));
    };
    const out = once(issues, (i) => `${i.kind}|${i.selector}|${i.text}`);
    return { vw, vh, scrollWidth: sw, issues: out, exempt: once(exempt, (i) => `${i.id}|${i.selector}|${i.text}`), layer: roots[0] === document.body ? "page" : selector(roots[0]) };
  }

  // ------------------------------------------------------------------ helpers for scenes
  function sleep(ms) {
    const { promise, resolve } = Promise.withResolvers();
    setTimeout(resolve, ms);
    return promise;
  }
  function frames(n = 2) {
    const { promise, resolve } = Promise.withResolvers();
    const step = () => (n-- <= 0 ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
    return promise;
  }
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !hiddenByAncestors(el);
  };
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  /** The visible element matching a selector and, optionally, a text or label (string: contains; RegExp: tests). */
  function find(sel, text, within = document) {
    const want = (el) => {
      if (text == null) return true;
      const t = norm(`${el.getAttribute("aria-label") || ""} ${el.textContent || ""} ${el.getAttribute("title") || ""} ${el.getAttribute("placeholder") || ""}`);
      return typeof text === "string" ? t.toLowerCase().includes(text.toLowerCase()) : text.test(t);
    };
    csCache.clear();
    const els = [...within.querySelectorAll(sel)].filter((el) => want(el) && visible(el));
    // the innermost match: a button inside a matching row wins over the row
    return els.find((el) => !els.some((o) => o !== el && el.contains(o))) ?? null;
  }
  async function waitFor(sel, text, ms = 8000, within) {
    const end = Date.now() + ms;
    for (;;) {
      const el = find(sel, text, within);
      if (el) return el;
      if (Date.now() > end) throw new Error(`waitFor: nothing visible matches ${sel}${text != null ? ` "${text}"` : ""}`);
      await sleep(120);
    }
  }
  async function click(sel, text, opts = {}) {
    const el = typeof sel === "string" ? await waitFor(sel, text, opts.ms ?? 8000, opts.within) : sel;
    el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
    const pe = { ...base, pointerId: 1, pointerType: "touch", isPrimary: true };
    el.dispatchEvent(new PointerEvent("pointerdown", pe));
    el.dispatchEvent(new MouseEvent("mousedown", base));
    el.focus?.({ preventScroll: true });
    el.dispatchEvent(new PointerEvent("pointerup", pe));
    el.dispatchEvent(new MouseEvent("mouseup", base));
    el.dispatchEvent(new MouseEvent("click", { ...base, detail: 1 }));
    await sleep(opts.wait ?? 450);
    return el;
  }
  /** Long press (the pager dots, a row's menu). */
  async function press(el, ms = 650) {
    const r = el.getBoundingClientRect();
    const pe = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, pointerType: "touch", isPrimary: true, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerdown", pe));
    await sleep(ms);
    el.dispatchEvent(new PointerEvent("pointerup", pe));
    await sleep(300);
  }
  /** Types into a React-controlled textarea or input. */
  async function type(sel, value, opts = {}) {
    const el = typeof sel === "string" ? await waitFor(sel, opts.text) : sel;
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    await sleep(opts.wait ?? 250);
    return el;
  }
  function key(k, opts = {}) {
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));
    target.dispatchEvent(new KeyboardEvent("keyup", { key: k, bubbles: true, cancelable: true, ...opts }));
  }
  async function escape() {
    key("Escape");
    await sleep(400);
  }
  async function go(hash) {
    location.hash = hash;
    await sleep(900);
  }
  /** Scrolls the nearest scroller of `el` so it sits in view (`block`: start/center/end). */
  async function reveal(el, block = "center") {
    el.scrollIntoView({ block, inline: "nearest" });
    await sleep(350);
  }
  /** The session transcript's scroller. */
  const transcript = () => document.querySelector('[role="log"][aria-label="Transcript"]');
  /**
   * The screen's main vertical scroller: inside the open dialog or sheet when there is one, else the
   * page's (the largest element that scrolls down).
   */
  function scroller() {
    csCache.clear();
    const root = layers()[0];
    let best = null;
    let area = 0;
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (el.scrollHeight <= el.clientHeight + 40 || !scrollsY(css(el))) continue;
      const r = el.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > area && visible(el)) {
        best = el;
        area = a;
      }
    }
    if (best) return best;
    return document.scrollingElement.scrollHeight > window.innerHeight + 40 ? document.scrollingElement : null;
  }
  /**
   * Scrolls `el` (default: the transcript) a screen at a time, up (`dir` -1) or down, until something
   * visible matches; virtualised lists mount their rows only near the view.
   */
  async function scrollTo(sel, text, { el = transcript(), dir = -1, steps = 40 } = {}) {
    for (let i = 0; i < steps; i++) {
      const hit = find(sel, text);
      if (hit && hit.getBoundingClientRect().top > el.getBoundingClientRect().top) {
        await reveal(hit, "center");
        return hit;
      }
      // as a reader's wheel does: a list that follows its end lets go of it first
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: dir * 100, bubbles: true, cancelable: true }));
      el.scrollTop += dir * el.clientHeight * 0.7;
      await sleep(350);
    }
    throw new Error(`scrollTo: nothing visible matches ${sel}${text != null ? ` "${text}"` : ""}`);
  }
  /** A tiny PNG as a File (attachments, pasted images). */
  function png(name = "shot.png") {
    const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAJElEQVQYV2NkYGD4z0AEYBxVSFhYGBkZGf4zMDAwMDAwMAAAvjQEBgK1bSYAAAAASUVORK5CYII=";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type: "image/png" });
  }
  /** Pastes files into an element, as a clipboard paste does. */
  async function pasteFiles(el, files) {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    el.focus();
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    await sleep(500);
  }
  async function pasteText(el, text) {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    el.focus();
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    await sleep(400);
  }
  /** Settles: fonts, a quiet moment, two frames. */
  async function settle(ms = 500) {
    await document.fonts?.ready;
    await sleep(ms);
    await frames(2);
    // and until what moves stops: the transcript's pills (one sliding in, the others making room: springs outlast `ms`),
    // what a layout animation flies or a tile opening grows (motion writes the transform or height inline, frame by
    // frame: a board card going to another lane) and a script's animations that end (a card's arrival burst), 2.4 s at most
    const where = () =>
      [...document.querySelectorAll(`${PILLS} button`)]
        .map((el) => {
          const r = el.getBoundingClientRect();
          return `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
        })
        .concat([...document.querySelectorAll('[style*="transform"], [style*="height"]')].map((el) => `${el.style.transform}/${el.style.height}`))
        .concat(
          document
            .getAnimations()
            .filter((a) => a.playState === "running" && !(a instanceof CSSAnimation) && !(a instanceof CSSTransition) && a.effect?.getComputedTiming().endTime !== Infinity)
            .map((a) => Math.round(Number(a.currentTime))),
        )
        .join(" ");
    let before = where();
    for (let i = 0; i < 16; i++) {
      await sleep(150);
      const now = where();
      if (now === before) break;
      before = now;
    }
  }

  /** Outline for a screenshot crop. */
  function mark(rect, color = "#ff2d55") {
    let m = document.getElementById("__mf_mark");
    if (!m) {
      m = document.createElement("div");
      m.id = "__mf_mark";
      m.setAttribute("data-mf-ignore", "");
      m.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid;border-radius:3px;box-shadow:0 0 0 1px rgb(0 0 0/.6);";
      document.documentElement.appendChild(m);
    }
    m.style.borderColor = color;
    m.style.left = `${rect.x - 2}px`;
    m.style.top = `${rect.y - 2}px`;
    m.style.width = `${rect.w + 4}px`;
    m.style.height = `${rect.h + 4}px`;
    m.style.display = "block";
  }
  function unmark() {
    const m = document.getElementById("__mf_mark");
    if (m) m.style.display = "none";
  }

  window.__mf = {
    scaler,
    touch,
    detect,
    fonts,
    debug: { placeholderCut, clippers: (el) => clippers(el).map((k) => ({ sel: selector(k.el), x: k.x, y: k.y, sx: k.sx, sy: k.sy, box: R(clipBox(k.el)) })), selector, tapSize, hitArea },
    mark,
    unmark,
    settle,
    scroller,
    h: { sleep, frames, find, waitFor, click, press, type, key, escape, go, reveal, transcript, scroller, scrollTo, png, pasteFiles, pasteText, settle, visible },
  };
})();
