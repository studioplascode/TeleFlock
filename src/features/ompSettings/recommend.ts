import type { OmpRecommendation, OmpRecommendations } from "@/core/gen";

/**
 * TeleFlock's recommended omp settings as a host publishes them (`HostInfo.ompRecommendations`, hosts
 * ≥ 0.10.0; architecture §3.10 "Recommendations"): pure helpers for the board notice, Host setup and the
 * omp settings page. Older hosts send none, so nothing shows for them.
 */

/** The recommendations that wait on an answer (what the board and Host setup offer), in TeleFlock's order. */
export function openRecommendations(recs: OmpRecommendations | undefined): OmpRecommendation[] {
  return recs?.items.filter((r) => r.status === "open") ?? [];
}

/** The host's recommendation for one omp setting (the settings page's marker), whatever its status. */
export function recommendationFor(recs: OmpRecommendations | undefined, key: string): OmpRecommendation | undefined {
  return recs?.items.find((r) => r.key === key);
}

/** A value as omp names it: its label with the value (`Unlimited (-1)`), else the value (`on`, `sloppy`, `[…]`). */
export function valueWords(value: unknown, label?: string): string {
  const text =
    value === undefined || value === null ? "not set" : typeof value === "boolean" ? (value ? "on" : "off") : typeof value === "string" ? value : JSON.stringify(value);
  return label && label !== text ? `${label} (${text})` : text;
}

/** The change a recommendation makes, in omp's words: `Max Task Recursion: Single (1) → Unlimited (-1)`. */
export function changeText(r: OmpRecommendation): string {
  return `${r.label ?? r.key}: ${valueWords(r.current, r.currentLabel)} → ${valueWords(r.recommended, r.recommendedLabel)}`;
}

/** Where the value omp uses comes from: `omp's default` or `your setting`. */
export function sourceText(r: OmpRecommendation): string {
  return r.source === "own" ? "your setting" : "omp's default";
}

/** The decline button: the host keeps omp's default, the user's own setting, or (several, mixed) as it is. */
export function keepLabel(items: OmpRecommendation[]): string {
  const own = items.filter((r) => r.source === "own").length;
  if (own === 0) return items.length === 1 ? "Keep omp's default" : "Keep omp's defaults";
  if (own === items.length) return own === 1 ? "Keep my setting" : "Keep my settings";
  return "Keep as is";
}

/** A value the user set themselves is offered softly: keeping it is the primary action, applying the secondary one. */
export function keepFirst(items: OmpRecommendation[]): boolean {
  return items.length > 0 && items.every((r) => r.source === "own");
}

/** What the settings give, short enough for a notice: up to three by name, of more the first two and how many others. */
export function givesText(items: OmpRecommendation[]): string {
  const named = items.length > 3 ? items.slice(0, 2) : items;
  const rest = items.length - named.length;
  return named.map((r) => r.title).join("; ") + (rest > 0 ? `; and ${rest} more` : "");
}

/** The board notice's sentence: `TeleFlock recommends 1 omp setting on forge`. */
export function recommendsText(n: number, host: string): string {
  return `TeleFlock recommends ${n} omp setting${n === 1 ? "" : "s"} on ${host}`;
}
