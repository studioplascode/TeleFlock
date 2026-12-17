import { Check, ExternalLink, ShieldCheck } from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { openLink, useAgent } from "@/core";
import { Button, Dialog, DialogContent, EmptyState, isAndroid, isTauri, Skeleton, toast } from "@/design";
import { androidPage } from "./androidPage";
import { useArming } from "./arming";
import { FormSheet } from "./FormSheet";
import { type FormTarget, sentMark, useOlderAnswers, useSentForms } from "./formSend";
import { FORM_GAP_MS, FORM_RATE, type FormSubmission, formLabel, formShapes, formSubmitAllowed, formToken, promptClick, readFormMessage, readFormQuery, type SendPress } from "./forms";
import { type FormHit, onFormSubmit, releaseDocument, servesDocuments, stageDocument } from "./native";
import {
  ARTIFACT_CSP,
  endpointWrapperPolicy,
  FRAME_SANDBOX,
  LINK_MESSAGE,
  LINK_PROMPT_GAP_MS,
  linkPromptAllowed,
  linkTarget,
  scriptedPage,
  STATIC_SANDBOX,
  wrapperDocument,
} from "./sandbox";

/** The `tfdoc:` URL of a staged wrapper (desktop app), released when the frame goes. */
function useStaged(wrapper: string, on: boolean): { url?: string; error?: string } {
  const [state, setState] = useState<{ for: string; url?: string; error?: string }>({ for: "" });
  useEffect(() => {
    if (!on) return;
    let live = true;
    let staged: string | undefined;
    stageDocument(wrapper).then(
      (url) => {
        staged = url;
        if (live) setState({ for: wrapper, url });
        else releaseDocument(url);
      },
      (e: unknown) => live && setState({ for: wrapper, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
      if (staged) releaseDocument(staged);
    };
  }, [wrapper, on]);
  return state.for === wrapper ? state : {};
}

/** The forms a page's prelude says it has (`{forms: [{name, id}]}`), bounded; else undefined. */
function readFormList(data: unknown): Array<{ name: string; id: string }> | undefined {
  if (!data || typeof data !== "object" || !(LINK_MESSAGE in data) || !("forms" in data) || !Array.isArray(data.forms)) return undefined;
  return data.forms.slice(0, 100).map((f: unknown) => {
    const r = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
    return { name: typeof r.name === "string" ? r.name.slice(0, 400) : "", id: typeof r.id === "string" ? r.id.slice(0, 400) : "" };
  });
}

/**
 * "Open this link in your browser?" for a link the page asked to open. Open arms as the form
 * sheet's Send does (`useArming`: a second after the dialog settled and after the last press in it)
 * and takes only a press that began after that, so a click in a rhythm the page asked for can't
 * open a link it made of what the user typed.
 */
function LinkPrompt({ url, onClose }: { url: string | null; onClose: () => void }) {
  const { root, armed, armedAt } = useArming(url !== null, url);
  const press = useRef<SendPress | null>(null);
  return (
    <Dialog open={url != null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title="Open this link in your browser?"
        description="The presented page asked to open it."
        icon={<ExternalLink />}
        width={480}
        // The focus stays out of the page: it may ask again only after the user clicks in it again.
        onCloseAutoFocus={(e) => e.preventDefault()}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<ExternalLink />}
              aria-disabled={!armed || undefined}
              data-armed={armed || undefined}
              className="transition-opacity duration-300"
              onPointerDown={(e) => {
                press.current = { kind: e.pointerType, at: e.timeStamp };
              }}
              onKeyDown={(e) => {
                if (!e.repeat && (e.key === "Enter" || e.key === " ")) press.current = { kind: "key", at: e.timeStamp };
              }}
              onClick={(e) => {
                if (!url || !promptClick(armedAt.current, press.current, e.detail === 0)) return;
                openLink(url);
                onClose();
              }}
            >
              Open
            </Button>
          </>
        }
      >
        <div ref={root}>
          <p className="rounded-md bg-bg-deep/70 px-3 py-2 font-mono text-[12px] break-all text-ink-2 shadow-[inset_0_0_0_1px_var(--color-line)]">{url}</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A presented HTML page in its sandbox (`sandbox.ts`): two nested frames under a policy that
 * allows no network. A link the user clicks in the page reaches the app as a message; an http(s)
 * link opens in the system browser after the user confirms it here ({@link LinkPrompt}). A form the
 * user submits in the page (`forms`: whose session's agent gets it) opens the confirm sheet
 * (`FormSheet`): from the prelude where scripts run, from the app's endpoint on Android, where they
 * don't. Both kinds of prompt only open while the user is using the page, never right after one
 * closed, and a form at most {@link FORM_RATE}`.max` times a minute. The forms answered are marked
 * in a strip above the page, outside it, where the page can't fake or hide the marks.
 */
export function SandboxFrame({ markup, title, forms }: { markup: string; title: string; forms?: FormTarget }) {
  // Android: no scripts at all (STATIC_SANDBOX); the frame needs no own policy then, so `srcdoc` serves.
  const scripts = !(isTauri() && isAndroid);
  const sandbox = scripts ? FRAME_SANDBOX : STATIC_SANDBOX;
  const agentName = useAgent(forms?.agentKey ?? "")?.name ?? "the agent";
  const sent = useSentForms(forms?.agentKey ?? "", forms?.document ?? "");
  // Android: the page is built once per document (building it again would reload the frame, its
  // scroll position and anything typed in its other forms), with a token of its own: a late
  // submission from a page this frame no longer shows answers to nobody. `labels`: its forms, in
  // the page's order.
  const [endpoint, setEndpoint] = useState<{ markup: string; token: string; page: string; labels: string[] } | null>(null);
  if (!scripts && endpoint?.markup !== markup) {
    const token = formToken();
    const page = androidPage(markup, token);
    const labels = forms ? Array.from(formShapes(new DOMParser().parseFromString(page, "text/html"), token).values(), (s) => formLabel(s.name, s.id, s.index)) : [];
    setEndpoint({ markup, token, page, labels });
  }
  const scripted = useMemo(() => (scripts ? scriptedPage(markup) : ""), [scripts, markup]);
  const page = scripts ? scripted : (endpoint?.page ?? "");
  const wrapperPolicy = scripts || !endpoint ? ARTIFACT_CSP : endpointWrapperPolicy(endpoint.token);
  const wrapper = useMemo(() => wrapperDocument(page, sandbox, wrapperPolicy), [page, sandbox, wrapperPolicy]);
  const served = servesDocuments();
  const staged = useStaged(wrapper, served);
  const frame = useRef<HTMLIFrameElement>(null);
  const [ask, setAsk] = useState<string | null>(null);
  const [submission, setSubmission] = useState<FormSubmission | null>(null);
  /** The page's forms as its prelude listed them (where scripts run): the marks' order, and whether it has any. */
  const [pageForms, setPageForms] = useState<Array<{ name: string; id: string }>>([]);
  const labels = scripts ? pageForms.map((f, i) => formLabel(f.name, f.id, i)) : (endpoint?.labels ?? []);
  // Answers older than the session's loaded rows, for a page that has forms.
  useOlderAnswers(labels.length > 0 ? forms : undefined);
  /** Link and form messages are ignored until then: a page that asks again as soon as a prompt closed. */
  const quietUntil = useRef(0);
  /** When the form sheet opened lately (the rate limit), and when the page was last told it submits too often. */
  const opened = useRef<number[]>([]);
  const warned = useRef(0);
  /** When the page last listed its forms (the same list again is heard 4 times a second at most). */
  const lastList = useRef(0);
  const close = () => {
    setAsk(null);
    quietUntil.current = Date.now() + LINK_PROMPT_GAP_MS;
  };
  const closeForm = () => {
    setSubmission(null);
    quietUntil.current = Date.now() + FORM_GAP_MS;
  };

  /** A submission from the page: the sheet opens when the gate lets it. */
  const offer = useEffectEvent((sub: FormSubmission, gate: { userActive?: boolean; frameFocused: boolean }) => {
    if (!forms || submission || ask) return;
    const now = Date.now();
    opened.current = opened.current.filter((t) => now - t < FORM_RATE.windowMs);
    const refused = formSubmitAllowed({ ...gate, now, quietUntil: quietUntil.current, recent: opened.current });
    if (refused === "rate" && now - warned.current > FORM_RATE.windowMs) {
      warned.current = now;
      toast({ title: "The page keeps sending its form", description: "TeleFlock ignores it for a minute.", status: "idle", duration: 4000 });
    }
    if (refused) return;
    opened.current.push(now);
    setSubmission(sub);
  });

  const onMessage = useEffectEvent((e: MessageEvent) => {
    const outer = frame.current?.contentWindow;
    // Only the page in this frame (the wrapper's one child) is listened to.
    if (!outer || e.source == null || (e.source !== outer && e.source !== outer.frames[0])) return;
    // A script can post these without a click. A click in the page activates this window and puts
    // the focus on its frame; typing anywhere else in the app activates the window only.
    const gate = { userActive: navigator.userActivation?.isActive, frameFocused: document.hasFocus() && document.activeElement === frame.current };
    const link = linkTarget(e.data);
    if (link) {
      if (!linkPromptAllowed({ ...gate, now: Date.now(), quietUntil: quietUntil.current }) || submission) return;
      if (!link.url) {
        toast({ title: "This link only works inside the page's own folder", description: link.href, status: "idle", duration: 4000 });
        quietUntil.current = Date.now() + LINK_PROMPT_GAP_MS;
        return;
      }
      const url = link.url;
      setAsk((cur) => cur ?? url);
      return;
    }
    if (!scripts || !forms) return;
    const list = readFormList(e.data);
    if (list) {
      const same = JSON.stringify(list) === JSON.stringify(pageForms);
      if (same && Date.now() - lastList.current < 250) return;
      lastList.current = Date.now();
      if (!same) setPageForms(list);
      return;
    }
    const sub = readFormMessage(e.data);
    if (sub) offer(sub, gate);
  });

  useEffect(() => {
    const listener = (e: MessageEvent) => onMessage(e);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);

  // Android: the page's forms submit to the app's endpoint; no script of the page ran, so a
  // submission is the user's own tap (the gate still keeps the quiet time and the rate). Only the
  // page this frame shows now (its token) is heard.
  const onEndpoint = useEffectEvent((hit: FormHit) => {
    if (!endpoint || hit.token !== endpoint.token) return;
    if (hit.query === undefined) {
      toast({ title: "This form is too large to send", description: "Shorten the longest answers, or send the rest in the composer.", status: "error" });
      return;
    }
    const shape = formShapes(new DOMParser().parseFromString(endpoint.page, "text/html"), endpoint.token).get(hit.index);
    if (shape) offer(readFormQuery(hit.query, shape), { userActive: undefined, frameFocused: true });
  });
  const listening = !scripts && forms !== undefined ? endpoint?.token : undefined;
  useEffect(() => (listening ? onFormSubmit(listening, (hit) => onEndpoint(hit)) : undefined), [listening]);

  const iframe = (props: { src?: string; srcDoc?: string }) => (
    <iframe
      ref={frame}
      title={title}
      sandbox={sandbox}
      referrerPolicy="no-referrer"
      allow=""
      className="block h-full w-full flex-1 border-0 bg-white"
      {...props}
    />
  );

  let body;
  if (!served) body = iframe({ srcDoc: wrapper });
  else if (staged.url) body = iframe({ src: staged.url });
  else if (staged.error) body = <EmptyState compact icon={<ShieldCheck />} title="Couldn't show the page" description={staged.error} />;
  else body = <Skeleton className="m-4 h-40 rounded-lg" />;

  // The forms answered, in the page's order (any others after, oldest first), marked outside the page.
  const place = (label: string) => {
    const i = labels.indexOf(label);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  const marks = forms ? [...sent].sort(([a, x], [b, y]) => place(a) - place(b) || x.at - y.at).map(([label, s]) => sentMark(s, agentName, label)) : [];
  return (
    <>
      {(marks.length > 0 || !scripts) && (
        <div data-form-strip className="shrink-0 border-b border-line bg-ink/[0.04] px-4 py-1.5 text-2xs font-semibold text-mute">
          {marks.map((m) => (
            <p key={m} data-form-mark className="flex min-w-0 items-start gap-1.5 text-done [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0">
              <Check aria-hidden />
              <span className="min-w-0 [overflow-wrap:anywhere]">{m}</span>
            </p>
          ))}
          {!scripts && <p>The page's scripts don't run on Android (charts or tables a script draws stay empty). Open it on the desktop app to see it all.</p>}
        </div>
      )}
      {body}
      <LinkPrompt url={ask} onClose={close} />
      {forms && <FormSheet target={forms} submission={submission} onClose={closeForm} />}
    </>
  );
}
