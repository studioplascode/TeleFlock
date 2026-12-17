import { ChevronDown, ExternalLink, KeyRound, LogIn, LogOut, Network, X } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { Button, cn, Input, Spinner, StatusOrb, toast, useNow } from "@/design";
import { core } from "@/core";
import type { TailnetSignInParams, TailnetStatus } from "@/core/gen";
import { useAppInfo } from "@/features/hosts/appInfo";
import { openExternal } from "@/features/hosts/ConnStatusCard";
import { ConfirmDialog } from "@/features/hosts/HerdrControls";
import { bringIntoView } from "@/features/refusal/focus";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { Row, Section } from "./parts";
import { applyTailnet, startTailnet, useTailnet } from "./tailnet";
import { cleanAuthKey, sentence, TAILSCALE_MACHINES, tailnetView } from "./tailnetText";

const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

const KEY_HELP =
  "Create one under Settings → Keys in the Tailscale admin console. An untagged key signs this device in as you. A tagged key makes it act as its tags, which need their own Tailscale SSH rule. With an ephemeral key, the device is removed 30 to 60 minutes after TeleFlock stops using it, and you sign in again. TeleFlock uses the key once and doesn't keep it.";

/** A failed call, said in a toast. */
function failed(what: string) {
  return (err: unknown) => {
    haptic("warning");
    toast({ title: `${what}: ${errorMessage(err)}`, description: errorHint(err), status: "error" });
  };
}

/**
 * Settings → Tailscale (`capabilities.tailnet`, the Android app): Tailscale inside TeleFlock, which hosts connect
 * through instead of the device's network. Sign in in the browser or with an auth key, the device's name on the
 * tailnet, a Headscale control server, and Sign out. A host whose connection needs it opens this card.
 */
export function TailnetSettings({ index }: { index: number }) {
  const info = useAppInfo();
  const on = info?.capabilities.tailnet === true;
  const status = useTailnet((s) => s.status);
  const problem = useTailnet((s) => s.problem);
  const focus = useTailnet((s) => s.focus);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (on) startTailnet();
  }, [on]);
  // The card is there once `app.info` says the app core has the node.
  useEffect(() => {
    if (!focus || !card.current) return;
    bringIntoView(card.current);
    useTailnet.setState({ focus: false });
  }, [focus, on]);
  if (!on) return null;
  return (
    <div id="settings-tailscale" ref={card} className="scroll-mt-4 max-md:scroll-mt-16">
      <Section
        index={index}
        icon={<Network />}
        title="Tailscale"
        description="Your hosts connect through Tailscale inside TeleFlock: no VPN, no Tailscale app needed. It runs only while TeleFlock is open, or while it keeps you posted."
      >
        {status ? (
          <TailnetRows status={status} />
        ) : (
          <Row label={problem ? "Couldn't read Tailscale in TeleFlock" : "Reading Tailscale in TeleFlock…"} description={problem ?? undefined}>
            {!problem && <Spinner size={16} />}
          </Row>
        )}
      </Section>
    </div>
  );
}

function TailnetRows({ status }: { status: TailnetStatus }) {
  const now = useNow(60_000);
  /** A `tailnet.signIn` of this page that hasn't answered yet. */
  const [pending, setPending] = useState<"browser" | "key" | null>(null);
  const [acting, setActing] = useState<"cancel" | "signOut" | null>(null);
  const [name, setName] = useState(status.deviceName);
  const [controlUrl, setControlUrl] = useState(status.controlUrl ?? "");
  const [keyOpen, setKeyOpen] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  // Open when a control server other than Tailscale's is saved: signing in goes there.
  const [advanced, setAdvanced] = useState(() => !!status.controlUrl);
  const [confirming, setConfirming] = useState(false);
  /** The auth key stays in its field (never in state) and leaves it with the call's answer. */
  const keyField = useRef<HTMLInputElement>(null);
  /** Open the sign-in page as soon as the core has it: this page asked for a sign-in in the browser. */
  const wantPage = useRef(false);
  /** A sign-in of this page is under way: say so when it lands (back from the browser, or with the key). */
  const flow = useRef(false);
  const { state, authUrl, deviceName } = status;
  const view = tailnetView(status, { now, pending, date });

  // The saved values (the core cleans the name up: "Pixel 9" is saved as `pixel-9`).
  useEffect(() => setName(deviceName), [deviceName]);
  useEffect(() => setControlUrl(status.controlUrl ?? ""), [status.controlUrl]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of state or sign-in page is the trigger; the tailnet's name is read with it.
  useEffect(() => {
    if (state === "needsLogin" && authUrl && wantPage.current) {
      wantPage.current = false;
      openExternal(authUrl);
    }
    if (state === "running" || state === "needsApproval") {
      wantPage.current = false;
      if (flow.current) {
        flow.current = false;
        haptic("success");
        toast(
          state === "needsApproval"
            ? { title: "Signed in, waiting for approval", description: `An admin of ${status.tailnet ?? "the tailnet"} approves ${deviceName} in the Tailscale admin console.`, status: "needs-you", duration: 8000 }
            : { title: `Connected to ${status.tailnet ?? "your tailnet"}`, description: "Your hosts connect through Tailscale in TeleFlock now.", status: "done" },
        );
      }
    } else if (state === "signedOut" || state === "error" || state === "unavailable") {
      wantPage.current = false;
      flow.current = false;
    }
  }, [state, authUrl]);

  /** Name and control server as the user left them; the control server only when changed (absent keeps the saved one). */
  const params = (): TailnetSignInParams => {
    const p: TailnetSignInParams = {};
    const n = name.trim();
    if (n) p.deviceName = n;
    const url = controlUrl.trim();
    if (url !== (status.controlUrl ?? "")) p.controlUrl = url;
    return p;
  };

  const signIn = () => {
    haptic("select");
    wantPage.current = true;
    flow.current = true;
    setPending("browser");
    core
      .app("tailnet.signIn", params())
      .then(
        (s) => {
          applyTailnet(s);
          if (wantPage.current && s.state === "needsLogin" && s.authUrl) {
            wantPage.current = false;
            openExternal(s.authUrl);
          }
        },
        (err: unknown) => {
          wantPage.current = false;
          flow.current = false;
          failed("Couldn't sign in")(err);
        },
      )
      .finally(() => setPending(null));
  };

  const signInWithKey = () => {
    const authKey = cleanAuthKey(keyField.current?.value ?? "");
    if (!authKey) return;
    haptic("select");
    flow.current = true;
    setPending("key");
    core
      .app("tailnet.signIn", { ...params(), authKey })
      .then(
        (s) => {
          applyTailnet(s);
          setKeyOpen(false);
        },
        (err: unknown) => {
          flow.current = false;
          haptic("warning");
          toast({ title: sentence(errorMessage(err)), description: errorHint(err), status: "error" });
        },
      )
      .finally(() => {
        if (keyField.current) keyField.current.value = "";
        setHasKey(false);
        setPending(null);
      });
  };

  const signOut = (cancelling: boolean) => {
    haptic("tick");
    wantPage.current = false;
    flow.current = false;
    setActing(cancelling ? "cancel" : "signOut");
    core
      .app("tailnet.signOut", {})
      .then(
        (s) => {
          applyTailnet(s);
          if (!cancelling) toast({ title: "Signed out of Tailscale", description: "Your hosts connect over this device's own network again." });
        },
        failed(cancelling ? "Couldn't cancel" : "Couldn't sign out"),
      )
      .finally(() => setActing(null));
  };

  const saveName = () => {
    const n = name.trim();
    if (!n || n === deviceName) {
      setName(deviceName);
      return;
    }
    core.app("tailnet.setDeviceName", { deviceName: n }).then(
      (s) => {
        applyTailnet(s);
        setName(s.deviceName);
      },
      (err: unknown) => {
        setName(deviceName);
        failed("Couldn't rename this device")(err);
      },
    );
  };

  let actions: ReactNode = null;
  if (view.mode === "signedOut" || view.mode === "expired") {
    actions = (
      <Button size="sm" variant="primary" icon={<LogIn />} onClick={signIn}>
        {view.mode === "expired" ? "Sign in again" : "Sign in with Tailscale"}
      </Button>
    );
  } else if (view.mode === "signingIn") {
    actions = (
      <>
        <Button size="sm" variant="secondary" icon={<ExternalLink />} disabled={!authUrl} onClick={() => authUrl && openExternal(authUrl)}>
          Open sign-in page
        </Button>
        <Button size="sm" variant="ghost" icon={<X />} loading={acting === "cancel"} onClick={() => signOut(true)}>
          Cancel
        </Button>
      </>
    );
  } else if (view.mode === "working" || state === "starting") {
    actions = <Spinner size={16} label={view.title} />;
  } else if (state === "needsApproval" && !status.controlUrl) {
    actions = (
      <Button size="sm" variant="secondary" icon={<ExternalLink />} onClick={() => openExternal(TAILSCALE_MACHINES)}>
        Admin console
      </Button>
    );
  }

  const canSignIn = view.mode === "signedOut" || view.mode === "expired";
  const registered = view.mode === "signedIn" || view.mode === "expired";
  return (
    <>
      <Row
        label={view.title}
        lead={<StatusOrb status={view.tone} size={8} label={null} />}
        description={
          <>
            {view.address && (
              <span className="block font-mono text-ink-2">
                {view.address.map((part, i) => (
                  <Fragment key={part}>
                    {i > 0 && " · "}
                    {/* Whole on a line of its own rather than broken at a hyphen; broken only when longer than a line. */}
                    <span className="inline-block max-w-full break-all">{part}</span>
                  </Fragment>
                ))}
              </span>
            )}
            {view.lines.map((line) => (
              <span key={line} className="block">
                {line}
              </span>
            ))}
          </>
        }
      >
        {actions}
      </Row>

      {canSignIn && (
        <div className="py-3 last:pb-1 max-md:py-2.5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 max-md:gap-x-3">
            <div className="min-w-0 flex-1 basis-56 max-md:basis-48">
              <div className="text-sm font-bold text-ink">Use an auth key</div>
              <div className="text-xs text-mute">Signs in without the browser, as you or as tags.</div>
            </div>
            <Button size="sm" variant="secondary" icon={<KeyRound />} aria-expanded={keyOpen} onClick={() => setKeyOpen((o) => !o)}>
              {keyOpen ? "Hide" : "Use a key"}
            </Button>
          </div>
          {keyOpen && (
            <div className="mt-2.5 flex flex-col gap-2">
              <p id="tf-tailnet-key-help" className="text-xs text-mute">
                {KEY_HELP}
              </p>
              <div className="flex items-center gap-2">
                <Input
                  ref={keyField}
                  type="password"
                  aria-label="Tailscale auth key"
                  aria-describedby="tf-tailnet-key-help"
                  placeholder="tskey-auth-…"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  boxClassName="min-w-0 flex-1"
                  className="font-mono"
                  disabled={pending !== null}
                  onChange={(e) => setHasKey(e.target.value.trim() !== "")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") signInWithKey();
                  }}
                />
                <Button variant="primary" loading={pending === "key"} disabled={!hasKey || pending !== null} onClick={signInWithKey}>
                  Sign in
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {(canSignIn || registered) && (
        <Row
          label="Device name"
          htmlFor="tf-tailnet-name"
          wide
          description={registered ? "How this device shows on your tailnet; its MagicDNS name follows. Renaming reconnects it." : "How this device shows on your tailnet; its MagicDNS name follows."}
        >
          <Input
            id="tf-tailnet-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            boxClassName="w-56"
            className="font-mono"
          />
        </Row>
      )}

      {canSignIn && (
        <div className="py-3 last:pb-1 max-md:py-2.5">
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-sm text-left text-sm font-bold text-ink-2 focus-ring max-md:min-h-10"
            aria-expanded={advanced}
            onClick={() => setAdvanced((o) => !o)}
          >
            Advanced
            <ChevronDown className={cn("ml-auto size-4 text-mute transition-transform", advanced && "rotate-180")} />
          </button>
          {advanced && (
            <div className="mt-2 flex flex-col gap-1.5">
              <label htmlFor="tf-tailnet-control" className="text-sm font-bold text-ink">
                Control server
              </label>
              <p className="text-xs text-mute">For Headscale or another Tailscale control server. Empty: Tailscale's own. Used when you sign in.</p>
              <Input
                id="tf-tailnet-control"
                value={controlUrl}
                onChange={(e) => setControlUrl(e.target.value)}
                placeholder="https://headscale.example.com"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono"
              />
            </div>
          )}
        </div>
      )}

      {registered && (
        <Row label="Sign out" description="Logs this device out of the tailnet. Your hosts connect over this device's own network again.">
          <Button size="sm" variant="danger" icon={<LogOut />} loading={acting === "signOut"} onClick={() => setConfirming(true)}>
            Sign out
          </Button>
        </Row>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Sign out of Tailscale?"
        body={`TeleFlock logs ${deviceName} out of ${status.tailnet ?? "your tailnet"}. It stays listed in the Tailscale admin console until you remove it there. Your hosts then connect over this device's own network, for example through the Tailscale app.`}
        confirm="Sign out"
        danger
        onConfirm={() => signOut(false)}
      />
    </>
  );
}
