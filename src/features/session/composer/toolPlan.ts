/**
 * The phone composer's tools (attach, send a secret, dictate, the context readout) step back, one at a
 * time, when the row is too narrow for them (`useStepFit`): the context readout first (its cost, its
 * todos, then a ring with the share), then it and the secret into the composer's menu, then attach,
 * then the microphone. The send and stop buttons are not tools: they never leave the row.
 */
export type ToolPlace = "row" | "menu";

/** What the context readout shows in the row: the share, the todos and the cost, or a ring with the share. */
export interface ContextForm {
  todos: boolean;
  cost: boolean;
  ring: boolean;
}

export interface PhoneToolsPlan {
  attach: ToolPlace;
  /** null: not offered here. */
  secret: ToolPlace | null;
  mic: ToolPlace | null;
  context: ContextForm | "menu" | null;
  /** The last step there is. */
  last: number;
}

export interface PhoneToolsOffer {
  secret: boolean;
  mic: boolean;
  /** The readout and the parts it has; null when there is none (not a live omp session). */
  context: { todos: boolean; cost: boolean } | null;
}

/** Where each tool is at `step` (0: everything in the row; past the last step, the last). */
export function phoneTools(step: number, offer: PhoneToolsOffer): PhoneToolsPlan {
  const ctx = offer.context;
  const plans: Omit<PhoneToolsPlan, "last">[] = [
    { attach: "row", secret: offer.secret ? "row" : null, mic: offer.mic ? "row" : null, context: ctx && { todos: ctx.todos, cost: ctx.cost, ring: false } },
  ];
  const next = (change: Partial<PhoneToolsPlan>) => plans.push({ ...(plans[plans.length - 1] as PhoneToolsPlan), ...change });
  if (ctx?.cost) next({ context: { todos: ctx.todos, cost: false, ring: false } });
  if (ctx?.todos) next({ context: { todos: false, cost: false, ring: false } });
  if (ctx) next({ context: { todos: false, cost: false, ring: true } });
  if (ctx || offer.secret) next({ context: ctx && "menu", secret: offer.secret ? "menu" : null });
  next({ attach: "menu" });
  if (offer.mic) next({ mic: "menu" });
  return { ...(plans[Math.max(0, Math.min(step, plans.length - 1))] as PhoneToolsPlan), last: plans.length - 1 };
}

/** Whether the composer's menu has anything in it at this plan. */
export function hasMenu(plan: PhoneToolsPlan): boolean {
  return plan.attach === "menu" || plan.secret === "menu" || plan.mic === "menu" || plan.context === "menu";
}

/** The menu button's name: what is in the menu at this plan, in the menu's order ("More: secret, context"). */
export function menuLabel(plan: PhoneToolsPlan): string {
  const inMenu = [plan.attach === "menu" && "attach", plan.secret === "menu" && "secret", plan.mic === "menu" && "dictate", plan.context === "menu" && "context"];
  return `More: ${inMenu.filter(Boolean).join(", ")}`;
}
