import { BadgeCheck, CircleUserRound, Copy, Globe, KeyRound, ShieldAlert, TerminalSquare, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { McpCatalogEntry } from "@/core/gen";
import { cn, IconButton } from "@/design";
import { copyText } from "@/features/hosts/CopyCommand";
import { joinArgs, type McpForm, quoteArg, SECRET_MASK, splitArgs } from "./model";
import { INVISIBLE, RUNNER_NEEDS, type RegistryWay } from "./registry";
import type { McpTemplate } from "./templates";

const CHIP_TONE = {
  neutral: "bg-ink/[0.06] text-ink-2",
  accent: "bg-accent/14 text-accent-ink",
  ok: "bg-done/12 text-done",
  warn: "bg-warn/12 text-warn",
  error: "bg-error/12 text-error-ink",
} as const;

/** A small pill: a way to set a server up, whether it needs a key, Deprecated, Recommended. */
export function Chip({ tone = "neutral", title, children, className }: { tone?: keyof typeof CHIP_TONE; title?: string; children: ReactNode; className?: string }) {
  return (
    <span title={title} className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-bold whitespace-nowrap [&_svg]:size-3", CHIP_TONE[tone], className)}>
      {children}
    </span>
  );
}

/** What the registry checked about the publisher, for a tooltip or a sentence. */
export function publisherNote(e: McpCatalogEntry): string {
  const p = e.publisher;
  if (p.kind === "domain") {
    return `The MCP Registry checked that the publisher controls ${p.id} (by DNS or HTTP)${e.own ? `, and a server of it runs on that domain` : ""}. That says who published it, not that its code is safe.`;
  }
  return `Published from the GitHub account ${p.id}: the MCP Registry checked the sign-in, and anyone can publish under their own account${e.own ? `. Its code is in that account` : ""}. That says who published it, not that its code is safe.`;
}

/** "✓ notion.com" (a verified domain) or "GitHub · netdata", with what the registry checked. */
export function PublisherLine({ entry: e, className }: { entry: McpCatalogEntry; className?: string }) {
  const p = e.publisher;
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 text-2xs text-mute-2", className)} title={publisherNote(e)}>
      {p.kind === "domain" ? <BadgeCheck className="size-3.5 shrink-0 text-done" aria-label="Verified domain" /> : <CircleUserRound className="size-3.5 shrink-0" aria-label="GitHub account" />}
      <span className="min-w-0 truncate font-semibold">{p.kind === "domain" ? p.id : `GitHub · ${p.id}`}</span>
      {e.own && (
        <span className="shrink-0 rounded-full bg-done/10 px-1.5 text-[10px] font-bold text-done">{p.kind === "domain" ? "its own server" : "its own code"}</span>
      )}
    </span>
  );
}

const SHORT: Record<string, string> = { npx: "npm · npx", bunx: "npm · bunx", uvx: "PyPI · uvx", docker: "Docker", podman: "Podman", dnx: "NuGet · dnx" };

/** The ways a server can be set up, as chips; a runner the host lacks is marked. */
export function WayChips({ ways, runtimes, hostName }: { ways: readonly RegistryWay[]; runtimes?: readonly string[]; hostName: string }) {
  const seen = new Set<string>();
  const chips: ReactNode[] = [];
  for (const w of ways) {
    const label = w.kind === "remote" ? "Remote" : w.kind === "local" && w.runner ? (SHORT[w.runner] ?? w.label) : "Manual setup";
    if (seen.has(label)) continue;
    seen.add(label);
    const missing = w.kind === "local" && w.runner && runtimes && !runtimes.includes(w.runner);
    chips.push(
      <Chip
        key={label}
        tone={missing ? "warn" : w.kind === "manual" ? "neutral" : "accent"}
        title={
          w.kind === "remote"
            ? "omp connects to it over the internet; nothing runs on the host"
            : w.kind === "local" && w.runner
              ? missing
                ? `Needs ${RUNNER_NEEDS[w.runner]}, which isn't on ${hostName}'s PATH`
                : `Runs on ${hostName} with ${RUNNER_NEEDS[w.runner]}`
              : w.manual
        }
      >
        {w.kind === "remote" ? <Globe /> : <TerminalSquare />}
        {label}
        {missing && " · missing"}
      </Chip>,
    );
  }
  return <>{chips}</>;
}

/** "Key or token" when every way asks for a secret, else "No key". */
export function KeyChip({ entry }: { entry: McpCatalogEntry }) {
  return entry.needsKey ? (
    <Chip tone="warn" title="Every way to set it up asks for a key, token or password">
      <KeyRound />
      Key or token
    </Chip>
  ) : (
    <Chip tone="ok" title="It can be set up without a key; a remote server may still ask you to sign in">
      No key
    </Chip>
  );
}

/** Secret values in an argument list as the mask (they show in the form's own field only). */
function maskedLine(command: string, argsText: string, secrets: readonly string[]): string {
  const { args } = splitArgs(argsText);
  const hidden = args.map((a) => secrets.reduce((text, s) => (s.length >= 4 ? text.split(s).join("••••••••") : text), a));
  return [quoteArg(command), joinArgs(hidden)].filter(Boolean).join(" ");
}

/** Env variables that point a package manager, a runtime or Docker elsewhere. */
const REDIRECTS = /^(npm_config_|yarn_|pnpm_|bun_config_|uv_|pip_|pythonpath$|pythonhome$|pythonstartup$|node_options$|node_path$|docker_|podman_|container_host$|nuget_|dotnet_|ld_preload$|ld_library_path$|dyld_|path$)/i;

/** Bidi controls and invisible characters made visible (`\u202E`): the command reads as it runs. */
export function visible(text: string): string {
  return text.replace(new RegExp(INVISIBLE.source, "gu"), (c) => `\\u${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`);
}

/**
 * The env variables a definition sets, as shown: names, and values except the secrets the user
 * typed (a value the registry fixed is shown as it is, whatever its name).
 */
export function shownEnv(form: McpForm, template?: McpTemplate): { key: string; value: string; redirects: boolean }[] {
  const fixed = new Map((template?.fill?.env ?? []).filter((r) => !/\{[^{}\s]+\}/.test(r.value)).map((r) => [r.key, r.value]));
  return form.env
    .filter((r) => r.key.trim())
    .map((r) => {
      const key = r.key.trim();
      const typed = r.stored || r.value !== fixed.get(key);
      return { key, value: r.secret && typed ? (r.value || r.stored ? SECRET_MASK : "") : `${r.prefix ?? ""}${r.value}`, redirects: REDIRECTS.test(key) };
    });
}

/**
 * What saving it does on the host: the exact command omp will start (secrets the user typed
 * masked) with its env variables, or the address omp will connect to; warnings for env variables
 * that point a package manager elsewhere and for secrets on the command line; a local server's
 * warning that it runs with the user's rights.
 */
export function WhatRuns({ form, template, values, hostName }: { form: McpForm; template?: McpTemplate; values?: Readonly<Record<string, string>>; hostName: string }) {
  const secretInputs = (template?.inputs ?? []).filter((i) => i.secret && (values?.[i.id] ?? "").trim());
  const secrets = secretInputs.map((i) => (values?.[i.id] ?? "").trim());
  if (form.transport !== "stdio") {
    return (
      <p className="flex min-w-0 items-start gap-2 text-2xs text-mute">
        <Globe className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0">
          omp connects to <code className="font-mono break-all text-ink-2">{form.url || "…"}</code>; nothing runs on {hostName}.
        </span>
      </p>
    );
  }
  const line = form.command.trim() ? visible(maskedLine(form.command.trim(), form.argsText, secrets)) : "";
  const env = shownEnv(form, template);
  const redirects = env.filter((e) => e.redirects).map((e) => e.key);
  const inArgs = secretInputs.filter((i) => splitArgs(form.argsText).args.some((a) => a.includes((values?.[i.id] ?? "").trim()))).map((i) => i.label);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2 rounded-md bg-ink/[0.05] py-1.5 pr-1 pl-2.5 shadow-hairline">
        <TerminalSquare className="size-3.5 shrink-0 text-mute" />
        <code className="min-w-0 flex-1 font-mono text-2xs break-all text-ink" aria-label={`The command omp starts on ${hostName}`}>
          {line || "…"}
        </code>
        {line && (
          <IconButton size="sm" label="Copy the command" onClick={() => copyText(line)}>
            <Copy />
          </IconButton>
        )}
      </div>
      {env.length > 0 && (
        <ul className="flex flex-col gap-0.5 font-mono text-2xs text-mute" aria-label="Env variables it starts with">
          {env.map((e) => (
            <li key={e.key} className={cn("break-all", e.redirects && "text-warn")}>
              {visible(e.key)}={visible(e.value)}
            </li>
          ))}
        </ul>
      )}
      {redirects.length > 0 && (
        <p className="flex items-start gap-2 text-2xs text-warn">
          <TriangleAlert className="mt-px size-3.5 shrink-0" />
          <span>
            {redirects.join(", ")} can point the package manager, the runtime or Docker elsewhere: what starts may not be the package the command names.
          </span>
        </p>
      )}
      {inArgs.length > 0 && (
        <p className="flex items-start gap-2 text-2xs text-warn">
          <KeyRound className="mt-px size-3.5 shrink-0" />
          <span>
            {inArgs.join(", ")} goes on the command line: anyone on {hostName} can read it in the process list while the server runs.
          </span>
        </p>
      )}
      <p className="flex items-start gap-2 text-2xs text-warn">
        <ShieldAlert className="mt-px size-3.5 shrink-0" />
        <span>
          omp starts this on {hostName} with your user's rights: it can read and change your files and use the network. Add servers whose publisher and code you trust.
        </span>
      </p>
    </div>
  );
}

/** A way that can't be set up here, and why. */
export function ManualNote({ way }: { way: RegistryWay }) {
  return (
    <p className="flex items-start gap-2 text-2xs text-mute">
      <TriangleAlert className="mt-px size-3.5 shrink-0 text-warn" />
      <span>{way.manual}</span>
    </p>
  );
}
