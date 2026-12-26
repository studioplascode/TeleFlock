import { readFileSync } from "node:fs";

/** The /ws of the lab `LAB` names, with its token, as setup.sh wrote it into the lab's lab.env. */
export function labWs(): string {
	const lab = process.env.LAB;
	const ws = lab && /^WS=(.+)$/m.exec(readFileSync(`/tmp/tf-lab-${lab}/lab.env`, "utf8"))?.[1];
	if (!ws) {
		console.error("set LAB to the name of a running lab (scripts/lab/idleshells/setup.sh <lab>)");
		process.exit(64);
	}
	return ws;
}
