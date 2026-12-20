/**
 * The phone Dispatch composer's footer steps back, one step at a time, when its row is too narrow for it
 * (`useStepFit`, as the session composer's tools do: `session/composer/toolPlan.ts`), what a dispatch needs least
 * first: Plan drops its word and More agent options what is set (their tint still says they are on), then More
 * agent options and Goal go into ⋯ (beside Task list and, in a repository thread, Suggest work), then the model pill
 * may shorten to its first word (`shortChars`), then attach, Plan and the microphone go into ⋯ too. The model pill,
 * ⋯ and the send button never leave the row.
 */
export type ToolPlace = "row" | "menu";

export interface DispatchToolsPlan {
  attach: ToolPlace;
  /** null: no dictation on this device. */
  mic: ToolPlace | null;
  /** Plan mode's toggle: its icon and word, its icon, or a menu item. */
  plan: "word" | "icon" | "menu";
  /** Goal mode's toggle (its icon on phones). */
  goal: ToolPlace;
  /** More agent options: its icon and what is set (while anything is), its icon, or a menu item. */
  options: "summary" | "icon" | "menu";
  /** The model pill: its whole label (up to its cap), or as little as its first word (`shortChars`). */
  model: "whole" | "short";
  /** The last step there is. */
  last: number;
}

export interface DispatchToolsOffer {
  /** Dictation on this device. */
  mic: boolean;
  /** More agent options has something set: its chip says what. */
  summary: boolean;
}

/** Where each control is at `step` (0: everything whole in the row; past the last step, the last). */
export function dispatchTools(step: number, offer: DispatchToolsOffer): DispatchToolsPlan {
  const plans: Omit<DispatchToolsPlan, "last">[] = [{ attach: "row", mic: offer.mic ? "row" : null, plan: "word", goal: "row", options: offer.summary ? "summary" : "icon", model: "whole" }];
  const next = (change: Partial<DispatchToolsPlan>) => plans.push({ ...(plans[plans.length - 1] as DispatchToolsPlan), ...change });
  next({ plan: "icon" });
  if (offer.summary) next({ options: "icon" });
  next({ options: "menu" });
  next({ goal: "menu" });
  next({ model: "short" });
  next({ attach: "menu" });
  next({ plan: "menu" });
  if (offer.mic) next({ mic: "menu" });
  return { ...(plans[Math.max(0, Math.min(step, plans.length - 1))] as DispatchToolsPlan), last: plans.length - 1 };
}

/** What ⋯ holds whatever the row's room: Suggest work (a repository thread), Task list (a thread). */
export interface MenuOffer {
  suggest: boolean;
  tasks: boolean;
}

/** What is in ⋯ at this plan, in its order: what it offers (`offer`), then what stepped into it, in the row's order. */
function inMenu(plan: DispatchToolsPlan, offer: MenuOffer): string[] {
  const items = [
    offer.suggest && "Suggest work",
    offer.tasks && "task list",
    plan.attach === "menu" && "attach",
    plan.mic === "menu" && "dictate",
    plan.options === "menu" && "agent options",
    plan.plan === "menu" && "plan",
    plan.goal === "menu" && "goal",
  ];
  return items.filter((i): i is string => !!i);
}

/** Whether the footer has ⋯ at this plan: for what it offers, or for what stepped into it. */
export function hasMenu(plan: DispatchToolsPlan, offer: MenuOffer): boolean {
  return inMenu(plan, offer).length > 0;
}

/** ⋯'s name: what is in it, in its order ("More: Suggest work, task list, agent options, goal"). */
export function menuLabel(plan: DispatchToolsPlan, offer: MenuOffer): string {
  return `More: ${inMenu(plan, offer).join(", ")}`;
}

/** How many characters the model pill keeps at its shortest: its first word, 4 to 8 of them ("opus-5", "@slow", "Default"). */
export function shortChars(label: string): number {
  const space = label.search(/\s/);
  return Math.min(label.length, Math.max(4, Math.min(8, space < 0 ? label.length : space)));
}
