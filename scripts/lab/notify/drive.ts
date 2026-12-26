#!/usr/bin/env bun
/**
 * Notifications lab (architecture §3.21 "An app that comes back"): a real tf-hostd on a lab herdr
 * server, and apps that attach to it late, come back, or were not there at all.
 *
 *   scripts/lab/run notify -- bun scripts/lab/notify/drive.ts [tf-hostd]
 *   scripts/lab/stop notify --purge
 *
 * `tf-hostd` (default target/debug/tf-hostd) is copied into the lab first. Steps: an escalation
 * reaches a phone of 0.10.2 that attached after the question, with the question before the alert;
 * a phone of 0.10.3 lists a question it missed silently, again after a reconnect, and no longer once
 * the desktop read it; a restarted tf-hostd still knows what is unread; herdr stops while no app is
 * connected (automatic restart off) and the first device that comes back is alerted, the second is
 * not until the escalation, which waits for it while no phone is there; an app that comes once herdr
 * runs again hears nothing of it; three agents ask while no phone is there, and the one that comes
 * gets all three alerts at once, the longest-waiting first (the app rings for that one: tf-client's
 * `questions_that_come_together_ring_once`), a fourth later by itself. Exit 0 when every check held.
 */
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";

const LAB = process.env.TF_LAB;
if (LAB !== "notify") throw new Error("run it inside scripts/lab/run notify");
const ROOT = `/tmp/tf-lab-${LAB}`;
const SESSION = `tf-lab-${LAB}`;
const HOSTD = `${ROOT}/pinned/tf-hostd`;
const RELAY = "47823";

type Json = Record<string, any>;
const { sleep } = Bun;
let failures = 0;
function check(ok: boolean, what: string, detail?: unknown): void {
	if (!ok) failures++;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || detail === undefined ? "" : `\n     ${JSON.stringify(detail).slice(0, 1500)}`}`);
}
async function until(what: string, secs: number, pred: () => boolean): Promise<void> {
	for (const end = Date.now() + secs * 1000; !pred(); await sleep(50)) {
		if (Date.now() > end) throw new Error(`timed out after ${secs} s waiting for ${what}`);
	}
}

const OLD = ["presence", "notifyKinds"]; // 0.10.2
const NEW = [...OLD, "notifyMissed"]; // 0.10.3

/** An app attached to the lab's session. */
class App {
	/** What it was told about notifications: `list n1`, `ring n1`, `done n1,n2`, in order. */
	told: string[] = [];
	/** When each `ring` came. */
	rang: number[] = [];
	state?: Json;
	private seq = 0;
	private answers = new Map<number, (m: Json) => void>();
	private child: ChildProcessWithoutNullStreams;
	constructor(
		device: string,
		readonly kind: "desktop" | "phone",
		features: string[],
	) {
		this.child = spawn(HOSTD, ["--relay-port", RELAY, "attach", "--session", SESSION]);
		let buf = "";
		this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			const lines = (buf + chunk).split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) this.take(JSON.parse(line));
		});
		this.send({ t: "hello", protocol: 1, client: { app: "tf-lab-notify", version: "0", platform: "linux", device, features }, herdrSession: SESSION });
	}
	private take(m: Json): void {
		if (m.t === "snapshot") this.state = m.state;
		else if (m.t === "patch") for (const op of m.ops) if (op.op === "info" && this.state) this.state.info = op.info;
		if (m.t === "notifyAlert" || (m.t === "notify" && m.alert !== false)) this.rang.push(Date.now());
		if (m.t === "notify") this.told.push(`${m.alert === false ? "list" : "ring"} ${m.notification.id}${m.missed ? " (missed)" : ""}`);
		else if (m.t === "notifyAlert") this.told.push(`ring ${m.id}`);
		else if (m.t === "notifyDone") this.told.push(`done ${m.ids.join()}`);
		else if (m.t === "res") this.answers.get(m.id)?.(m);
	}
	send(m: Json): void {
		this.child.stdin.write(`${JSON.stringify(m)}\n`);
	}
	async call(method: string, params: Json): Promise<Json> {
		const id = ++this.seq;
		const { promise, resolve } = Promise.withResolvers<Json>();
		this.answers.set(id, resolve);
		const timer = setTimeout(resolve, 60_000, { error: "no answer" });
		this.send({ t: "req", id, method, params });
		const res = await promise;
		clearTimeout(timer);
		if (res.error) throw new Error(`${method}: ${JSON.stringify(res.error)}`);
		return res.result;
	}
	/** Attached, with everything that comes with that; then what its user is doing. */
	async ready(state?: "active" | "idle"): Promise<this> {
		await until("the snapshot", 60, () => this.state !== undefined);
		await sleep(400);
		if (state) await this.presence(state);
		return this;
	}
	async presence(state: "active" | "idle"): Promise<void> {
		this.send({ t: "presence", presence: { state, device: this.kind, osNotifications: true } });
		await sleep(300);
	}
	/** What it was told since the last call. */
	news(): string[] {
		return this.told.splice(0);
	}
	async bye(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.child.once("exit", () => resolve());
		this.send({ t: "bye" });
		await promise;
	}
}

/** `app` was told exactly `want` since it was last asked. */
function says(app: App, want: string[], what: string): void {
	const got = app.news();
	check(JSON.stringify(got) === JSON.stringify(want), what, { got, want });
}

mkdirSync(`${ROOT}/pinned`, { recursive: true });
copyFileSync(process.argv[2] ?? "target/debug/tf-hostd", HOSTD);
const log = openSync(`${ROOT}/herdr.log`, "a");
spawn("herdr", ["--session", SESSION, "server"], { detached: true, stdio: ["ignore", log, log] }).unref();
const herdr = (...args: string[]) => spawnSync("herdr", ["--session", SESSION, ...args], { encoding: "utf8" });
await until("herdr", 30, () => herdr("status", "server").stdout.includes("status: running"));

let desk = await new App("Desk", "desktop", OLD).ready("active");
await desk.call("notify.setPolicy", { route: true, escalateAfterS: 6, escalateTo: "phones" });

/** A notification that waits for the user, sent while only the desk is connected: its id. */
async function ask(): Promise<string> {
	await desk.call("notify.test", { escalate: true });
	await until("the desk's alert", 5, () => desk.told.length > 0);
	await sleep(300); // the other apps' copies
	return (desk.news().at(-1) as string).split(" ")[1] as string;
}

console.log("An app of 0.10.2 that attached after the question");
let id = await ask();
let phone = await new App("Pixel", "phone", OLD).ready("idle");
says(phone, [], "gets nothing while its presence says idle (it could be one that alerts for everything)");
await sleep(6_500);
says(phone, [`list ${id}`, `ring ${id}`], "the escalation brings the question, then the alert");
await phone.bye();

console.log("An app of 0.10.3");
desk.send({ t: "notifyRead", ids: [id] });
const before = id;
id = await ask();
phone = await new App("Pixel", "phone", NEW).ready();
says(phone, [`done ${before}`, `list ${id} (missed)`], "hears what was read and lists what it missed, silently");
await phone.presence("idle");
says(phone, [], "no alert: the desk had it");
await phone.bye();
phone = await new App("Pixel", "phone", NEW).ready("idle");
says(phone, [`done ${before}`, `list ${id} (missed)`], "the same after a reconnect");
await sleep(6_500);
says(phone, [`list ${id}`, `ring ${id}`], "it rings when nobody saw it");
desk.send({ t: "notifyRead", ids: [id] });
await sleep(300);
says(phone, [`done ${id}`], "read on the desk");
await phone.bye();
phone = await new App("Pixel", "phone", NEW).ready("idle");
says(phone, [`done ${before},${id}`], "and no longer news after the next reconnect");

console.log("tf-hostd restarted");
const first = id;
const kept = await ask();
says(phone, [`list ${kept}`], "the phone lists it");
await phone.bye();
await desk.bye();
await sleep(1_500); // the ledger is written within a second
const pid = Number(readFileSync(`${ROOT}/teleflock/run/hostd.lock`, "utf8"));
process.kill(pid, "SIGKILL");
await until("tf-hostd's end", 10, () => !existsSync(`/proc/${pid}`));
desk = await new App("Desk", "desktop", NEW).ready("active");
says(desk, [`done ${before},${first}`, `list ${kept} (missed)`], "a new daemon knows what was read and what is unread");
desk.send({ t: "notifyRead", ids: [kept] });

console.log("herdr stops with no app connected");
await desk.call("host.herdrConfig", { autoRestart: false });
await desk.bye();
herdr("server", "stop");
await sleep(5_000);
desk = await new App("Desk", "desktop", NEW).ready();
const [listed, outage] = [desk.news().filter((l) => l.startsWith("list")), desk.state?.info.herdrHealth?.state];
check(listed.length === 1 && outage === "down", "the first app that comes back lists the outage", { listed, outage });
id = (listed[0] ?? "").split(" ")[1] ?? "";
await desk.presence("active");
says(desk, [`list ${id}`, `ring ${id}`], "and is alerted: nobody was told");
const read = `done ${before},${first},${kept}`;
phone = await new App("Pixel", "phone", NEW).ready("idle");
says(phone, [read, `list ${id} (missed)`], "the second one only lists it");
await phone.bye();
await sleep(6_500);
says(desk, [], "its escalation finds no phone");
phone = await new App("Pixel", "phone", NEW).ready("idle");
says(phone, [read, `list ${id} (missed)`, `list ${id}`, `ring ${id}`], "and rings on the one that comes back");
await phone.bye();
phone = await new App("Pixel", "phone", NEW).ready("idle");
says(phone, [read, `list ${id} (missed)`], "once");
await phone.bye();
await desk.call("host.herdrRestart", {});
await until("herdr to run again", 30, () => desk.state?.info.herdrHealth?.state === "up");
phone = await new App("Pixel", "phone", NEW).ready("active");
check(!phone.news().some((l) => l.includes(id)), "one that comes once herdr runs again hears nothing of it");
await sleep(6_500);
check(!phone.news().some((l) => l.includes(id)), "and it doesn't escalate");
await phone.bye();

console.log("Three agents ask while no phone is there");
// That herdr is back was news of its own.
desk.send({ t: "notifyRead", ids: desk.news().map((l) => l.split(" ")[1]) });
/** A new agent asks something in its terminal; the desk alerts: the notification's id. */
async function asks(name: string): Promise<string> {
	desk.news();
	const made = JSON.parse(herdr("workspace", "create", "--cwd", ROOT, "--label", name, "--no-focus").stdout);
	herdr("pane", "report-agent", "--source", "lab", "--agent", "claude", "--state", "blocked", made.result.root_pane.pane_id);
	const rung = () => desk.told.find((l) => l.startsWith("ring "));
	await until(`${name}'s question`, 20, () => rung() !== undefined);
	return (rung() as string).split(" ")[1] as string;
}
const three = [await asks("ana"), await asks("ben"), await asks("cleo")];
await sleep(7_000);
phone = await new App("Pixel", "phone", NEW).ready("idle");
const burst = phone.news().filter((l) => !l.startsWith("done "));
const want = [...three.map((q) => `list ${q} (missed)`), ...three.flatMap((q) => [`list ${q}`, `ring ${q}`])];
check(JSON.stringify(burst) === JSON.stringify(want), "the phone that comes lists them, then all three alert, the longest-waiting first", { burst, want });
const last = phone.rang.at(-1) ?? 0;
check(last - (phone.rang[0] ?? 0) < 1_000, "within a second", phone.rang);
await sleep(5_000);
id = await asks("dan");
await sleep(7_000);
says(phone, [`list ${id}`, `list ${id}`, `ring ${id}`], "a fourth escalates by itself");
check((phone.rang.at(-1) ?? 0) - last > 10_000, "after the ten seconds in which the app rings once", phone.rang);
await phone.bye();
await desk.bye();

console.log(failures ? `\n${failures} checks failed` : "\nEvery check held.");
process.exit(failures ? 1 : 0);
