import { ArrowUpCircle, ChevronLeft, CloudSync, Monitor, Server, Smartphone, WifiOff } from "lucide-react";
import { motion } from "motion/react";
import { type ComponentType, type ReactNode, useRef } from "react";
import { navigate, type SettingsPage, useHosts } from "@/core";
import { Button, cn, isAndroid, PageHeader, Spinner, spring, useIsMobile, useMinWidth } from "@/design";
import { DictationPage } from "@/features/dictation/DictationSettings";
import { BrowserPage } from "@/features/browser/BrowserSettings";
import { andList } from "@/features/cleanup/idleShells";
import { connAction } from "@/features/hosts/ConnStatusCard";
import { AlertsPage } from "@/features/notify/HostAlerts";
import { PrFeedbackPage } from "@/features/prFeedback/PrFeedbackSettings";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { PageScroll } from "@/features/shell/PageScroll";
import { hostdProgress, PHASE_TEXT, phaseBusy } from "@/features/shell/status";
import { AgentsPage } from "./AgentsPage";
import { AppearancePage } from "./Appearance";
import { PAGES, SETTING_IDS, SETTINGS, worded } from "./catalog";
import { CleanupPage } from "./CleanupPage";
import { ConnectionsPage } from "./ConnectionsPage";
import { useSettingsDevice } from "./device";
import { HostScope, hostHas, useHostScope, useSettingsHost } from "./host";
import { NewAgentsPage } from "./NewAgentsPage";
import { NotificationsPage } from "./NotificationsPage";
import { OpenRow, pageReach, Section } from "./parts";
import { HostPicker, SettingsIndex, useDeviceScope, useGroupName } from "./SettingsIndex";
import { ShortcutsPage } from "./ShortcutsPage";
import { SettingsSyncRows, useSettingsSync } from "./sync";
import { UpdatesPage } from "./UpdatesPage";

/** What is on each page. Only the open one is mounted. */
const CONTENT: Record<SettingsPage, ComponentType> = {
  sync: SettingsSyncRows,
  appearance: AppearancePage,
  notifications: NotificationsPage,
  "new-agents": NewAgentsPage,
  dictation: DictationPage,
  browser: BrowserPage,
  shortcuts: ShortcutsPage,
  connections: ConnectionsPage,
  updates: UpdatesPage,
  agents: AgentsPage,
  "pull-requests": PrFeedbackPage,
  alerts: AlertsPage,
  cleanup: CleanupPage,
  omp: OmpPage,
};

/** omp's own pages of the host shown. */
function OmpPage() {
  return (
    <Section>
      <OpenRow id="ompSettings" />
      <OpenRow id="ompMcp" />
      <OpenRow id="ompPlugins" />
      <OpenRow id="ompRules" />
      <OpenRow id="ompAccounts" />
    </Section>
  );
}

/**
 * Settings (`#/settings/<page>`): this device's pages, then the pages of one host (`host.ts`). A desktop shows the
 * search and the pages in a column beside the open one; a phone, and a window too narrow for both, one screen each.
 */
export function SettingsView({ page }: { page?: SettingsPage }) {
  const mobile = useIsMobile();
  const device = useSettingsDevice();
  // A page this device doesn't have (a computer's, on a phone) is the list.
  const open = page && (PAGES[page].on?.(device) ?? true) ? page : undefined;
  if (!mobile) return <Columns page={open} />;
  return (
    <div className="flex min-h-full flex-col">
      <MobileHeader title={open ? PAGES[open].label : "Settings"} back />
      <div className="px-3 pt-1 pb-6">{open ? <Page page={open} narrow /> : <SettingsIndex roomy />}</div>
    </div>
  );
}

function Columns({ page }: { page?: SettingsPage }) {
  const box = useRef<HTMLDivElement>(null);
  const wide = useMinWidth(box, 640);
  const shown = page ?? (wide ? "appearance" : undefined);
  const id = `settings:${shown ?? "list"}`;
  return (
    <div ref={box} className="flex h-full min-h-0">
      {wide && (
        <aside className="h-full w-60 shrink-0 border-r border-line">
          <SettingsIndex current={shown} roomy={false} />
        </aside>
      )}
      <PageScroll key={id} page={id}>
        <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={spring.smooth} className={cn("mx-auto w-full max-w-[780px]", wide ? "px-8 pt-7 pb-14" : "px-5 pt-5 pb-10")}>
          {!wide && shown && (
            <Button size="sm" variant="ghost" icon={<ChevronLeft />} className="mb-3 -ml-2" onClick={() => navigate({ name: "settings" })}>
              All settings
            </Button>
          )}
          {shown ? <Page page={shown} narrow={!wide} /> : <SettingsIndex roomy />}
        </motion.div>
      </PageScroll>
    </div>
  );
}

/** One page: whose settings these are, then its rows. `narrow`: the list isn't beside it, so the host is picked here. */
function Page({ page, narrow }: { page: SettingsPage; narrow: boolean }) {
  const mobile = useIsMobile();
  const host = useSettingsHost();
  const group = useGroupName()(PAGES[page].group);
  const Content = CONTENT[page];
  const ofHost = PAGES[page].group === "host";
  const body = (
    <div data-settings-page className="flex min-w-0 flex-col gap-6 max-md:gap-5">
      {!mobile && <PageHeader kicker={group} title={PAGES[page].label} description={<Scope page={page} />} />}
      {mobile && <Scope page={page} />}
      {ofHost && narrow && <HostPicker className="w-full text-sm font-bold text-ink-2" />}
      {ofHost && <HostNotice page={page} />}
      {/* Another host's rows start afresh: nothing picked, half-typed or open on the last one carries over. */}
      <Content key={ofHost ? host?.id : undefined} />
    </div>
  );
  if (!ofHost) return body;
  return host ? <HostScope value={host}>{body}</HostScope> : null;
}

/** Whose settings a page shows and where they are kept, in words. */
function Scope({ page }: { page: SettingsPage }) {
  const host = useSettingsHost();
  const synced = useSettingsSync((s) => (page === "sync" ? s.on : pageReach(page, s) !== null));
  const deviceScope = useDeviceScope(page === "sync" ? undefined : page);
  const [icon, text] =
    PAGES[page].group === "host"
      ? [<Server key="host" />, `Saved on ${host?.name ?? "the host"} for all devices and agents`]
      : [synced ? <CloudSync key="sync" /> : isAndroid ? <Smartphone key="phone" /> : <Monitor key="computer" />, deviceScope];
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 self-start rounded-full bg-ink/6 py-1 pr-3 pl-2.5 text-xs font-bold text-ink-2 shadow-hairline [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-accent-hi">
      {icon}
      <span className="min-w-0">{text}</span>
    </span>
  );
}

/** Said once for the whole page: the host isn't connected, or its TeleFlock is too old for some of it. */
function HostNotice({ page }: { page: SettingsPage }) {
  const host = useHostScope();
  const status = useHosts((h) => h.status[host.id]);
  // Its links lead to pages that say it themselves.
  if (page === "omp") return null;
  if (!host.online) {
    const phase = status?.phase ?? "idle";
    const action = connAction(status, host.id);
    const said = `${host.name} ${PHASE_TEXT[phase]}`;
    return (
      <Notice
        icon={phaseBusy(phase) ? <Spinner size={16} /> : <WifiOff />}
        action={
          action && (
            <Button size="sm" variant="secondary" onClick={action.run}>
              {action.label}
            </Button>
          )
        }
      >
        <b className="text-ink">{said.endsWith("…") ? said : `${said}.`}</b> Its settings are shown as last seen; change them once it is connected.
      </Notice>
    );
  }
  const here = SETTING_IDS.filter((id) => SETTINGS[id].page === page);
  const missing = here.filter((id) => !hostHas(id, host));
  if (missing.length === 0) return null;
  const progress = hostdProgress(status);
  return (
    <Notice icon={<ArrowUpCircle />}>
      <b className="text-ink">
        {host.name} runs TeleFlock {host.version}.
      </b>{" "}
      It is too old for {missing.length === here.length ? "these settings" : andList(missing.map((id) => `“${worded(SETTINGS[id].label)}”`))}. {progress ? `TeleFlock is updating it: ${progress.words}.` : "TeleFlock updates it when it connects to it again."}
    </Notice>
  );
}

function Notice({ icon, action, children }: { icon: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-ink/[0.035] px-4 py-3 text-xs text-mute shadow-hairline [&>svg]:size-4 [&>svg]:shrink-0">
      {icon}
      <p className="min-w-0 flex-1 basis-56">{children}</p>
      {action}
    </div>
  );
}
