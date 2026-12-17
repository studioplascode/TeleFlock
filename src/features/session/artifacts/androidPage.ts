import { endpointPagePolicy, FORM_ENDPOINT, FORM_STYLE, injectHead, policyMeta, withoutHints } from "./sandbox";

/**
 * The page the Android app shows (architecture §3.32 "Forms", Android): no script of the page runs
 * there (`sandbox="allow-forms"`), so its forms submit to the app's endpoint, which this rewrite
 * points them at. It goes through the browser's own parser (`DOMParser`, inert: nothing loads or
 * runs) instead of a scan of the markup, so it rewrites exactly the forms, buttons and links the
 * frame will have: raw text, foreign content (SVG, MathML) and misnested markup read as the
 * browser reads them.
 *
 * - Every form (but a `method="dialog"` one) submits `GET` in UTF-8 to its own frame, to
 *   `<endpoint><token>/<n>` (`n`: its place among the page's forms); what a button would override
 *   (`formaction`, `formtarget`, `formenctype`, a `formmethod` other than `dialog`) is dropped.
 * - Every text control gets a `maxlength`, so the query a form can make stays under
 *   {@link FORM_QUERY_BUDGET} however much the user types: Android's WebView hands the app no URL
 *   over 65,534 bytes (wry builds an `http` request first, which refuses longer ones) and loads it
 *   itself instead. A number field (whose valid numbers can be any length, `maxlength` aside) is a
 *   text field with a decimal keyboard (`inputmode="decimal"`, `data-tf-number`: the app reads its
 *   value as a number). A form that can't fit (a page's own long values) becomes a `dialog` form
 *   that says so ({@link TOO_LARGE}). A text area's hard wrapping (which adds line breaks when it is
 *   sent) is dropped, and file fields are off (a form sends only a file's name, which TeleFlock
 *   leaves out anyway).
 * - A link (but one to a place in the page) opens a new window, which the sandbox drops: followed in
 *   the frame, the policy would refuse it with an error page, and what the user filled in would be
 *   gone. Resource hints, `<base>`, refresh and the page's own policies are dropped (an
 *   `upgrade-insecure-requests` of its own would send its forms to `https:`, where the app doesn't
 *   hear them). A declarative shadow root stays a template (its content isn't shown), and a frame
 *   of the page's own loses its `srcdoc` (an empty frame): the parser here attaches no shadow root
 *   and parses no frame's document, so their forms, links and hints would be out of the rewrite's
 *   reach.
 * - The page's policy ({@link endpointPagePolicy}: forms submit to this page's token only) comes
 *   first; the frame parses what is serialized here, so that parse is checked again ({@link holds})
 *   and rewritten until it holds. A page whose markup never settles is not shown
 *   ({@link UNSETTLED}). A form's answer is marked outside the page (`SandboxFrame`'s strip), where
 *   the page can't fake or hide it.
 */

/** At most this many bytes of query from one form (with the endpoint's URL, well under 65,534). */
export const FORM_QUERY_BUDGET = 60 << 10;
/** Bytes one UTF-16 unit the user types can take in a query: three of UTF-8, each `%XX`. */
const UNIT_BYTES = 9;
/** What a text control may hold before the budget is shared: an input, a text area. */
const TEXT_WANT = { input: 1_000, textarea: 6_000 } as const;
/** A text control the budget leaves fewer units than this is too small to use: the form doesn't fit. */
const TEXT_MIN = 32;
/** A picked file's name (255 bytes of UTF-8, each `%XX`). */
const FILE_NAME_BYTES = 768;
/** Characters a range, date, time, month, week or colour field may hold beyond its own value, and a number field at most. */
const SHORT_VALUE = 40;
/** Times a page is parsed again, rewritten and serialized before it is given up. */
const ROUNDS = 3;

/** The note a form too large to send from the phone carries (shown by `FORM_STYLE`). */
export const TOO_LARGE = "This form can hold more than the phone sends at once. Open the page in the TeleFlock desktop app to send it.";

/** The page TeleFlock shows instead of one whose markup never settles (a page written to confuse the rewrite). */
export const UNSETTLED =
  '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:28px;font:15px/1.5 system-ui,sans-serif;color:#1f2937}</style></head><body><p>TeleFlock can’t show this page on the phone: its markup doesn’t keep its shape when it is prepared for forms. Open it in the TeleFlock desktop app.</p></body></html>';

const XLINK = "http://www.w3.org/1999/xlink";
const HTML = "http://www.w3.org/1999/xhtml";

/** The endpoint of a page's forms: `http://tfdoc.localhost/form/<token>/`. */
export const formPath = (token: string): string => `${FORM_ENDPOINT}${token}/`;

/** Bytes `s` takes in an `application/x-www-form-urlencoded` query in UTF-8 (line breaks as CRLF). */
export function queryBytes(s: string): number {
  let n = 0;
  for (const ch of s.replace(/\r\n|\r|\n/g, "\r\n")) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x20 || c === 0x2a || c === 0x2d || c === 0x2e || c === 0x5f || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) n += 1;
    else n += 3 * (c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4);
  }
  return n;
}

/** One `name=value&` of a query. */
const entry = (name: string, value: string) => queryBytes(name) + queryBytes(value) + 2;

/** The page's forms in tree order (`document.forms`, read in one pass: a live collection's walk can be quadratic). */
const formsOf = (doc: Document): HTMLFormElement[] => Array.from(doc.querySelectorAll("form")).filter((f): f is HTMLFormElement => f.namespaceURI === HTML);

/** The page's submittable controls by form (each control's form owner, read once: linear in the page). */
function controlsByForm(doc: Document): Map<HTMLFormElement, Element[]> {
  const out = new Map<HTMLFormElement, Element[]>();
  for (const el of Array.from(doc.querySelectorAll("input, select, textarea, button"))) {
    const form = el.namespaceURI === HTML ? (el as HTMLInputElement).form : null;
    if (!form || el.matches(":disabled")) continue;
    const list = out.get(form);
    if (list) list.push(el);
    else out.set(form, [el]);
  }
  return out;
}

interface TextControl {
  el: HTMLInputElement | HTMLTextAreaElement;
  /** Units it may hold before the budget is shared. */
  want: number;
  /** Bytes of the value its markup fills in (it may stay that long). */
  filled: number;
}

/** A form's worst-case query apart from its text controls, and its text controls. */
function measure(els: readonly Element[]): { fixed: number; texts: TextControl[] } {
  let fixed = 0;
  let button = 0;
  const radios = new Map<string, number>();
  const texts: TextControl[] = [];
  for (const el of els) {
    const name = el.getAttribute("name") ?? "";
    const tag = el.localName;
    const type = tag === "input" || tag === "button" ? (el as HTMLInputElement).type : tag;
    // Only the button pressed is sent; an image button sends where it was pressed.
    if (type === "submit") button = Math.max(button, name ? entry(name, (el as HTMLButtonElement).value) : 0);
    else if (type === "image") button = Math.max(button, 2 * entry(name ? `${name}.x` : "x", "99999"));
    if (!name || type === "submit" || type === "image" || type === "reset" || type === "button") continue;
    const dirname = el.getAttribute("dirname");
    if (dirname) fixed += entry(dirname, "ltr");
    if (tag === "select") {
      const sizes = Array.from((el as HTMLSelectElement).options, (o) => entry(name, o.value));
      fixed += (el as HTMLSelectElement).multiple ? sizes.reduce((a, b) => a + b, 0) : Math.max(0, ...sizes);
    } else if (type === "checkbox") fixed += entry(name, (el as HTMLInputElement).value);
    else if (type === "radio") radios.set(name, Math.max(radios.get(name) ?? 0, entry(name, (el as HTMLInputElement).value)));
    else if (type === "file") fixed += entry(name, "") + FILE_NAME_BYTES;
    else if (type === "hidden") fixed += entry(name, name === "_charset_" ? "UTF-8" : (el as HTMLInputElement).value);
    else if (["range", "date", "time", "datetime-local", "month", "week", "color"].includes(type)) fixed += entry(name, (el as HTMLInputElement).value) + 3 * SHORT_VALUE;
    else {
      // text, search, url, tel, email, password, a text area: what the user types
      const control = el as HTMLInputElement | HTMLTextAreaElement;
      const own = control.maxLength >= 0 ? control.maxLength : Number.POSITIVE_INFINITY;
      fixed += entry(name, "");
      texts.push({ el: control, want: Math.min(own, tag === "textarea" ? TEXT_WANT.textarea : TEXT_WANT.input), filled: queryBytes(control.value) });
    }
  }
  for (const size of radios.values()) fixed += size;
  return { fixed: fixed + button, texts };
}

/**
 * Gives a form's text controls their `maxlength` so its worst-case query fits
 * {@link FORM_QUERY_BUDGET}: what the rest of the form can send at most comes first, then each text
 * control what it wants, the budget left shared evenly among those that want more. False when it
 * can't fit (the rest is too large, or a text control would get fewer than {@link TEXT_MIN} units,
 * or fewer than its own `minlength`).
 */
function fit(els: readonly Element[]): boolean {
  const { fixed, texts } = measure(els);
  let left = Math.floor((FORM_QUERY_BUDGET - fixed - texts.reduce((n, t) => n + t.filled, 0)) / UNIT_BYTES);
  if (left < 0) return false;
  const caps = new Map<TextControl, number>();
  const byWant = [...texts].sort((a, b) => a.want - b.want);
  for (let i = 0; i < byWant.length; i++) {
    const t = byWant[i] as TextControl;
    const cap = Math.min(t.want, Math.floor(left / (byWant.length - i)));
    if ((cap < t.want && cap < TEXT_MIN) || cap < Math.max(0, t.el.minLength)) return false;
    caps.set(t, cap);
    left -= cap;
  }
  for (const [t, cap] of caps) t.el.setAttribute("maxlength", String(cap));
  return true;
}

/** A form's worst-case query as its markup stands (text controls up to their `maxlength`). */
function worstQuery(els: readonly Element[]): number {
  const { fixed, texts } = measure(els);
  return fixed + texts.reduce((n, t) => n + Math.max(t.filled, UNIT_BYTES * (t.el.maxLength >= 0 ? t.el.maxLength : Number.POSITIVE_INFINITY)), 0);
}

/** A form's or a button's method as the browser reads it: an enumerated keyword, case aside, nothing trimmed. */
const methodOf = (el: Element, attr = "method") => (el.getAttribute(attr) ?? "").toLowerCase();
/** A link's target, as SVG writes it too. */
const hrefOf = (el: Element) => el.getAttribute("href") ?? el.getAttributeNS(XLINK, "href");
/** A `<meta http-equiv>`'s keyword as the browser reads it. */
const equiv = (el: Element) => (el.getAttribute("http-equiv") ?? "").trim().toLowerCase();
/** What the rewrite drops whole: `<base>`, a refresh (any spelling). */
const dropped = (el: Element) => el.localName === "base" || equiv(el) === "refresh";
const isFile = (el: Element) => el.localName === "input" && (el as HTMLInputElement).type === "file";
const isNumber = (el: Element) => el.localName === "input" && el.namespaceURI === HTML && (el as HTMLInputElement).type === "number";
const SHADOW_ROOTS = "template[shadowrootmode], template[shadowroot]";

/** Rewrites a parsed page in place (see the module comment). */
function rewrite(doc: Document, token: string): void {
  // The page's own policies go too (the serialized page's policy is put first again, `serialized`).
  for (const el of Array.from(doc.querySelectorAll("base, meta[http-equiv]"))) if (dropped(el) || equiv(el) === "content-security-policy") el.remove();
  for (const t of Array.from(doc.querySelectorAll(SHADOW_ROOTS))) {
    t.removeAttribute("shadowrootmode");
    t.removeAttribute("shadowroot");
  }
  for (const f of Array.from(doc.querySelectorAll("iframe[srcdoc]"))) f.removeAttribute("srcdoc");
  for (const link of Array.from(doc.querySelectorAll("link[rel]"))) {
    const kept = withoutHints(link.getAttribute("rel") ?? "");
    if (kept !== undefined) link.setAttribute("rel", kept);
  }
  for (const a of Array.from(doc.querySelectorAll("a, area"))) {
    const href = hrefOf(a);
    if (href !== null && !href.trim().startsWith("#")) a.setAttribute("target", "_blank");
  }
  for (const el of Array.from(doc.querySelectorAll("[formaction], [formmethod], [formtarget], [formenctype]"))) {
    for (const k of ["formaction", "formtarget", "formenctype"]) el.removeAttribute(k);
    if (methodOf(el, "formmethod") !== "dialog") el.removeAttribute("formmethod");
  }
  for (const t of Array.from(doc.querySelectorAll("textarea[wrap]"))) t.removeAttribute("wrap");
  for (const input of Array.from(doc.querySelectorAll("input"))) {
    if (isFile(input)) input.setAttribute("disabled", "");
    else if (isNumber(input)) {
      // A text field with a decimal keyboard: its `maxlength` holds where a number field's doesn't.
      const own = (input as HTMLInputElement).maxLength;
      input.setAttribute("type", "text");
      input.setAttribute("inputmode", "decimal");
      input.setAttribute("maxlength", String(own >= 0 ? Math.min(own, SHORT_VALUE) : SHORT_VALUE));
      input.setAttribute("data-tf-number", "");
    }
  }
  const controls = controlsByForm(doc);
  formsOf(doc).forEach((form, index) => {
    form.removeAttribute("data-tf-too-large");
    if (methodOf(form) === "dialog") return;
    if (!fit(controls.get(form) ?? [])) {
      form.removeAttribute("action");
      form.setAttribute("method", "dialog");
      form.setAttribute("data-tf-too-large", TOO_LARGE);
      return;
    }
    form.setAttribute("action", `${formPath(token)}${index}`);
    form.setAttribute("method", "get");
    form.setAttribute("target", "_self");
    form.setAttribute("enctype", "application/x-www-form-urlencoded");
    form.setAttribute("accept-charset", "utf-8");
  });
}

/**
 * Whether the frame's parse of the page keeps what {@link rewrite} made: the policy first in its
 * head and no other, every form (but a dialog form) submitting to its own endpoint within the
 * budget, no button sending elsewhere, no number field, no link that would leave the page in its
 * frame, no frame document of the page's own, no resource hint, `<base>` or refresh.
 */
function holds(doc: Document, token: string): boolean {
  const first = doc.head?.firstElementChild;
  if (first?.localName !== "meta" || first.getAttribute("http-equiv") !== "Content-Security-Policy" || first.getAttribute("content") !== endpointPagePolicy(token)) return false;
  if (Array.from(doc.querySelectorAll("meta[http-equiv]")).some((m) => m !== first && equiv(m) === "content-security-policy")) return false;
  const controls = controlsByForm(doc);
  const forms = formsOf(doc);
  const sends = (form: HTMLFormElement, i: number) =>
    form.getAttribute("action") === `${formPath(token)}${i}` &&
    methodOf(form) === "get" &&
    form.getAttribute("target") === "_self" &&
    worstQuery(controls.get(form) ?? []) <= FORM_QUERY_BUDGET;
  if (!forms.every((form, i) => methodOf(form) === "dialog" || sends(form, i))) return false;
  for (const el of Array.from(doc.querySelectorAll("[formaction], [formtarget], [formenctype], [formmethod]"))) {
    if (el.hasAttribute("formaction") || el.hasAttribute("formtarget") || el.hasAttribute("formenctype") || methodOf(el, "formmethod") !== "dialog") return false;
  }
  for (const a of Array.from(doc.querySelectorAll("a, area"))) {
    const href = hrefOf(a);
    if (href !== null && !href.trim().startsWith("#") && a.getAttribute("target") !== "_blank") return false;
  }
  if (Array.from(doc.querySelectorAll("link[rel]")).some((l) => withoutHints(l.getAttribute("rel") ?? "") !== undefined)) return false;
  if (doc.querySelector(`${SHADOW_ROOTS}, textarea[wrap], iframe[srcdoc]`)) return false;
  if (Array.from(doc.querySelectorAll("input")).some((i) => (isFile(i) && !i.hasAttribute("disabled")) || isNumber(i))) return false;
  return !Array.from(doc.querySelectorAll("base, meta[http-equiv]")).some(dropped);
}

/** The page as the frame gets it: serialized, the policy and the forms' marks ahead of all of it. */
function serialized(doc: Document, token: string): string {
  return injectHead(`<!DOCTYPE html>${doc.documentElement.outerHTML}`, `${policyMeta(endpointPagePolicy(token))}${FORM_STYLE}`);
}

/**
 * A page's markup (`sandbox.ts` `pageMarkup`: files inlined) as the Android app shows it, with its
 * forms submitting to `token`'s endpoint (see the module comment). `parser` is the browser's
 * (`DOMParser`), parsing as the frame will: `srcdoc` documents are never in quirks mode, so the
 * markup is parsed after a doctype of its own.
 */
export function androidPage(markup: string, token: string, parser: Pick<DOMParser, "parseFromString"> = new DOMParser()): string {
  let doc = parser.parseFromString(`<!DOCTYPE html>${markup}`, "text/html");
  // Only the rewrite marks the number fields it made (the page's own marks go once, before it runs).
  for (const el of Array.from(doc.querySelectorAll("[data-tf-number]"))) el.removeAttribute("data-tf-number");
  for (let round = 0; round < ROUNDS; round++) {
    rewrite(doc, token);
    const page = serialized(doc, token);
    const frame = parser.parseFromString(page, "text/html");
    if (holds(frame, token)) return page;
    // Markup that parses into something else once serialized: the frame's parse is rewritten again.
    doc = frame;
  }
  return UNSETTLED;
}
