/*
 * What a host measures (`HostHealth`), as the title bar, the board, the host menu and the Hosts page show it: one list
 * in a fixed order of importance (CPU, memory, disk, then the rest), so a place shows the first ones it has room for and
 * its tooltip all of them. A measurement the host doesn't send (an older tf-hostd, no swap, no sensor) isn't in the list.
 */
import type { HostHealth } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { type DiskLevel, hostDisks } from "@/features/cleanup/disk";
import { formatShare } from "./agentLoad";

export type MetricTone = "warn" | "error";
export type MetricId = "cpu" | "ram" | "disk" | "load" | "swap" | "io" | "net" | "temp";

/** A figure that changes with every sample. It keeps the room of the widest it gets, so nothing beside it moves. */
export interface Figure {
  text: string;
  widest: string;
}

export interface HostMetric {
  id: MetricId;
  /** Its word in a row; traffic has arrows in its figures instead. */
  label?: string;
  /** "62%", "5.7/16", "1.2 GB"; traffic: "↓1.2", "↑0.3 MB/s". */
  value: Figure[];
  /** The same in full, where there is room: "24.5/59.6 GB", "94% · 20.1 GB free". */
  full?: Figure[];
  /** 0–100, for a meter. */
  fill?: number;
  tone?: MetricTone;
}

/** Memory is short from here (percent used). */
const RAM_WARN = 90;
/** Swap is running out from here, and with it the memory. */
const SWAP_WARN = 90;
/** Less swap than this in use isn't worth a place: every host that runs for a while parks a few pages there. */
const SWAP_MIN = 100 * 1024 ** 2;
/** Twice as many tasks want a core as there are. */
const LOAD_WARN = 2;
/** Every other second something waits for a disk. */
const IO_WARN = 50;
/** Most CPUs slow themselves down between 95 and 100 °C. */
const TEMP_WARN = 90;

const DISK_TONE: Record<DiskLevel, MetricTone | undefined> = { ok: undefined, low: "warn", critical: "error" };

const share = (part: number, whole: number): number => (whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0);
const warnFrom = (value: number, from: number): MetricTone | undefined => (value >= from ? "warn" : undefined);
/** The widest figure of `text`'s kind: its first number with two digits before the point, more if it has them. */
const figure = (text: string): Figure => ({ text, widest: text.replace(/\d+/, (n) => n.padStart(2, "0")) });
/** A load average or a rate: "5.7", "128". */
const decimal = (n: number): string => (n >= 100 ? String(Math.round(n)) : n.toFixed(1));

/** "24.5/59.6 GB": both with a decimal below 100 GB. */
function ofGb(used: number, total: number): Figure {
  const digits = total >= 100 * 1024 ** 3 ? 0 : 1;
  const [part, whole] = [used, total].map((bytes) => (bytes / 1024 ** 3).toFixed(digits));
  return { text: `${part}/${whole} GB`, widest: `${whole}/${whole} GB` };
}

export function hostMetrics(h: HostHealth): HostMetric[] {
  const out: HostMetric[] = [{ id: "cpu", label: "cpu", value: [{ text: `${Math.round(h.cpuPct)}%`, widest: "100%" }], fill: h.cpuPct }];
  if (h.memTotal > 0) {
    const pct = share(h.memUsed, h.memTotal);
    out.push({ id: "ram", label: "ram", value: [figure(`${Math.round(pct)}%`)], full: [ofGb(h.memUsed, h.memTotal)], fill: pct, tone: warnFrom(pct, RAM_WARN) });
  }
  const disk = hostDisks(h)[0];
  if (disk) {
    const free = figure(`${formatBytes(disk.free)} free`);
    out.push({
      id: "disk",
      label: "disk",
      value: [figure(`${disk.pct}%`)],
      full: [{ text: `${disk.pct}% · ${free.text}`, widest: `00% · ${free.widest}` }],
      fill: disk.pct,
      tone: DISK_TONE[disk.level],
    });
  }
  if (h.cores > 0) out.push({ id: "load", label: "load", value: [figure(`${decimal(h.load1)}/${h.cores}`)], fill: share(h.load1, h.cores), tone: warnFrom(h.load1 / h.cores, LOAD_WARN) });
  if (h.swapTotal && h.swapUsed && h.swapUsed >= SWAP_MIN) {
    const pct = share(h.swapUsed, h.swapTotal);
    out.push({ id: "swap", label: "swap", value: [figure(formatBytes(h.swapUsed))], fill: pct, tone: warnFrom(pct, SWAP_WARN) });
  }
  if (h.ioWait !== undefined) out.push({ id: "io", label: "io", value: [figure(`${Math.round(h.ioWait)}%`)], fill: h.ioWait, tone: warnFrom(h.ioWait, IO_WARN) });
  if (h.netDown !== undefined && h.netUp !== undefined) {
    const [down, up] = [h.netDown, h.netUp].map((bytes) => decimal(bytes / 1024 ** 2));
    out.push({ id: "net", value: [figure(`↓${down}`), figure(`↑${up} MB/s`)] });
  }
  if (h.cpuTemp !== undefined) out.push({ id: "temp", label: "temp", value: [figure(`${Math.round(h.cpuTemp)} °C`)], tone: warnFrom(h.cpuTemp, TEMP_WARN) });
  return out;
}

/** One line of the full list. */
export interface Vital {
  name: string;
  value: string;
  detail: string;
  tone?: MetricTone;
}

/** Everything the host measures, in the same order, in words: the tooltip's lines. */
export function hostVitals(h: HostHealth): Vital[] {
  const tones = new Map(hostMetrics(h).map((m) => [m.id, m.tone]));
  const cores = `${h.cores} core${h.cores === 1 ? "" : "s"}`;
  const out: Vital[] = [{ name: "CPU", value: formatShare(h.cpuPct), detail: `of ${cores}` }];
  if (h.memTotal > 0) out.push({ name: "Memory", value: formatShare(share(h.memUsed, h.memTotal)), detail: `${formatBytes(h.memUsed)} of ${formatBytes(h.memTotal)}`, tone: tones.get("ram") });
  for (const d of hostDisks(h)) {
    out.push({ name: d.mount ? `Disk ${d.mount}` : "Disk", value: `${d.pct}%`, detail: `${formatBytes(d.free)} free of ${formatBytes(d.total)}`, tone: DISK_TONE[d.level] });
  }
  out.push({ name: "Load", value: h.load1.toFixed(1), detail: `task${h.load1.toFixed(1) === "1.0" ? "" : "s"} for ${cores}`, tone: tones.get("load") });
  if (h.swapTotal) out.push({ name: "Swap", value: formatShare(share(h.swapUsed ?? 0, h.swapTotal)), detail: `${formatBytes(h.swapUsed ?? 0)} of ${formatBytes(h.swapTotal)}`, tone: tones.get("swap") });
  if (h.ioWait !== undefined) out.push({ name: "Disk wait", value: formatShare(h.ioWait), detail: "of the last 10 s", tone: tones.get("io") });
  if (h.netDown !== undefined && h.netUp !== undefined) out.push({ name: "Network", value: `↓ ${formatBytes(h.netDown)}/s`, detail: `↑ ${formatBytes(h.netUp)}/s` });
  if (h.cpuTemp !== undefined) out.push({ name: "Temperature", value: `${Math.round(h.cpuTemp)} °C`, detail: "of the CPU", tone: tones.get("temp") });
  return out;
}

/** The same in one line, for screen readers and native tooltips: "CPU 62%, of 16 cores; Memory 41%, 24.5 GB of 59.6 GB; …". */
export function describeVitals(h: HostHealth): string {
  return [...hostVitals(h).map((v) => `${v.name} ${v.value}, ${v.detail}`), `up ${formatUptime(h.uptimeS)}`].join("; ");
}

/** "12 days", "5 h", "42 min". */
export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  if (days > 0) return `${days} day${days === 1 ? "" : "s"}`;
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)} h` : `${Math.floor(seconds / 60)} min`;
}

/** How an online host's metrics are laid out: a table (the first three a line each, up to `rest` more below), or running lines. */
export type MetricLayout = { table: true; rest: number } | { table: false; lines: 1 | 2 };

/**
 * The layout an online host gets in the board's Hosts tile, by how many hosts are listed: the tile keeps its height
 * (145 px for them; an offline host takes 35), so a host alone has room for the table, two for two lines each, more for one.
 */
export function tileLayout(online: number, offline: number): MetricLayout {
  if (online === 1 && offline <= 1) return { table: true, rest: offline === 0 ? Number.POSITIVE_INFINITY : 2 };
  return { table: false, lines: online * 2 + offline <= 4 ? 2 : 1 };
}
