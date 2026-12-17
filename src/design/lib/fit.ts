/**
 * Rows that step back until they fit (the phone composer's tools, a session's control chips): step 0
 * shows everything and each further step shows less; the row's owner decides what goes first.
 * Measured, never guessed from a breakpoint: Android's WebView grows text with the system font size
 * while boxes keep their width, so only the laid-out row knows whether it fits.
 */
export interface FitState {
  step: number;
  /** needs[s]: how wide the row was at step s - 1 when it stepped back to s. */
  needs: readonly number[];
}

export const FIT_START: FitState = { step: 0, needs: [] };

/**
 * The next state of a row that has `room` px and whose content at its current step takes `need` px:
 * one step back while it overflows (up to `last`), one step forward once the room holds what the
 * previous step took. Half a pixel of slack, so subpixel layout never flips a row back and forth.
 */
export function fitStep(state: FitState, room: number, need: number, last: number): FitState {
  if (state.step > last) return { step: last, needs: state.needs };
  if (need > room + 0.5 && state.step < last) {
    const needs = state.needs.slice();
    needs[state.step + 1] = need;
    return { step: state.step + 1, needs };
  }
  const before = state.needs[state.step];
  if (state.step > 0 && before !== undefined && room + 0.5 >= before) return { step: state.step - 1, needs: state.needs };
  return state;
}
