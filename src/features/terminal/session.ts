import type { Terminal } from "@xterm/xterm";
import { core, termBus, toApiError } from "@/core";
import type { ApiError, ScrollDirection, TermEvent, TermMode, TermTarget } from "@/core/gen";
import { decodeBase64 } from "./frames";

/** Lifecycle of one attached terminal. */
export type TermPhase =
  | { k: "idle" }
  /** `held`: keys typed meanwhile; they go in once it is attached. */
  | { k: "opening"; takeover: boolean; held: number }
  /** `silent`: nothing came back for what was typed or scrolled, not even the repaint asked for: the host isn't answering. */
  | { k: "live"; termId: string; paneId: string; title?: string; silent?: boolean }
  | { k: "closed"; reason: string; takenOver: boolean }
  | { k: "error"; error: ApiError };

type FrameEvent = Extract<TermEvent, { k: "frame" }>;

/** The core surface a session talks to. Injectable so tests never replace the `@/core` module. */
export interface TermDeps {
  core: Pick<typeof core, "host" | "termInput">;
  termBus: Pick<typeof termBus, "subscribe">;
  toApiError: typeof toApiError;
}

export interface TermSessionOpts {
  hostId: string;
  target: TermTarget;
  mode: TermMode;
  term: Terminal;
  onPhase(phase: TermPhase): void;
  /** Every frame after it has been written (liveness). */
  onFrame(ev: FrameEvent): void;
  /** What was typed before it attached won't go in: it never attached, or there was too much of it to keep. */
  onUnsent?(why: "notAttached" | "tooMuch"): void;
  /** Defaults to the real `@/core` exports. */
  deps?: TermDeps;
}

const TAKEN_OVER_RE = /taken over|takeover/i;
/** herdr's reasons for a pane that is no more (its shell exited, someone closed it). */
export const PANE_OVER_RE = /exit|gone|closed/i;
/**
 * No frame this long after attaching → nudge herdr with a resize, which forces a full repaint.
 * herdr only pushes a frame when the pane changes, so an idle pane re-attached at its current size
 * would otherwise stay blank until something prints.
 */
export const FIRST_FRAME_NUDGE_MS = 250;
/**
 * No frame this long after something was typed → the same nudge: a pane that echoes nothing (a password prompt)
 * answers it (herdr repaints within a few ms, also at the size the pane has), so only a host that isn't answering
 * stays silent.
 */
export const QUIET_NUDGE_MS = 700;
/** Nothing at all this long after something was typed or scrolled: `silent`. */
export const SILENT_AFTER_MS = 1500;
/** Characters typed (or pasted) before it attached that are kept. */
export const HELD_MAX = 64 * 1024;

/** Attachments of this window. Another one on the same pane is ours, not "another client". */
const attached = new Set<TermSession>();

/**
 * Imperative owner of one herdr terminal attachment: `term.open` → termBus frames → xterm,
 * input/resize/scroll forwarding and `term.close`. React only renders the phase it reports.
 */
export class TermSession {
  private gen = 0;
  private termId: string | null = null;
  /** The pane a new shell got: attaching again goes to that one, never to another new shell. */
  private made: string | null = null;
  private unsub: (() => void) | null = null;
  private nudge: number | undefined;
  private gotFrame = false;
  private disposed = false;
  /** Typed while it opens, in order; null once it was too much: none of it goes in then. */
  private held: string[] | null = [];
  /** Runs from the first key nothing came back for, until something does. */
  private quiet: number | undefined;
  phase: TermPhase = { k: "idle" };

  private readonly d: TermDeps;

  constructor(private readonly o: TermSessionOpts) {
    this.d = o.deps ?? { core, termBus, toApiError };
  }

  get currentTermId(): string | null {
    return this.termId;
  }

  private setPhase(p: TermPhase) {
    this.phase = p;
    this.o.onPhase(p);
  }

  /** (Re)attach. Any current attachment is released first. */
  async open(takeover: boolean): Promise<void> {
    const gen = ++this.gen;
    this.detach(true);
    const t: TermTarget = this.made === null ? this.o.target : { kind: "pane", paneId: this.made };
    // Moving a pane between views of this window (split → full view, …) races the old view's
    // `term.close`: take the lease over from ourselves instead of reporting "in use".
    if (!takeover && this.o.mode === "control") {
      takeover = [...attached].some((a) => {
        if (a === this || a.o.mode !== "control" || a.o.hostId !== this.o.hostId || a.phase.k !== "live") return false;
        if (t.kind === "pane") return a.phase.paneId === t.paneId;
        return t.kind === "agent" && a.o.target.kind === "agent" && a.o.target.agentId === t.agentId;
      });
    }
    this.setPhase({ k: "opening", takeover, held: this.held?.length ?? 0 });
    const { cols, rows } = this.o.term;
    let opened;
    try {
      opened = await this.d.core.host(this.o.hostId).call("term.open", { target: t, cols, rows, mode: this.o.mode, takeover });
    } catch (e) {
      if (gen !== this.gen || this.disposed) return;
      this.setPhase({ k: "error", error: this.d.toApiError(e) });
      this.dropHeld();
      return;
    }
    if (gen !== this.gen || this.disposed) {
      // Superseded while opening: release the lease we just got.
      void this.d.core.host(this.o.hostId).call("term.close", { termId: opened.termId }).catch(() => {});
      return;
    }
    this.termId = opened.termId;
    if (t.kind === "shell") this.made = opened.paneId;
    this.gotFrame = false;
    this.unsub = this.d.termBus.subscribe(this.o.hostId, opened.termId, (ev) => this.onEvent(gen, ev));
    if (gen !== this.gen) return; // a replayed `closed` already ended it
    this.setPhase({ k: "live", termId: opened.termId, paneId: opened.paneId, title: opened.title });
    attached.add(this);
    this.nudge = window.setTimeout(() => {
      if (gen === this.gen && !this.gotFrame) this.repaint();
    }, FIRST_FRAME_NUDGE_MS);
    const typed = this.held ?? [];
    this.held = [];
    for (const data of typed) this.input(data);
  }

  /** herdr repaints the whole pane when it is sized, also at the size it has. */
  private repaint() {
    this.resize(this.o.term.cols, this.o.term.rows);
  }

  /** Typed before it is attached: kept whole and in order or not at all, since half of it could be another command. */
  private hold(data: string) {
    if (this.phase.k !== "opening" || this.held === null) return;
    this.held.push(data);
    if (this.held.reduce((n, d) => n + d.length, 0) > HELD_MAX) {
      this.held = null;
      this.o.onUnsent?.("tooMuch");
    }
    this.setPhase({ ...this.phase, held: this.held?.length ?? 0 });
  }

  /** It didn't attach: what was typed for it is gone, which is said once. */
  private dropHeld() {
    const typed = this.held;
    this.held = [];
    if (typed && typed.length > 0) this.o.onUnsent?.("notAttached");
  }

  /** Something was typed or scrolled: the pane has a while to answer with a frame, to the repaint at the latest. */
  private expectAnswer() {
    this.quiet ??= window.setTimeout(() => {
      this.quiet = window.setTimeout(() => {
        if (this.phase.k === "live") this.setPhase({ ...this.phase, silent: true });
      }, SILENT_AFTER_MS - QUIET_NUDGE_MS);
      this.repaint();
    }, QUIET_NUDGE_MS);
  }

  /** The pane sent something: whatever was typed, the host answers. */
  private heard() {
    clearTimeout(this.quiet);
    this.quiet = undefined;
    if (this.phase.k === "live" && this.phase.silent) this.setPhase({ ...this.phase, silent: false });
  }

  /**
   * herdr frames address the visible grid absolutely, so xterm must always show its bottom page.
   * Shrinking the grid (resize) can leave lines above it even with `scrollback: 0`; snap back after
   * each write so the viewport never shows a stale line on top.
   */
  private readonly pinViewport = () => {
    const buf = this.o.term.buffer.active;
    if (buf.viewportY !== buf.baseY) this.o.term.scrollToBottom();
  };

  private onEvent(gen: number, ev: TermEvent) {
    if (gen !== this.gen) return;
    this.heard();
    switch (ev.k) {
      case "frame":
        this.gotFrame = true;
        // An observer is framed at the pane's own grid (hostd follows the driver's resizes):
        // take that size before drawing; the view scales it to its box.
        if (this.o.mode === "observe" && ev.cols > 0 && ev.rows > 0 && (ev.cols !== this.o.term.cols || ev.rows !== this.o.term.rows)) {
          this.o.term.resize(ev.cols, ev.rows);
        }
        this.o.term.write(decodeBase64(ev.data), this.pinViewport);
        this.o.onFrame(ev);
        break;
      case "title":
        if (this.phase.k === "live") this.setPhase({ ...this.phase, title: ev.title });
        break;
      case "closed":
        this.gen++;
        this.detach(false);
        if (PANE_OVER_RE.test(ev.reason)) this.made = null;
        this.setPhase({ k: "closed", reason: ev.reason, takenOver: TAKEN_OVER_RE.test(ev.reason) });
        this.dropHeld();
        break;
      case "error":
        this.gen++;
        this.detach(true);
        this.setPhase({ k: "error", error: { code: "herdr_error", message: ev.message, retryable: true } });
        this.dropHeld();
        break;
    }
  }

  /** Drop the subscription; `release` also sends `term.close` (not needed after `closed`). */
  private detach(release: boolean) {
    clearTimeout(this.nudge);
    clearTimeout(this.quiet);
    this.quiet = undefined;
    this.unsub?.();
    this.unsub = null;
    attached.delete(this);
    const termId = this.termId;
    this.termId = null;
    if (release && termId) void this.d.core.host(this.o.hostId).call("term.close", { termId }).catch(() => {});
  }

  /** Host went away: the attachment is gone with it; keep the last screen, wait for reconnect. */
  hostLost() {
    this.gen++;
    // nothing to release: the host let go of it with the connection
    this.termId = null;
    this.detach(false);
    if (this.phase.k === "opening") this.setPhase({ ...this.phase, held: 0 });
    this.dropHeld();
  }

  input(data: string) {
    if (this.o.mode !== "control") return;
    if (!this.termId) return this.hold(data);
    this.expectAnswer();
    this.d.core.termInput(this.o.hostId, this.termId, data);
  }

  /** Control only: an observer never sizes the pane (hostd answers `unsupported`); it follows the driver's grid. */
  resize(cols: number, rows: number) {
    if (!this.termId || this.o.mode !== "control") return;
    void this.d.core.host(this.o.hostId).call("term.resize", { termId: this.termId, cols, rows }).catch(() => {});
  }

  /** Host scrollback (herdr `terminal.scroll`); control only, like resize. */
  scroll(direction: ScrollDirection, lines: number) {
    if (!this.termId || lines <= 0 || this.o.mode !== "control") return;
    this.expectAnswer();
    void this.d.core.host(this.o.hostId).call("term.scroll", { termId: this.termId, direction, lines }).catch(() => {});
  }

  dispose() {
    this.disposed = true;
    this.gen++;
    this.held = null;
    this.detach(true);
  }
}
