import { SETTINGS_PAGES, type SettingsPage } from "@/core";
import { isOffered, PAGES, SETTING_IDS, type SettingId, SETTINGS, type SettingsDevice, worded } from "./catalog";

/*
 * Finding a setting by what people call it: its label, the words of the catalog, its line, then the page it is on.
 * Every word typed has to match one of them; a typo in a longer word is forgiven.
 */

export interface Hit {
  /** A setting, or a page by its name. */
  setting?: SettingId;
  page: SettingsPage;
  label: string;
  about: string;
}

/** Words a search is asked with that say nothing about which setting is meant ("how do I turn off the sound"). */
const FILLERS = new Set("a an and are at can change disable do does enable for from how i in is it its make me my of off on or set setting settings the to turn use when with".split(" "));

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** `a` and `b` differ by one typing slip: a letter wrong, missing, extra, or two swapped. */
function slip(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  let ea = a.length;
  let eb = b.length;
  while (ea > i && eb > i && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const [ra, rb] = [a.slice(i, ea), b.slice(i, eb)];
  return (ra.length <= 1 && rb.length <= 1) || (ra.length === 2 && rb.length === 2 && ra[0] === rb[1] && ra[1] === rb[0]);
}

/** How well one typed word matches a text's words: 1 a whole word, less for its beginning, its inside or a slip; 0 not. */
function match(word: string, text: readonly string[]): number {
  let best = 0;
  for (const t of text) {
    if (t === word) return 1;
    if (t.startsWith(word)) best = Math.max(best, 0.8);
    else if (word.length >= 4 && t.includes(word)) best = Math.max(best, 0.45);
    // A slip in the word, or in its beginning while it is still being typed (a letter left out or doubled shifts where that ends).
    else if (word.length >= 5 && [-1, 0, 1].some((more) => slip(word, t.slice(0, word.length + more)))) best = Math.max(best, 0.4);
  }
  return best;
}

/** Points per word for where it matched: a setting's label, what people call it, its line, its page. */
const LABEL = 10;
const WORDS = 7;
const ABOUT = 3;
const PAGE = 2;

interface Entry extends Hit {
  fields: readonly (readonly [points: number, text: readonly string[]])[];
  /** Whole phrases it goes by: the label, then the catalog's. */
  phrases: readonly string[];
}

function entries(d: SettingsDevice): Entry[] {
  const phrase = (text: string) => tokens(text).join(" ");
  const pages = SETTINGS_PAGES.filter((page) => PAGES[page].on?.(d) ?? true).map((page): Entry => {
    const p = PAGES[page];
    const [label, about] = [p.label, worded(p.about, d.phone)];
    return { page, label, about, fields: [[LABEL, tokens(label)]], phrases: [phrase(label)] };
  });
  const settings = SETTING_IDS.filter((id) => isOffered(id, d)).map((id): Entry => {
    const s = SETTINGS[id];
    const [label, about] = [worded(s.label, d.phone), worded(s.about, d.phone)];
    return {
      setting: id,
      page: s.page,
      label,
      about,
      fields: [
        [LABEL, tokens(label)],
        [WORDS, tokens(s.words)],
        [ABOUT, tokens(about)],
        [PAGE, tokens(PAGES[s.page].label)],
      ],
      phrases: [phrase(label), ...s.words.split(",").map(phrase)],
    };
  });
  return [...pages, ...settings];
}

/** Everything a search can find on this device: its pages by their names, then its settings. */
export function settingsOf(d: SettingsDevice): Hit[] {
  return entries(d).map(({ fields: _, phrases: __, ...hit }) => hit);
}

/** What the query asks for on this device, the best first; pages and settings alike. Nothing for an empty query. */
export function searchSettings(query: string, d: SettingsDevice): Hit[] {
  const typed = tokens(query);
  const telling = typed.filter((w) => !FILLERS.has(w));
  const words = telling.length > 0 ? telling : typed;
  if (words.length === 0) return [];
  const said = typed.join(" ");
  const whole = words.join(" ");
  const found: { hit: Hit; score: number }[] = [];
  for (const { fields, phrases, ...hit } of entries(d)) {
    let score = 0;
    for (const w of words) {
      const best = Math.max(...fields.map(([points, text]) => points * match(w, text)));
      if (best === 0) {
        score = 0;
        break;
      }
      score += best / words.length;
    }
    if (score === 0) continue;
    // What was typed is its name, or one of the names people give it, or the beginning of one.
    const at = phrases.findIndex((p) => p === said || p === whole);
    if (at >= 0) score += at === 0 ? 12 : 8;
    else if (phrases.some((p) => p.startsWith(whole))) score += 3;
    found.push({ hit, score });
  }
  // Equal ones keep the order of the pages.
  return found.sort((a, b) => b.score - a.score).map((f) => f.hit);
}
