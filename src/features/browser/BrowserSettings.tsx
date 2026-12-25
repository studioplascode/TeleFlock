import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { core, useBrowser } from "@/core";
import type { BrowserClearWhat, BrowserConfig, BrowserMicrosoftSignIn, BrowserStatus } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { Button, cn, Select, Spinner, Switch } from "@/design";
import { RecordingsSection } from "@/features/recording/RecordingsSettings";
import { CommitInput, More, Row, Section, SettingRow } from "@/features/settings/parts";
import { browserCall, cancelInstall, chooseOwnBrowser, clearBrowsingDataConfirmed, installEngine, ownBrowserLabel, revealProfile, startBrowser, stopBrowser } from "./actions";

type ConfigPatch = Partial<Pick<BrowserConfig, "enginePath" | "headed" | "cap" | "shareTabs">> & { microsoftSignIn?: boolean };

const AUTO = "__auto";
const OTHER = "__other";
const CAPS = Array.from({ length: 16 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));

/**
 * The saved browser config. `configSet` replaces it (absent fields reset), so `save` always sends
 * every field with the one change merged in. Not pushed by events: refetched on mount, when a
 * download ends, when the running engine changes and when a start finds an engine blocked (the
 * engines' marks, a switch to TeleFlock's own browser).
 */
function useBrowserConfig(status: BrowserStatus) {
  const [config, setConfig] = useState<BrowserConfig | null>(null);
  const latest = useRef<BrowserConfig | null>(null);
  const seq = useRef(0);
  const installing = !!status.install && !status.install.error;
  const enginePath = status.engine?.path;
  const blockedAt = status.blocked?.at;

  const apply = useCallback((c: BrowserConfig) => {
    latest.current = c;
    setConfig(c);
  }, []);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const c = await core.app("browser.config", {});
      if (mine === seq.current) apply(c);
    } catch {
      // Keep what is shown; the next trigger asks again.
    }
  }, [apply]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `installing` / `enginePath` / `blockedAt` are the refetch triggers.
  useEffect(() => {
    void refresh();
  }, [refresh, installing, enginePath, blockedAt]);

  const save = useCallback(
    async (patch: ConfigPatch): Promise<boolean> => {
      const cur = latest.current;
      if (!cur) return false;
      const next = { enginePath: cur.enginePath, headed: cur.headed, cap: cur.cap, shareTabs: cur.shareTabs, microsoftSignIn: cur.microsoftSignIn?.on ?? false, ...patch };
      const saved = await browserCall(
        "browser.configSet",
        { enginePath: next.enginePath, headed: next.headed, cap: next.cap, shareTabs: next.shareTabs, microsoftSignIn: next.microsoftSignIn },
        "Couldn't save the browser settings",
      );
      if (!saved) return false;
      seq.current++;
      apply(saved);
      return true;
    },
    [apply],
  );

  return { config, save };
}

/** Settings → Browser (computers): the TeleFlock Browser, what agents may use of it, its recordings, then its engine and data. */
export function BrowserPage() {
  const status = useBrowser();
  if (status) return <BrowserSections status={status} />;
  return (
    <Section>
      <SettingRow id="teleflockBrowser" about="This TeleFlock is too old for it: the browser came with 0.9.0. Update the app to use it." />
    </Section>
  );
}

function BrowserSections({ status }: { status: BrowserStatus }) {
  const { config, save } = useBrowserConfig(status);
  return (
    <>
      <Section>
        <StateRow status={status} headedByDefault={config?.headed ?? false} />
        {config && (
          <SettingRow id="browserWindow">
            <Switch label="Open in its own window" checked={config.headed} onCheckedChange={(headed) => void save({ headed })} />
          </SettingRow>
        )}
      </Section>
      {config && (
        <Section title="Agents in your browser" about="Only the ones you let in.">
          <SettingRow id="browserTabs" help={<p>They also have the tabs they open and the ones you lend them. To keep a tab on its page, lock it for agents in the browser's toolbar.</p>}>
            <Switch label="Agents can use your tabs" checked={config.shareTabs} onCheckedChange={(shareTabs) => void save({ shareTabs })} />
          </SettingRow>
          <SettingRow id="browserAgents" htmlFor="tf-browser-cap">
            <Select id="tf-browser-cap" className="w-24" value={String(config.cap)} onValueChange={(v) => void save({ cap: Number(v) })} options={CAPS} />
          </SettingRow>
        </Section>
      )}
      <RecordingsSection />
      {/* Without a browser to run, or with a blocked one, choosing it is what the page is for. */}
      <More settings={["browserEngine", "browserDownload", "browserProfile", "browserDownloads", "browserClear"]} start={!status.engine || !!status.blocked}>
        {config && (
          <>
            <EngineRow status={status} config={config} save={save} />
            <DownloadRow status={status} config={config} />
          </>
        )}
        <SettingRow id="browserProfile" about={<Path path={status.profileDir} />} help={<p>Cookies, logins and history live here.</p>}>
          <Button size="sm" onClick={() => void revealProfile()}>
            Show in folder
          </Button>
        </SettingRow>
        {status.downloadDir && <SettingRow id="browserDownloads" about={<Path path={status.downloadDir} />} help={<p>Where files downloaded in the browser go.</p>} />}
        {config?.microsoftSignIn && <MicrosoftSignInRow state={config.microsoftSignIn} save={save} />}
        <ClearRow />
      </More>
    </>
  );
}

function Path({ path }: { path: string }) {
  return (
    <span className="block truncate font-mono text-2xs" title={path}>
      {path}
    </span>
  );
}

/** Why Microsoft sign-in is not the user's choice right now, said under the row. */
function microsoftSignInNote({ active, decidedBy, unavailable }: BrowserMicrosoftSignIn): string | null {
  if (unavailable === "edge") return "Not used with Microsoft Edge: Edge has its own sign-in with your Windows account, in Edge's settings.";
  if (unavailable === "browser") return "Not available in this browser: Google Chrome, Chromium and TeleFlock's own browser have it.";
  if (decidedBy === "organization") return active ? "Turned on by your organization." : "Turned off by your organization.";
  if (decidedBy === "profile") return `Turned ${active ? "on" : "off"} in the browser's own settings, not by TeleFlock, so TeleFlock leaves it ${active ? "on" : "off"}.`;
  return null;
}

/**
 * Windows: the browser signs in to Microsoft's sites with the Windows account (off until turned on).
 * The organization's policy goes first, and a browser without Chrome's integration can't use it: the
 * switch then shows what applies and can't be changed.
 */
function MicrosoftSignInRow({ state, save }: { state: BrowserMicrosoftSignIn; save: (p: ConfigPatch) => Promise<boolean> }) {
  const note = microsoftSignInNote(state);
  const fixed = state.decidedBy === "organization" || !!state.unavailable;
  return (
    <SettingRow
      id="browserMicrosoft"
      about={note ?? undefined}
      help={<p>Microsoft's sites then use the account you use on Windows. Agents you let use the browser are signed in to them as you, without asking. Applies the next time the browser starts.</p>}
    >
      <Switch label="Sign in to Microsoft with your Windows account" checked={fixed ? state.active : state.on} disabled={fixed} onCheckedChange={(on) => void save({ microsoftSignIn: on })} />
    </SettingRow>
  );
}

function StateRow({ status, headedByDefault }: { status: BrowserStatus; headedByDefault: boolean }) {
  const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
  };
  const { state, engine, blocked } = status;
  // The organization's policy blocked the engine at the last start: what is left (the core's message).
  const block = blocked && (state === "error" || (state === "running" && blocked.fallback === "switched")) ? blocked : undefined;
  const installing = !!status.install && !status.install.error;
  const engineText = engine ? `${engine.builtin ? "TeleFlock's own, Chrome for Testing" : engine.name}${engine.version ? ` ${engine.version}` : ""}` : undefined;
  const now =
    state === "off"
      ? (engineText ?? "No browser found yet: pick or download one below.")
      : state === "starting"
        ? "Starting…"
        : state === "running"
          ? `Running${status.headed ? " in its own window" : ""}${engineText ? `: ${engineText}` : ""}`
          : `Stopped${status.message ? `: ${status.message}` : ""}`;
  const about = block ? (
    <>
      {state === "running" && <span className="block">{now}</span>}
      <span className="block">
        <b className="text-ink-2">Blocked by your organization.</b> {status.message}
      </span>
    </>
  ) : (
    now
  );
  return (
    <SettingRow id="teleflockBrowser" about={about} help={<p>Your own browser inside TeleFlock, signed in as you. It keeps its tabs and logins between restarts. Agents use it only when you let them.</p>}>
      {state === "starting" && <Spinner size={16} label="Starting" />}
      {state === "off" && (
        <>
          <Button variant="primary" size="sm" loading={busy} onClick={() => void run(() => startBrowser())}>
            Start
          </Button>
          {!headedByDefault && (
            <Button size="sm" disabled={busy} onClick={() => void run(() => startBrowser(true))}>
              Start in its own window
            </Button>
          )}
        </>
      )}
      {(state === "running" || state === "starting") && (
        <Button size="sm" loading={busy} onClick={() => void run(stopBrowser)}>
          Stop
        </Button>
      )}
      {state === "error" && block?.fallback === "offer" && !installing && (
        <Button variant="primary" size="sm" loading={busy} onClick={() => void run(chooseOwnBrowser)}>
          {ownBrowserLabel(block.download)}
        </Button>
      )}
      {state === "error" && block?.fallback !== "offer" && (
        <Button variant="primary" size="sm" loading={busy} onClick={() => void run(() => startBrowser())}>
          Start it again
        </Button>
      )}
    </SettingRow>
  );
}

function EngineRow({ status, config, save }: { status: BrowserStatus; config: BrowserConfig; save: (p: ConfigPatch) => Promise<boolean> }) {
  const { engines, enginePath } = config;
  const known = enginePath != null && engines.some((e) => e.path === enginePath);
  const [other, setOther] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const custom = enginePath != null && !known;
  const picked = other || custom ? OTHER : enginePath == null ? AUTO : enginePath;
  // As the core's Automatic picks: the first one found that the organization's policy didn't block.
  const first = engines.find((e) => !e.blocked) ?? engines[0];
  const effective = enginePath ?? first?.path;
  const effectiveBlocked = engines.some((e) => e.path === effective && e.blocked) || (status.engine?.path === effective && status.engine?.blocked === true);
  const someBlocked = engines.some((e) => e.blocked);

  const options = [
    {
      value: AUTO,
      label: first ? `Automatic (${first.builtin ? "TeleFlock's browser" : first.name})` : "Automatic",
      hint: first ? (someBlocked ? "The first one found that isn't blocked" : "The first one found") : "No engine found",
    },
    ...engines.map((e) => ({
      value: e.path,
      label: e.builtin ? "TeleFlock's browser" : e.name,
      hint: e.blocked ? "Blocked by your organization" : e.builtin ? `Chrome for Testing${e.version ? ` ${e.version}` : ""}` : (e.version ?? e.path),
    })),
    { value: OTHER, label: "Other program…", hint: "Any Chromium-based browser" },
  ];

  const choose = async (v: string) => {
    if (v === OTHER) {
      setOther(true);
      return;
    }
    setOther(false);
    await save({ enginePath: v === AUTO ? undefined : v });
  };

  const commitPath = async (v: string) => {
    const path = v.trim();
    if (!(await save({ enginePath: path || undefined })) && path) return;
    if (!path) setOther(false);
  };

  const differs = status.state === "running" && effective != null && status.engine?.path !== effective;
  const restart = async () => {
    setRestarting(true);
    try {
      if (await stopBrowser()) await startBrowser(status.headed);
    } finally {
      setRestarting(false);
    }
  };

  return (
    <>
      <SettingRow
        id="browserEngine"
        htmlFor="tf-browser-engine"
        wide
        about={
          differs ? (
            "Used once the browser restarts."
          ) : effectiveBlocked ? (
            "Your organization blocked remote control of it when it last started; starting it tries again."
          ) : effective ? (
            <Path path={effective} />
          ) : (
            "None found on this computer: download TeleFlock's own below, or pick another program."
          )
        }
        help={<p>Any browser built on Chromium works. A change applies the next time the browser starts.</p>}
      >
        {differs && (
          <Button size="sm" loading={restarting} onClick={() => void restart()}>
            Restart now
          </Button>
        )}
        <Select id="tf-browser-engine" className="w-60" value={picked} onValueChange={(v) => void choose(v)} options={options} />
      </SettingRow>
      {picked === OTHER && (
        <Row label="Program path" htmlFor="tf-browser-engine-path" about="The full path of a Chromium-based browser." wide>
          <CommitInput id="tf-browser-engine-path" className="w-80 font-mono" value={custom ? (enginePath ?? "") : ""} placeholder="/usr/bin/chromium" onCommit={(v) => void commitPath(v)} />
        </Row>
      )}
    </>
  );
}

function DownloadRow({ status, config }: { status: BrowserStatus; config: BrowserConfig }) {
  const { download } = config;
  const install = status.install;
  const [starting, setStarting] = useState(false);
  const download_ = async () => {
    setStarting(true);
    try {
      await installEngine();
    } finally {
      setStarting(false);
    }
  };

  if (!download.available) return <SettingRow id="browserDownload" about="There is none for this computer: pick an installed browser above." />;
  if (install && !install.error) {
    const pct = install.progress == null ? null : Math.max(0, Math.min(100, Math.round(install.progress)));
    return (
      <SettingRow
        id="browserDownload"
        about="Downloading…"
        below={
          <span className="flex items-center gap-2 text-xs text-mute">
            <span role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} className="h-1.5 flex-1 overflow-hidden rounded-full bg-tile-4">
              <span className={cn("block h-full rounded-full bg-omp transition-[width] duration-300", pct == null && "w-1/4 animate-pulse")} style={pct == null ? undefined : { width: `${pct}%` }} />
            </span>
            <span className="w-9 shrink-0 text-right tabular-nums">{pct == null ? "" : `${pct}%`}</span>
          </span>
        }
      >
        <Spinner size={16} label="Downloading" />
        <Button size="sm" variant="ghost" icon={<X />} onClick={() => void cancelInstall()}>
          Cancel
        </Button>
      </SettingRow>
    );
  }
  if (install?.error) {
    return (
      <SettingRow id="browserDownload" about={`The download failed: ${install.error}`}>
        <Button size="sm" loading={starting} onClick={() => void download_()}>
          Retry
        </Button>
      </SettingRow>
    );
  }
  if (download.installed) return <SettingRow id="browserDownload" about={`Downloaded: Chrome for Testing ${download.version}, in the list above.`} />;
  return (
    <SettingRow
      id="browserDownload"
      help={
        <p>
          Chrome for Testing {download.version}, a browser made for automation that TeleFlock keeps: for when your organization blocks remote control of yours, or you have none. {download.size != null ? formatBytes(download.size) : "About 200 MB"}; it
          appears in the list above once downloaded.
        </p>
      }
    >
      <Button size="sm" loading={starting} onClick={() => void download_()}>
        Download
      </Button>
    </SettingRow>
  );
}

function ClearRow() {
  const [busy, setBusy] = useState<BrowserClearWhat | null>(null);
  const clear = async (what: BrowserClearWhat) => {
    setBusy(what);
    try {
      await clearBrowsingDataConfirmed(what);
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingRow id="browserClear" help={<p>The cache is only cached files: logins stay. Everything removes logins, history, site data and settings.</p>} wide>
      <Button size="sm" loading={busy === "cookies"} disabled={busy != null} onClick={() => void clear("cookies")}>
        Cookies
      </Button>
      <Button size="sm" loading={busy === "cache"} disabled={busy != null} onClick={() => void clear("cache")}>
        Cache
      </Button>
      <Button variant="danger" size="sm" loading={busy === "everything"} disabled={busy != null} onClick={() => void clear("everything")}>
        Everything
      </Button>
    </SettingRow>
  );
}
