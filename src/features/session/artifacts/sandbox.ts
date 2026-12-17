/**
 * HTML artifacts in a sandbox (architecture "Presented artifacts"). A page the agent presented is
 * shown in two nested frames, both `sandbox="allow-scripts"` (scripts run, in an opaque origin: no
 * cookies, storage or DOM of the app, no popups, forms, downloads, modals or top navigation):
 *
 * - the wrapper, whose Content-Security-Policy ({@link ARTIFACT_CSP}) allows no network loads and
 *   no frame navigation (`frame-src 'none'` also stops the page from navigating its own frame away);
 *   in a browser an `srcdoc` iframe, in the desktop app a document served from the `tfdoc:` scheme
 *   (src-tauri `docs.rs`), so it does not inherit the app's own CSP;
 * - the artifact, an `srcdoc` iframe in the wrapper: it inherits the wrapper's policy and carries
 *   it once more ahead of all of its own markup, with a prelude that runs before any of its
 *   scripts: it removes WebRTC and keeps the page's scripts from adding resource hints through the
 *   DOM (CSP covers neither), and turns link clicks into a message to the app, which opens http(s)
 *   links in the system browser only after the user confirms.
 *
 * Resource hints in the page's own markup (`<link rel>` preconnect, dns-prefetch, prefetch,
 * prerender, modulepreload) are dropped before it is shown or saved. What the page can still reach
 * is listed in architecture §3.32.
 *
 * The Android app shows pages without scripts ({@link STATIC_SANDBOX}, both frames `srcdoc`).
 *
 * Forms (architecture §3.32 "Forms"): both frames allow them. Where scripts run, the prelude takes
 * every submission ({@link FORM_SUBMITS}: the page never navigates, the app gets the form's entries
 * as a message and asks the user before anything goes to the agent); the policy's `form-action
 * 'none'` refuses any other. On Android the page's forms submit to the app's endpoint instead
 * (`androidPage.ts`, {@link FORM_ENDPOINT}), the one place its policies let them and its frame go.
 *
 * Save and Open in browser write {@link savedDocument}: the same two frames in a file, the page
 * without scripts by default (an empty sandbox: nothing in it runs, submits, opens or navigates).
 * Open with scripts writes it with its scripts and nothing else: they can't navigate, open windows
 * or submit, but in the user's browser a page written to get out still reaches the network the
 * ways architecture §3.32 lists (hints in markup its scripts parse, WebRTC in a frame they make),
 * so what the user types into that copy can leave.
 *
 * Files the page references by relative path (the bridge copied them into
 * `presented/<slug>-v<n>.files/`) are inlined as `data:` URLs within {@link ASSET_LIMITS}; anything
 * else it references stays as written and does not load.
 *
 * The markup is the agent's, so every scan here is linear in its length: nothing is matched again
 * from each later position, and a tag or comment the markup never ends ends the scan.
 */

/** The artifact policy with where the page's frame may go and where its forms may submit. */
function artifactPolicy(frameSrc: string, formAction: string): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
    "style-src 'unsafe-inline' data: blob:",
    "img-src data: blob:",
    "font-src data: blob:",
    "media-src data: blob:",
    "worker-src data: blob:",
    `frame-src ${frameSrc}`,
    "child-src 'none'",
    "connect-src 'none'",
    "object-src 'none'",
    `form-action ${formAction}`,
    "base-uri 'none'",
    "manifest-src 'none'",
  ].join("; ");
}

/** What an artifact page may load: inline and `data:`/`blob:` content only, nothing over the network. */
export const ARTIFACT_CSP = artifactPolicy("'none'", "'none'");

/**
 * Where an Android page's forms submit (src-tauri `docs.rs`): the app's own scheme, which the
 * WebView hands to the app before any network (`shouldInterceptRequest`); it answers 204, so the
 * frame stays on its page, and gives the query to the page that holds the token in the path
 * (`/form/<token>/<n>`).
 */
export const FORM_ENDPOINT = "http://tfdoc.localhost/form/";
/**
 * An Android page's own policy: the artifact policy with forms submitting to this page's endpoint
 * only (`<endpoint><token>/`). The token's path is the bound that holds: a policy can't keep an
 * `http:` source from matching the same URL over `https:` (Chromium upgrades the scheme and port
 * 80 to 443 when it matches), and only the page's own rewritten forms name the token.
 */
export const endpointPagePolicy = (token: string): string => artifactPolicy("'none'", `${FORM_ENDPOINT}${token}/`);
/** Its wrapper's: also its frame may go to that endpoint only (a form submission navigates it). */
export const endpointWrapperPolicy = (token: string): string => artifactPolicy(`${FORM_ENDPOINT}${token}/`, `${FORM_ENDPOINT}${token}/`);

/** Both frames: scripts and forms, nothing else (never `allow-same-origin`). */
export const FRAME_SANDBOX = "allow-scripts allow-forms";
/** A saved copy's page: nothing at all (no scripts, forms, popups, navigation of the file or same origin). */
export const SAVED_SANDBOX = "";
/** A saved copy opened with its scripts: scripts only (no forms, popups or top navigation: it can't submit or leave). */
export const SAVED_SCRIPTS_SANDBOX = "allow-scripts";
/**
 * The Android app shows pages without scripts: its WebView injects Tauri's IPC scripts into every
 * frame (wry adds them for all frames on Android), so a page whose scripts run could reach the app's
 * commands there. Without `allow-scripts` nothing in the page runs, injected scripts included. Forms
 * submit, to {@link FORM_ENDPOINT} only.
 */
export const STATIC_SANDBOX = "allow-forms";

/** Files inlined into one document: how many, each, together (the bridge copies as many), and how deep stylesheets import. */
export const ASSET_LIMITS = { count: 64, each: 4 << 20, total: 16 << 20, cssDepth: 2 } as const;

/** The marker of the messages the artifact's prelude posts to the app. */
export const LINK_MESSAGE = "tfArtifact";

/**
 * Runs first in an artifact page (and in its saved copy): removes WebRTC, and drops the resource
 * hints (`rel` preconnect, dns-prefetch, prefetch, prerender, modulepreload) the page's scripts set
 * on a `<link>` through the DOM (`rel`, `relList`, `setAttribute(NS)`, attribute nodes). Browsers
 * apply CSP to neither: a peer connection's STUN/TURN traffic and a preconnect's DNS lookup and TCP
 * handshake (a prerender's whole request in Chromium) reach the network. Best effort: markup the
 * page parses from strings (`innerHTML`, `document.write`, frames it creates) is not covered.
 * Uses `window` only, so a test can run it on a stand-in.
 */
export const PAGE_GUARD = `(() => {
  const w = window;
  for (const k of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate"]) {
    try { Object.defineProperty(w, k, { value: undefined, writable: false, configurable: false }); } catch (e) {}
  }
  const { HTMLLinkElement: L, Element: E, Attr: A, Node: N, NamedNodeMap: M, DOMTokenList: T } = w;
  if (!L || !E) return;
  const hint = (t) => /^(?:preconnect|dns-prefetch|prefetch|prerender|modulepreload)$/i.test(String(t));
  const clean = (v) => String(v).split(/[\\t\\n\\f\\r ]+/).filter((t) => t && !hint(t)).join(" ");
  const isRel = (el, ns, name) => el instanceof L && (ns === null || ns === undefined || ns === "") && String(name).toLowerCase() === "rel";
  const owned = (a) => !!a && !!a.ownerElement && isRel(a.ownerElement, a.namespaceURI, a.name);
  const patch = (proto, name, make) => {
    try {
      const d = proto && Object.getOwnPropertyDescriptor(proto, name);
      if (d) Object.defineProperty(proto, name, Object.assign({}, d, make(d)));
    } catch (e) {}
  };
  patch(L.prototype, "rel", (d) => ({ set(v) { d.set.call(this, clean(v)); } }));
  patch(E.prototype, "setAttribute", (d) => ({ value(...a) { if (a.length > 1 && isRel(this, null, a[0])) a[1] = clean(a[1]); return d.value.apply(this, a); } }));
  patch(E.prototype, "setAttributeNS", (d) => ({ value(...a) { if (a.length > 2 && isRel(this, a[0], a[1])) a[2] = clean(a[2]); return d.value.apply(this, a); } }));
  const adopt = (el, a) => { if (A && a instanceof A && isRel(el, a.namespaceURI, a.name)) a.value = clean(a.value); };
  for (const k of ["setAttributeNode", "setAttributeNodeNS"]) patch(E.prototype, k, (d) => ({ value(...a) { adopt(this, a[0]); return d.value.apply(this, a); } }));
  const maps = new WeakMap();
  patch(E.prototype, "attributes", (d) => ({ get() { const m = d.get.call(this); if (m) maps.set(m, this); return m; } }));
  if (M) for (const k of ["setNamedItem", "setNamedItemNS"]) patch(M.prototype, k, (d) => ({ value(...a) { const el = maps.get(this); if (el) adopt(el, a[0]); return d.value.apply(this, a); } }));
  if (A) patch(A.prototype, "value", (d) => ({ set(v) { d.set.call(this, owned(this) ? clean(v) : v); } }));
  if (N) for (const k of ["nodeValue", "textContent"]) patch(N.prototype, k, (d) => ({ set(v) { d.set.call(this, A && this instanceof A && owned(this) ? clean(v) : v); } }));
  const lists = new WeakSet();
  patch(L.prototype, "relList", (d) => ({ get() { const l = d.get.call(this); if (l) lists.add(l); return l; } }));
  if (T) {
    patch(T.prototype, "add", (d) => ({ value(...t) { return d.value.apply(this, lists.has(this) ? t.filter((x) => !hint(x)) : t); } }));
    patch(T.prototype, "toggle", (d) => ({ value(...t) { return lists.has(this) && hint(t[0]) ? false : d.value.apply(this, t); } }));
    patch(T.prototype, "replace", (d) => ({ value(...t) { return lists.has(this) && hint(t[1]) ? false : d.value.apply(this, t); } }));
    patch(T.prototype, "value", (d) => ({ set(v) { d.set.call(this, lists.has(this) ? clean(v) : v); } }));
  }
})();`;

/**
 * A click on a link (other than to an anchor in the page) becomes a message to the window `to`
 * names instead of a navigation: the app's (the wrapper's parent) where the app shows the page, the
 * wrapper's in a saved copy. That window is taken before the page's scripts run (they could
 * replace `parent`), and only it hears the message.
 */
const linkClicks = (to: string) => `(() => {
  const app = ${to};
  const send = (m) => { try { app.postMessage(Object.assign({ ${LINK_MESSAGE}: 1 }, m), "*"); } catch (e) {} };
  addEventListener("click", (e) => {
    const t = e.target;
    const a = t && t.closest ? t.closest("a[href]") : null;
    if (!a) return;
    const href = a.getAttribute("href") || "";
    if (href.startsWith("#")) return;
    e.preventDefault();
    send({ open: href });
  }, true);
})();`;

/**
 * On Android, a form too large to send from the phone says so (`data-tf-too-large`, before its
 * first control). An answered form's mark is never in the page (which could fake or hide it): the
 * app shows it above the page (`SandboxFrame`).
 */
export const FORM_STYLE = `<style>form[data-tf-too-large]::before{content:attr(data-tf-too-large);display:block;max-width:100%;box-sizing:border-box;margin:0 0 10px;padding:8px 12px;border-radius:10px;font:600 13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;letter-spacing:0;text-transform:none;color:#7c2d12;background:#ffedd5;box-shadow:inset 0 0 0 1px #fdba74}</style>`;

/**
 * Runs in the app's copy where scripts run (architecture §3.32 "Forms"), before any of the page's
 * scripts: a form the user submits reaches the app as a message, never anywhere else.
 * - **Submit.** A `submit` event (the user's click or Enter, or a script's `requestSubmit()`) is
 *   parked: its target becomes `_blank` during the event, which the sandbox (no `allow-popups`)
 *   refuses without leaving the page, so the frame stays on its document whatever the page does
 *   (a submission the policy blocks would replace it with an error page). Once the event is over,
 *   a submission the page didn't cancel itself (a page that handles its form in its own script
 *   keeps doing so) goes to the app as `{form: {index, name, id, fields, files, over}}`: the
 *   browser's own entry list (`new FormData(form, submitter)`), per name in the form's order with
 *   its control's type, whether several controls share it, whether the page shows none of them,
 *   whether it is the button pressed, whether the user changed it, and each value's label (a
 *   checkbox's or radio's `<label>`, an option's text, the button's text); a checkbox group or
 *   multiple select with nothing chosen comes with no values; files by name only. `submit()` sends
 *   the same; `method="dialog"` forms are the page's own. Within bounds (fields, values,
 *   characters; `over` when something didn't fit). The app asks the user before anything is sent.
 * - **Changed.** A field is changed when the user's own `input` or `change` event reached one of
 *   its controls (a script's `value =` makes neither, and a page can't make one trusted) and its
 *   values differ from what the markup fills in; each value the markup fills in says so
 *   (`filled`), so a box the page ticked isn't the user's pick. A name the page shows some controls
 *   of and hides others of is two fields: what the hidden ones send, and the rest. The page's word
 *   all the same: it can post a message of its own.
 * - **Files.** A form can't send one, and a script of the page could read a file the user picked:
 *   file fields are off (disabled, also when the page adds or changes one; their picker doesn't
 *   open from a click, `click()` or `showPicker()`; `files` reads as none), and files dropped or
 *   pasted into the page never reach its scripts. Best effort: a frame the page makes is out of
 *   reach, so the sheet says a page's script could still read a file picked in it.
 * - **Forms.** The page tells the app its forms (`{forms}`, when its markup and when everything is
 *   loaded): the app marks the ones answered above the page, outside it.
 * Messages go to the app's window only (the wrapper's parent, taken before the page's scripts run).
 * Originals of what it calls are taken first, so neither the page's scripts nor a control named
 * like a form's property (`name`, `elements`, `submit`) changes what it reads.
 */
export const FORM_SUBMITS = `(() => {
  const w = window;
  const { HTMLFormElement: F, HTMLInputElement: I, HTMLElement: H, Element: E, Document: D, FormData: FD } = w;
  if (!F || !E || !D || !FD) return;
  const app = w.parent && w.parent.parent;
  const own = (p, k) => { try { const d = p && Object.getOwnPropertyDescriptor(p, k); return d ? d.get || d.value : undefined; } catch (e) { return undefined; } };
  const call = (f, o, ...a) => { try { return typeof f === "function" ? f.apply(o, a) : undefined; } catch (e) { return undefined; } };
  const getAttr = own(E.prototype, "getAttribute"), setAttr = own(E.prototype, "setAttribute"), delAttr = own(E.prototype, "removeAttribute");
  const rects = own(E.prototype, "getClientRects"), seen = own(E.prototype, "checkVisibility"), matches = own(E.prototype, "matches"), select = own(E.prototype, "querySelectorAll");
  const elementsOf = own(F.prototype, "elements"), formsOf = own(D.prototype, "forms"), entriesOf = own(FD.prototype, "entries"), nativeSubmit = own(F.prototype, "submit");
  const typeOf = own(I && I.prototype, "type");
  const later = w.setTimeout, File = w.File, list = Array.from, defer = (f) => call(later, w, f, 0);
  const post = (m) => { try { app.postMessage(Object.assign({ ${LINK_MESSAGE}: 1 }, m), "*"); } catch (e) {} };
  const MAX = { forms: 100, fields: 100, values: 400, value: 16001, chars: 65536, label: 200, name: 400, files: 20 };
  const str = (v) => (v === null || v === undefined ? "" : String(v));
  const line = (s) => { for (const l of str(s).split(/[\\n\\r\\u2028\\u2029]/)) { const t = l.replace(/\\s+/g, " ").trim(); if (t) return t.slice(0, MAX.label); } return ""; };
  const kindOf = (el) => str(el.type || el.localName).toLowerCase();
  const attr = (el, k) => str(call(getAttr, el, k));
  const labelsOf = (el) => { try { return el.labels ? list(el.labels) : []; } catch (e) { return []; } };
  const checkable = (k) => k === "checkbox" || k === "radio";
  const visible = (el) => {
    if (call(seen, el, { opacityProperty: true, visibilityProperty: true }) === false) return false;
    for (const r of list(call(rects, el) || [])) if (r.width >= 2 && r.height >= 2 && r.right + w.scrollX > 0 && r.bottom + w.scrollY > 0) return true;
    return false;
  };
  const shown = (el) => kindOf(el) !== "hidden" && (visible(el) || (checkable(kindOf(el)) && labelsOf(el).some(visible)));
  const labelOf = (el, value, submitter) => {
    const k = kindOf(el);
    if (checkable(k)) {
      if (str(el.value) !== value) return "";
      for (const l of labelsOf(el)) { const t = line(l.innerText); if (t) return t; }
      return line(attr(el, "aria-label") || attr(el, "title"));
    }
    if (k.startsWith("select")) { for (const o of list(el.options || [])) if (str(o.value) === value) return line(o.label || o.text); return ""; }
    return el === submitter ? line(el.innerText) : "";
  };
  const touched = new WeakSet();
  const touch = (e) => { if (e.isTrusted && e.target) touched.add(e.target); };
  w.addEventListener("input", touch, true);
  w.addEventListener("change", touch, true);
  const filled = (el) => {
    const k = kindOf(el);
    if (checkable(k)) return el.defaultChecked ? [str(el.value)] : [];
    if (k.startsWith("select")) {
      const opts = list(el.options || []), picked = opts.filter((o) => o.defaultSelected);
      if (picked.length || k !== "select-one") return picked.map((o) => str(o.value));
      const first = opts.find((o) => !o.disabled);
      return first ? [str(first.value)] : [];
    }
    if (k === "file" || k === "submit" || k === "image" || k === "button" || k === "reset") return [];
    return [str(el.defaultValue).slice(0, MAX.value)];
  };
  const crlf = (v) => v.replace(/\\r\\n?/g, "\\n");
  const forms = () => list(call(formsOf, w.document) || []);
  const dialog = (form, submitter) => (attr(submitter, "formmethod") || attr(form, "method")).toLowerCase() === "dialog";
  const report = (form, submitter) => {
    let data;
    try { data = submitter ? new FD(form, submitter) : new FD(form); } catch (e) {
      try { data = new FD(form); } catch (e2) { return; }
      if (submitter && attr(submitter, "name")) try { data.append(attr(submitter, "name"), str(submitter.value)); } catch (e3) {}
    }
    const byName = new Map(), order = [], values = new Map(), files = [], fields = [];
    for (const el of list(call(elementsOf, form) || [])) {
      const name = attr(el, "name"), k = kindOf(el);
      if (!name || k === "fieldset" || k === "output" || k === "object" || call(matches, el, ":disabled")) continue;
      if (!byName.has(name)) { byName.set(name, []); order.push(name); }
      byName.get(name).push(el);
    }
    let count = 0, chars = 0, over = false;
    for (const [name, value] of list(call(entriesOf, data) || [])) {
      if (File && value instanceof File) { if (files.length < MAX.files && files.indexOf(name) < 0) files.push(str(name).slice(0, MAX.name)); continue; }
      const v = str(value);
      if (count >= MAX.values || chars + Math.min(v.length, MAX.value) > MAX.chars) { over = true; break; }
      count++; chars += Math.min(v.length, MAX.value);
      if (!values.has(name)) { values.set(name, []); if (!byName.has(name)) order.push(name); }
      values.get(name).push(v.slice(0, MAX.value));
    }
    // Of \`vals\`, by place, the ones \`from\` has (a multiset, line breaks as LF).
    const among = (vals, from) => {
      const left = new Map();
      for (const v of from) left.set(crlf(v), (left.get(crlf(v)) || 0) + 1);
      return vals.map((v) => { const n = left.get(crlf(v)) || 0; if (n) left.set(crlf(v), n - 1); return n > 0; });
    };
    // What a control sends as it stands (a button only when pressed, a file never).
    const sends = (el) => {
      const k = kindOf(el);
      if (checkable(k)) return el.checked ? [str(el.value)] : [];
      if (k.startsWith("select")) return list(el.options || []).filter((o) => o.selected).map((o) => str(o.value));
      return k === "file" || k === "submit" || k === "image" || k === "button" || k === "reset" ? [] : [str(el.value)];
    };
    const field = (name, els, vals, hidden) => {
      const button = !!submitter && els.indexOf(submitter) >= 0;
      const now = vals.map(crlf), was = els.flatMap(filled).map(crlf), pre = among(vals, was);
      const changed = !button && els.some((el) => touched.has(el)) && (now.length !== was.length || now.some((v, i) => v !== was[i]));
      return {
        name: str(name).slice(0, MAX.name), kind: els.length ? kindOf(els[0]) : "", group: els.length > 1, button, hidden: !button && hidden, changed,
        values: vals.map((value, i) => {
          let label = "";
          for (const el of els) if ((label = labelOf(el, value, submitter))) break;
          const v = label ? { value, label } : { value };
          if (pre[i]) v.filled = true;
          return v;
        }),
      };
    };
    for (const name of order) {
      const els = byName.get(name) || [], vals = values.get(name) || [], kind = els.length ? kindOf(els[0]) : "";
      if (!values.has(name) && kind !== "select-multiple" && !(kind === "checkbox" && els.length > 1)) continue;
      // A name the page shows some controls of and hides others of: what the hidden ones send, then the rest, in the order they begin.
      const unseen = els.filter((el) => el !== submitter && !shown(el));
      const parts = [[els, vals, !els.some(shown)]];
      if (unseen.length && unseen.length < els.length) {
        const theirs = among(vals, unseen.flatMap(sends));
        const seenPart = [els.filter((el) => unseen.indexOf(el) < 0), vals.filter((_, i) => !theirs[i]), false], hiddenPart = [unseen, vals.filter((_, i) => theirs[i]), true];
        parts.splice(0, 1, ...(unseen[0] === els[0] ? [hiddenPart, seenPart] : [seenPart, hiddenPart]));
      }
      for (const [part, pv, hidden] of parts) {
        if (fields.length >= MAX.fields) { over = true; break; }
        fields.push(field(name, part, pv, hidden));
      }
    }
    post({ form: { index: forms().indexOf(form), name: attr(form, "name").slice(0, MAX.name), id: attr(form, "id").slice(0, MAX.name), fields, files, over } });
  };
  // A submission is parked on a target the sandbox refuses (no popups): the frame keeps its page.
  const park = (form, submitter) => {
    const saved = [];
    const aim = (el, k) => { saved.push([el, k, call(getAttr, el, k)]); call(setAttr, el, k, "_blank"); };
    aim(form, "target");
    if (submitter && call(getAttr, submitter, "formtarget") !== null) aim(submitter, "formtarget");
    return () => { for (const [el, k, v] of saved) v === null || v === undefined ? call(delAttr, el, k) : call(setAttr, el, k, v); };
  };
  w.addEventListener("submit", (e) => {
    const form = e.target, submitter = e.submitter || null;
    if (!(form instanceof F) || dialog(form, submitter)) return;
    const restore = park(form, submitter);
    defer(() => { restore(); if (!e.defaultPrevented) report(form, submitter); });
  }, true);
  try {
    Object.defineProperty(F.prototype, "submit", { configurable: true, writable: true, value: function submit() { return this instanceof F && !dialog(this, null) ? report(this, null) : call(nativeSubmit, this); } });
  } catch (e) {}
  // The original \`type\` getter answers only for an input (a page can't fake that, unlike \`instanceof\`).
  const isFile = (el) => str(call(typeOf, el)).toLowerCase() === "file";
  const off = (el) => { if (isFile(el) && call(getAttr, el, "disabled") === null) call(setAttr, el, "disabled", ""); };
  const offAll = (root) => { off(root); for (const el of list(call(select, root, "input") || [])) off(el); };
  try {
    new w.MutationObserver((records) => { for (const r of records) { if (r.type === "attributes") off(r.target); else for (const n of list(r.addedNodes || [])) if (n instanceof E) offAll(n); } })
      .observe(w.document, { subtree: true, childList: true, attributes: true, attributeFilter: ["type", "disabled"] });
  } catch (e) {}
  const noPicker = (p, k) => {
    const f = own(p, k);
    if (typeof f === "function") try { Object.defineProperty(p, k, { configurable: true, writable: true, value: function (...a) { return isFile(this) ? undefined : f.apply(this, a); } }); } catch (e) {}
  };
  noPicker(H && H.prototype, "click");
  noPicker(I && I.prototype, "showPicker");
  const none = (() => { try { return new w.DataTransfer().files; } catch (e) { return null; } })();
  for (const k of ["files", "webkitEntries"]) {
    try {
      const d = I && Object.getOwnPropertyDescriptor(I.prototype, k);
      if (d && d.get) Object.defineProperty(I.prototype, k, Object.assign({}, d, { get() { return isFile(this) ? (k === "files" ? none : []) : d.get.call(this); } }));
    } catch (e) {}
  }
  w.addEventListener("click", (e) => { if (isFile(e.target)) e.preventDefault(); }, true);
  const noFiles = (e) => { const t = e.dataTransfer || e.clipboardData; if (t && list(t.types || []).indexOf("Files") >= 0) { e.preventDefault(); e.stopImmediatePropagation(); } };
  w.addEventListener("drop", noFiles, true);
  w.addEventListener("paste", noFiles, true);
  const tell = () => post({ forms: forms().slice(0, MAX.forms).map((f) => ({ name: attr(f, "name").slice(0, MAX.name), id: attr(f, "id").slice(0, MAX.name) })) });
  w.addEventListener("DOMContentLoaded", () => { offAll(w.document.documentElement); tell(); });
  w.addEventListener("load", tell);
})();`;

/** One referenced file, ready to inline. */
export interface InlineAsset {
  mime: string;
  base64: string;
  /** Stylesheets: the decoded text (their own references are inlined too). */
  text?: string;
}

/** Escapes text for a double-quoted attribute value. */
export function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * A reference relative to a document (`img/chart.png?v=2`, `../x.css`) as a `/`-separated path
 * inside the document's folder (`base`: the folder of the stylesheet it came from), or undefined:
 * other schemes, absolute paths, fragments, and paths that leave the folder. The bridge copies files
 * by the same rule (`normalizeAssetRef` in host/teleflock-bridge).
 */
export function assetKey(ref: string, base = ""): string | undefined {
  let r = ref.trim();
  if (!r || r.startsWith("#") || r.startsWith("/") || r.startsWith("\\") || /^[a-z][a-z0-9+.-]*:/i.test(r)) return undefined;
  r = r.replace(/[?#][\s\S]*$/, "");
  try {
    r = decodeURIComponent(r);
  } catch {
    /* kept as written */
  }
  if (!r || r.includes("\\") || r.includes("\0")) return undefined;
  const out = base ? base.split("/") : [];
  for (const seg of r.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return undefined;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.length ? out.join("/") : undefined;
}

/** The folder of a key (`css/site.css` → `css`, `a.css` → ``). */
export const keyDir = (key: string): string => key.slice(0, Math.max(0, key.lastIndexOf("/")));

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", tab: "\t", newline: "\n" };

/** Character references in an attribute value; numeric ones also without their `;`, as browsers read them. */
function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+;?|#\d+;?|[a-z]+;)/gi, (whole, ref: string) => {
    const e = ref.endsWith(";") ? ref.slice(0, -1) : ref;
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[e.toLowerCase()] ?? whole;
  });
}

// ── linear scanning ──

/** ASCII whitespace as the HTML tokenizer knows it: tab, LF, FF, CR, space. */
const htmlSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
/** What `\s` matches in a regular expression. */
const jsSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(String.fromCharCode(c)));
const isLetter = (c: number): boolean => (c | 32) >= 97 && (c | 32) <= 122;

/**
 * The first index at or after `from` where `test` holds in `text`, or -1. It keeps its last answer
 * (nothing matches from that query up to it), so queries that mostly move forward look at each
 * character about once; any order answers correctly.
 */
function seeker(text: string, test: (code: number) => boolean): (from: number) => number {
  let asked = Number.POSITIVE_INFINITY;
  let found = -1;
  const scan = (from: number, until: number): number => {
    for (let i = from; i < until; i++) if (test(text.charCodeAt(i))) return i;
    return -1;
  };
  return (from) => {
    let at: number;
    if (from >= asked) {
      if (found === -1 || from <= found) return found;
      at = scan(from, text.length);
    } else {
      at = scan(from, Math.min(asked, text.length));
      if (at === -1) at = found;
    }
    asked = from;
    found = at;
    return at;
  };
}

/**
 * The end (index after it) of the comment starting at `lt` (`<!--`), where the HTML tokenizer ends
 * it: `<!-->` and `<!--->` at once, else at the first `--` (more dashes allowed) followed by `>` or
 * `!>`; at the end of the markup when nothing ends it.
 */
function commentEnd(s: string, lt: number): number {
  const i = lt + 4;
  if (s.charCodeAt(i) === 62) return i + 1;
  if (s.charCodeAt(i) === 45 && s.charCodeAt(i + 1) === 62) return i + 2;
  for (let from = i; ; ) {
    const dash = s.indexOf("--", from);
    if (dash < 0) return s.length;
    let j = dash + 2;
    while (s.charCodeAt(j) === 45) j++;
    if (s.charCodeAt(j) === 62) return j + 1;
    if (s.charCodeAt(j) === 33 && s.charCodeAt(j + 1) === 62) return j + 2;
    from = j;
  }
}

/**
 * The tag whose name starts at `from` (just after `<` or `</`): where its name ends and the index
 * after its `>`, or -1 when the markup ends inside it (a browser drops such a tag and everything
 * after it). As the HTML tokenizer reads it: quotes count only around attribute values.
 */
function scanTag(s: string, from: number): { nameEnd: number; end: number } {
  const n = s.length;
  let i = from;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (htmlSpace(c) || c === 47 || c === 62) break;
    i++;
  }
  const nameEnd = i;
  for (;;) {
    while (i < n && (htmlSpace(s.charCodeAt(i)) || s.charCodeAt(i) === 47)) i++;
    if (i >= n) return { nameEnd, end: -1 };
    if (s.charCodeAt(i) === 62) return { nameEnd, end: i + 1 };
    // An attribute's name (its first character may be `=`), then maybe `=` and its value.
    i++;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (htmlSpace(c) || c === 47 || c === 62 || c === 61) break;
      i++;
    }
    while (i < n && htmlSpace(s.charCodeAt(i))) i++;
    if (i >= n) return { nameEnd, end: -1 };
    if (s.charCodeAt(i) !== 61) continue;
    i++;
    while (i < n && htmlSpace(s.charCodeAt(i))) i++;
    if (i >= n) return { nameEnd, end: -1 };
    const q = s.charCodeAt(i);
    if (q === 34 || q === 39) {
      const close = s.indexOf(q === 34 ? '"' : "'", i + 1);
      if (close < 0) return { nameEnd, end: -1 };
      i = close + 1;
    } else if (q === 62) {
      return { nameEnd, end: i + 1 };
    } else {
      while (i < n) {
        const c = s.charCodeAt(i);
        if (htmlSpace(c) || c === 62) break;
        i++;
      }
    }
  }
}

const ATTR_RE = /([^\s=/>"']+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const CSS_IMPORT_RE = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;
/** Elements whose `src` loads a file (frames, objects and embeds never load in the viewer). */
const SRC_TAGS: Record<string, true> = { img: true, script: true, source: true, video: true, audio: true, track: true, input: true };
const SVG_REF_TAGS: Record<string, true> = { image: true, use: true, feimage: true };
/** Elements whose content is text up to their end tag, whatever it looks like (`noscript` is not: a page without scripts parses it). */
const RAW_TEXT: Record<string, true> = { script: true, style: true, textarea: true, title: true, xmp: true, iframe: true, noembed: true, noframes: true };

/** `rel` tokens of a `<link>` that make a browser connect, prefetch or prerender, which CSP doesn't stop. */
const HINT_REL = /^(?:preconnect|dns-prefetch|prefetch|prerender|modulepreload)$/i;

/** A link's `rel` without resource-hint tokens (and without tokens a reference this decoder doesn't
 *  know left undecoded), or undefined when it has none to drop. */
export function withoutHints(rel: string): string | undefined {
  const tokens = rel.split(/[\t\n\f\r ]+/).filter(Boolean);
  const kept = tokens.filter((t) => !HINT_REL.test(t) && !t.includes("&"));
  return kept.length === tokens.length ? undefined : kept.join(" ");
}

/** Which attribute of a start tag loads a file (and how its value lists references), or is a `<link>`'s `rel`. */
function refAttr(tag: string, attr: string, attrs: ReadonlyMap<string, string>): "url" | "srcset" | "css" | "rel" | undefined {
  if (attr === "style") return "css";
  if (attr === "src") return SRC_TAGS[tag] ? "url" : undefined;
  if (attr === "srcset") return tag === "img" || tag === "source" ? "srcset" : undefined;
  if (attr === "poster") return tag === "video" ? "url" : undefined;
  if (attr === "rel") return tag === "link" ? "rel" : undefined;
  if (attr === "href" || attr === "xlink:href") {
    if (SVG_REF_TAGS[tag]) return "url";
    if (tag === "link" && attr === "href" && /(?:^|\s)(?:stylesheet|icon)(?:\s|$)/i.test(attrs.get("rel") ?? "")) return "url";
  }
  return undefined;
}

interface Attr {
  name: string;
  value: string;
  /** Offsets of the whole attribute in the tag's attribute text. */
  start: number;
  end: number;
}

function parseAttrs(text: string): Attr[] {
  const out: Attr[] = [];
  for (const m of text.matchAll(ATTR_RE)) {
    out.push({ name: m[1]!.toLowerCase(), value: decodeEntities(m[3] ?? m[4] ?? m[5] ?? ""), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** A stylesheet without its comments (one that never ends runs to the end). */
function stripCssComments(css: string): string {
  let out = "";
  for (let from = 0; ; ) {
    const open = css.indexOf("/*", from);
    if (open < 0) return out + css.slice(from);
    out += css.slice(from, open);
    const close = css.indexOf("*/", open + 2);
    if (close < 0) return out;
    from = close + 2;
  }
}

/** The `url(…)` references of a stylesheet (quoted, or a bare run up to `)` or a space), with their spans. */
function cssUrls(css: string): Array<{ start: number; end: number; ref: string }> {
  const out: Array<{ start: number; end: number; ref: string }> = [];
  const nonSpace = seeker(css, (c) => !jsSpace(c));
  const quote = { 34: seeker(css, (c) => c === 34), 39: seeker(css, (c) => c === 39) };
  const bareEnd = seeker(css, (c) => c === 41 || c === 34 || c === 39 || jsSpace(c));
  const re = /url\(/gi;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    const j = nonSpace(m.index + 4);
    if (j < 0) break;
    const q = css.charCodeAt(j);
    let ref: string;
    let k: number;
    if (q === 34 || q === 39) {
      const close = quote[q](j + 1);
      if (close < 0) continue;
      ref = css.slice(j + 1, close);
      k = close + 1;
    } else {
      const stop = bareEnd(j);
      if (stop < 0 || stop === j) continue;
      ref = css.slice(j, stop);
      k = stop;
    }
    const e = nonSpace(k);
    if (e < 0 || css.charCodeAt(e) !== 41) continue;
    out.push({ start: m.index, end: e + 1, ref });
    re.lastIndex = e + 1;
  }
  return out;
}

/** `url()` and `@import` references of a stylesheet (comments skipped). */
export function cssRefs(css: string): string[] {
  const text = stripCssComments(css);
  const refs = cssUrls(text).map((u) => u.ref);
  for (const m of text.matchAll(CSS_IMPORT_RE)) refs.push(m[1] ?? m[2] ?? "");
  return refs.filter(Boolean);
}

/** `url(…)` / `@import "…"` references in `css` replaced by what `resolve` answers (kept when undefined). */
export function rewriteCss(css: string, resolve: (ref: string) => string | undefined): string {
  let out = "";
  let from = 0;
  for (const u of cssUrls(css)) {
    const url = resolve(u.ref);
    if (!url) continue;
    out += `${css.slice(from, u.start)}url("${url}")`;
    from = u.end;
  }
  return (out + css.slice(from)).replace(CSS_IMPORT_RE, (whole, a?: string, b?: string) => {
    const url = resolve(a ?? b ?? "");
    return url ? `@import url("${url}")` : whole;
  });
}

type Visit = (kind: "url" | "srcset" | "css" | "rel", value: string) => string | undefined;

/**
 * Walks the start tags of `markup` (HTML or SVG) as a browser's tokenizer finds them (comments,
 * end tags, doctypes and the text of script, style, title, textarea and the like skipped) and calls
 * `visit` for each attribute that loads a file, each `<link>`'s `rel` and each `<style>` block's
 * text. `visit` answers the replacement value (or undefined to keep it); the rewritten markup is
 * returned. One pass; a tag the markup never closes ends it. A scan, not the browser's parser
 * (foreign content and a few raw-text cases read differently): it inlines files and drops the
 * hints a page wrote, and the Android page's forms go through the parser itself (`androidPage.ts`).
 */
function walkMarkup(markup: string, visit: Visit): string {
  const n = markup.length;
  let out = "";
  let copied = 0;
  for (let i = 0; i < n; ) {
    const lt = markup.indexOf("<", i);
    if (lt < 0) break;
    const c = markup.charCodeAt(lt + 1);
    if (c === 33 || c === 63) {
      // A comment; a doctype, CDATA or `<?…>`: up to the first `>`.
      if (markup.startsWith("<!--", lt)) {
        i = commentEnd(markup, lt);
        continue;
      }
      const gt = markup.indexOf(">", lt + 2);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }
    if (c === 47) {
      const d = markup.charCodeAt(lt + 2);
      if (isLetter(d)) {
        const end = scanTag(markup, lt + 2).end;
        if (end < 0) break;
        i = end;
      } else if (d === 62) i = lt + 3;
      else {
        const gt = markup.indexOf(">", lt + 2);
        if (gt < 0) break;
        i = gt + 1;
      }
      continue;
    }
    if (!isLetter(c)) {
      i = lt + 1;
      continue;
    }
    const scanned = scanTag(markup, lt + 1);
    if (scanned.end < 0) break;
    const name = markup.slice(lt + 1, scanned.nameEnd);
    const tag = name.toLowerCase();
    const attrText = markup.slice(scanned.nameEnd, scanned.end - 1);
    const attrs = parseAttrs(attrText);
    const byName = new Map(attrs.map((a) => [a.name, a.value] as const));
    let rebuilt = "";
    let from = 0;
    for (const a of attrs) {
      const kind = refAttr(tag, a.name, byName);
      if (!kind) continue;
      const next = visit(kind, a.value);
      if (next === undefined || next === a.value) continue;
      rebuilt += `${attrText.slice(from, a.start)}${a.name}="${escapeAttr(next)}"`;
      from = a.end;
    }
    if (rebuilt) {
      out += markup.slice(copied, lt) + `<${name}${rebuilt}${attrText.slice(from)}>`;
      copied = scanned.end;
    }
    i = scanned.end;
    if (tag === "plaintext") break;
    if (RAW_TEXT[tag] && !attrText.trimEnd().endsWith("/")) {
      // Searched in `markup` itself: a lowercased copy can be longer (`İ` becomes two units).
      const endTag = new RegExp(`</${tag}`, "gi");
      endTag.lastIndex = scanned.end;
      const end = endTag.exec(markup)?.index ?? n;
      if (tag === "style") {
        const css = markup.slice(scanned.end, end);
        const next = visit("css", css);
        if (next !== undefined && next !== css) {
          out += markup.slice(copied, scanned.end) + next;
          copied = end;
        }
      }
      i = end;
    }
  }
  return out + markup.slice(copied);
}

/** The relative references an HTML or SVG document loads files from (links are not loads). */
export function markupRefs(markup: string): string[] {
  const refs: string[] = [];
  walkMarkup(markup, (kind, value) => {
    if (kind === "css") refs.push(...cssRefs(value));
    else if (kind === "srcset") refs.push(...srcsetUrls(value));
    else if (kind === "url") refs.push(value);
    return undefined;
  });
  return refs;
}

/**
 * Image references of a Markdown document: `![alt](src)` with `src` bare or in `<…>` and an
 * optional `"title"`, `'title'` or `(title)`, and the HTML it embeds.
 */
export function markdownRefs(md: string): string[] {
  const refs: string[] = [];
  const bracket = seeker(md, (c) => c === 93);
  const angle = seeker(md, (c) => c === 62);
  const nonSpace = seeker(md, (c) => !jsSpace(c));
  const bareEnd = seeker(md, (c) => c === 41 || jsSpace(c));
  const closer: Record<number, (from: number) => number> = { 34: seeker(md, (c) => c === 34), 39: seeker(md, (c) => c === 39), 40: seeker(md, (c) => c === 41) };
  /** After a destination ending at `k`: an optional title after a space, spaces, `)`; the index after `)`, or -1. */
  const tail = (k: number): number => {
    const m = nonSpace(k);
    if (m < 0) return -1;
    const close = m > k ? closer[md.charCodeAt(m)] : undefined;
    if (close) {
      const t = close(m + 1);
      const e = t < 0 ? -1 : nonSpace(t + 1);
      if (e >= 0 && md.charCodeAt(e) === 41) return e + 1;
    }
    return md.charCodeAt(m) === 41 ? m + 1 : -1;
  };
  for (let i = 0; ; ) {
    const bang = md.indexOf("![", i);
    if (bang < 0) break;
    // Every `![` up to the next `]` shares this `]` and what follows it.
    const close = bracket(bang + 2);
    if (close < 0) break;
    i = close + 1;
    if (md.charCodeAt(close + 1) !== 40) continue;
    const j = nonSpace(close + 2);
    if (j < 0) break;
    let found: { ref: string; end: number } | undefined;
    if (md.charCodeAt(j) === 60) {
      const gt = angle(j + 1);
      const end = gt > j + 1 ? tail(gt + 1) : -1;
      if (end >= 0) found = { ref: md.slice(j + 1, gt), end };
    }
    if (!found) {
      const stop = bareEnd(j);
      const end = stop > j ? tail(stop) : -1;
      if (end >= 0) found = { ref: md.slice(j, stop), end };
    }
    if (found) {
      refs.push(found.ref.trim());
      i = found.end;
    }
  }
  return [...refs.filter(Boolean), ...markupRefs(md)];
}

function srcsetUrls(srcset: string): string[] {
  return srcset
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0] ?? "")
    .filter(Boolean);
}

/** A `data:` URL of an asset (stylesheets with their own references inlined). */
function inlineUrl(key: string, assets: ReadonlyMap<string, InlineAsset>, depth: number): string | undefined {
  const asset = assets.get(key);
  if (!asset) return undefined;
  if (asset.text === undefined) return `data:${asset.mime};base64,${asset.base64}`;
  const css = depth < ASSET_LIMITS.cssDepth ? rewriteCss(asset.text, (ref) => cssUrl(ref, keyDir(key), assets, depth + 1)) : asset.text;
  return `data:text/css;charset=utf-8;base64,${utf8Base64(css)}`;
}

function cssUrl(ref: string, base: string, assets: ReadonlyMap<string, InlineAsset>, depth: number): string | undefined {
  const key = assetKey(ref, base);
  return key === undefined ? undefined : withFragment(ref, inlineUrl(key, assets, depth));
}

/** Keeps a reference's `#fragment` (an SVG sprite's symbol) on its inlined URL. */
function withFragment(ref: string, url: string | undefined): string | undefined {
  if (!url) return undefined;
  const hash = ref.indexOf("#");
  return hash >= 0 ? url + ref.slice(hash) : url;
}

export function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** What inlines `assets` (keys relative to the document) into the references `walkMarkup` visits. */
function inliner(assets: ReadonlyMap<string, InlineAsset>): Visit {
  const one = (ref: string) => {
    const key = assetKey(ref);
    return key === undefined ? undefined : withFragment(ref, inlineUrl(key, assets, 0));
  };
  return (kind, value) => {
    if (kind === "rel") return undefined;
    if (kind === "url") return one(value);
    if (kind === "css") return rewriteCss(value, (ref) => cssUrl(ref, "", assets, 0));
    return value
      .split(",")
      .map((part) => {
        const trimmed = part.trim();
        const [url = "", ...rest] = trimmed.split(/\s+/);
        const next = one(url);
        return next ? [next, ...rest].join(" ") : trimmed;
      })
      .join(", ");
  };
}

/** `markup` with every reference to one of `assets` (keys relative to the document) inlined. */
export function inlineAssets(markup: string, assets: ReadonlyMap<string, InlineAsset>): string {
  return assets.size ? walkMarkup(markup, inliner(assets)) : markup;
}

/** An HTML page's markup as it is shown and saved: references to `assets` inlined, resource hints dropped. */
export function pageMarkup(html: string, assets: ReadonlyMap<string, InlineAsset>): string {
  const inline = assets.size ? inliner(assets) : undefined;
  return walkMarkup(html, (kind, value) => (kind === "rel" ? withoutHints(value) : inline?.(kind, value)));
}

/**
 * Where markup that must come before all of a document's own goes: right after its doctype when
 * the doctype comes first (after a byte order mark, whitespace, comments and `<?…>`, ended where
 * a browser ends them), so the document keeps its mode; else at the very start.
 */
function headAt(html: string): number {
  const start = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let i = start; ; ) {
    while (i < html.length && htmlSpace(html.charCodeAt(i))) i++;
    if (html.startsWith("<!--", i)) {
      i = commentEnd(html, i);
      continue;
    }
    const doctype = html.slice(i, i + 9).toLowerCase() === "<!doctype";
    if (doctype || html.startsWith("<?", i) || html.startsWith("<!", i)) {
      const gt = html.indexOf(">", i + 2);
      if (gt < 0) return start;
      if (doctype) return gt + 1;
      i = gt + 1;
      continue;
    }
    return start;
  }
}

/** Inserts `head` ahead of all of the document's own markup (after its doctype, see {@link headAt});
 *  the parser puts it into the document's head, before anything the page itself has there. */
export function injectHead(html: string, head: string): string {
  const at = headAt(html);
  return html.slice(0, at) + head + html.slice(at);
}

/** A page's policy as the first markup it has, with no referrer and no DNS prefetching. */
export const policyMeta = (csp: string) =>
  `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">`;
const POLICY_META = policyMeta(ARTIFACT_CSP);

/** A page's markup ({@link pageMarkup}) as the inner frame shows it where scripts run: the policy
 *  and the prelude (WebRTC and hint guard, links, forms) ahead of all of it. */
export function scriptedPage(markup: string): string {
  return injectHead(markup, `${POLICY_META}<script>${PAGE_GUARD}${linkClicks("window.parent.parent")}${FORM_SUBMITS}</script>`);
}

/** How long a saved copy's link bar waits before its Open takes a press (as the app's prompts, `arming.ts`). */
const SAVED_ARM_MS = 1000;

/**
 * Runs in the wrapper of a saved copy with scripts (the file's top document, never the page's): a
 * link the user clicked in the page (its message, while the user's activation lasts) shows in a bar
 * at the bottom as text, http(s) only, with Open, which arms {@link SAVED_ARM_MS} after the bar
 * shows its link and after the last press in the bar (a held key's repeats aren't presses), and
 * takes only a press that began after that: a click in a rhythm the page asked for can't open a
 * link it made of what the user typed. The page itself can't open or navigate anything.
 */
const SAVED_LINKS = `(() => {
  const frame = document.querySelector("iframe"), bar = document.getElementById("tf-link");
  const text = bar && bar.querySelector("output"), open = bar && bar.querySelector("[data-open]"), close = bar && bar.querySelector("[data-close]");
  if (!frame || !bar || !text || !open || !close) return;
  let url = "", armedAt = 0, timer = 0, press = -1;
  const arm = () => {
    clearTimeout(timer);
    armedAt = 0;
    open.removeAttribute("data-armed");
    timer = setTimeout(() => { armedAt = performance.now(); open.setAttribute("data-armed", ""); }, ${SAVED_ARM_MS});
  };
  addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== frame.contentWindow || !d || d.${LINK_MESSAGE} !== 1 || typeof d.open !== "string") return;
    if (navigator.userActivation && !navigator.userActivation.isActive) return;
    let u;
    try { u = new URL(d.open); } catch (err) { return; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    url = u.href;
    text.value = url;
    bar.hidden = false;
    arm();
  });
  const pressed = (e) => { if (e.repeat) return; if (!armedAt) arm(); press = e.timeStamp; };
  bar.addEventListener("pointerdown", pressed, true);
  bar.addEventListener("keydown", pressed, true);
  open.addEventListener("click", () => {
    if (!armedAt || press < armedAt || !url) return;
    window.open(url, "_blank", "noopener,noreferrer");
    bar.hidden = true;
  });
  close.addEventListener("click", () => { bar.hidden = true; clearTimeout(timer); });
  frame.addEventListener("load", () => frame.focus());
})();`;

/**
 * Shows a saved copy's links as text where nothing can open them (no scripts): each link's target
 * after it, small and grey, to read or copy.
 */
const SAVED_LINK_TEXT = `<style>a[href]:not([href^="#"]):not([href=""])::after{content:"(" attr(href) ")";display:inline-block;margin-left:.35em;font:400 0.8em/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:#6b7280;text-decoration:none;overflow-wrap:anywhere}</style>`;

/**
 * The page for a file the user saves or opens in their browser (`markup`: {@link pageMarkup},
 * files inlined and hints dropped): the two frames the app shows it in, in one file. The wrapper
 * (the file's top document) carries the artifact policy and the title.
 *
 * By default the page runs nothing: its frame's sandbox is empty ({@link SAVED_SANDBOX}: no
 * scripts, forms, popups, navigation of the file, downloads or same origin), its links leave in a
 * new window the sandbox drops (`<base target="_blank">`) and show their targets as text, and a
 * line under it says so. With `scripts` (Open with scripts) the frame is sandboxed to scripts only
 * ({@link SAVED_SCRIPTS_SANDBOX}), the page has its policy and {@link PAGE_GUARD} first and its links as
 * messages to the wrapper's {@link SAVED_LINKS}: its scripts run as in the app and can't navigate,
 * open a window or submit, but can still reach the network the ways architecture §3.32 lists.
 */
export function savedDocument(markup: string, title: string, scripts = false): string {
  const page = scripts
    ? injectHead(markup, `${POLICY_META}<script>${PAGE_GUARD}${linkClicks("window.parent")}</script>`)
    : injectHead(markup, `${POLICY_META}<base target="_blank">${SAVED_LINK_TEXT}`);
  const font = `font:13px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif`;
  const chrome = scripts
    ? `<div id="tf-link" role="status" aria-live="polite" hidden><span>The page links to</span><output></output>` +
      `<button type="button" data-open>Open</button><button type="button" data-close aria-label="Close">✕</button></div><script>${SAVED_LINKS}</script>`
    : `<p id="tf-note">Saved from TeleFlock without the page's scripts: what a script would draw stays empty, and links show where they go instead of opening.</p>`;
  return (
    `<!doctype html><html><head><meta charset="utf-8">${POLICY_META}<title>${escapeAttr(title)}</title>` +
    `<style>html,body{margin:0;height:100%;overflow:hidden;background:#fff}body{display:flex;flex-direction:column}iframe{display:block;flex:1;min-height:0;border:0;width:100%}` +
    `#tf-note{margin:0;padding:6px 14px;${font};color:#4b5563;background:#f3f4f6;border-top:1px solid #e5e7eb}` +
    `#tf-link{position:fixed;left:12px;right:12px;bottom:12px;display:flex;align-items:center;gap:10px;padding:10px 10px 10px 16px;border-radius:12px;background:#111827;color:#e5e7eb;${font};box-shadow:0 10px 30px rgb(0 0 0/.35)}` +
    `#tf-link[hidden]{display:none}#tf-link output{flex:1;min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#bfdbfe;overflow-wrap:anywhere;user-select:all}` +
    `#tf-link button{border:0;border-radius:8px;padding:5px 11px;font:inherit;font-weight:600;color:inherit;background:rgb(255 255 255/.12);cursor:pointer}` +
    `#tf-link [data-open]{background:#2563eb;color:#fff;opacity:.45;pointer-events:none;transition:opacity .2s}#tf-link [data-open][data-armed]{opacity:1;pointer-events:auto}</style>` +
    `</head><body><iframe sandbox="${scripts ? SAVED_SCRIPTS_SANDBOX : SAVED_SANDBOX}" referrerpolicy="no-referrer" title="${escapeAttr(title)}" srcdoc="${escapeAttr(page)}"></iframe>` +
    `${chrome}</body></html>`
  );
}

/** A page that shows an image (an SVG as `<img>`, where none of its scripts run) under the artifact
 *  policy: what Open in browser writes for a drawing. */
export function imageDocument(src: string, title: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">${POLICY_META}<title>${escapeAttr(title)}</title>` +
    `<style>html,body{margin:0;background:#fff}body{min-height:100vh;display:grid;place-items:center}img{max-width:100%;height:auto}</style>` +
    `</head><body><img src="${escapeAttr(src)}" alt="${escapeAttr(title)}"></body></html>`
  );
}

/** The wrapper frame's document around an artifact page (see the module comment); `sandbox`: the
 *  page frame's (scripts, or {@link STATIC_SANDBOX} on Android), `csp` the wrapper's policy
 *  ({@link endpointWrapperPolicy} on Android). */
export function wrapperDocument(inner: string, sandbox: string = FRAME_SANDBOX, csp: string = ARTIFACT_CSP): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}"><meta name="referrer" content="no-referrer">` +
    `<style>html,body{margin:0;height:100%;overflow:hidden;background:#fff}iframe{display:block;border:0;width:100%;height:100%}</style>` +
    `</head><body><iframe sandbox="${sandbox}" referrerpolicy="no-referrer" title="Presented page" srcdoc="${escapeAttr(inner)}"></iframe></body></html>`
  );
}

/** What an artifact page's link message asks the app to open: an absolute http(s) URL, else undefined. */
export function linkTarget(data: unknown): { href: string; url?: string } | undefined {
  if (!data || typeof data !== "object" || !(LINK_MESSAGE in data) || !("open" in data)) return undefined;
  const href = data.open;
  if (typeof href !== "string" || !href || href.length > 8192) return undefined;
  let url: string | undefined;
  try {
    const u = new URL(href);
    url = u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    url = undefined;
  }
  return { href, url };
}

/** After a link prompt closes, how long further link messages are ignored. */
export const LINK_PROMPT_GAP_MS = 1500;

/**
 * Whether a page's link message may ask the user to open it: only while the user is using the page
 * itself (an activation, and the focus in its frame: typing in the composer activates the app's
 * window too, but leaves the focus outside the frame), and not before `quietUntil` (a page that
 * keeps asking). `userActive` undefined: the webview has no `navigator.userActivation`.
 */
export function linkPromptAllowed(s: { userActive?: boolean; frameFocused: boolean; now: number; quietUntil: number }): boolean {
  return s.userActive !== false && s.frameFocused && s.now >= s.quietUntil;
}
