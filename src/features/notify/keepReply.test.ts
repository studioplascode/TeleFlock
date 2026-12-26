import { describe, expect, test } from "bun:test";
import { drafts } from "@/core";
import { composerDraftKey } from "@/features/session/state";
import { keepReply } from "./keepReply";

describe("a reply that wasn't sent", () => {
  test("goes below what is typed in the agent's composer, once", () => {
    const [ana, ben] = [composerDraftKey("h::ana"), composerDraftKey("h::ben")];
    drafts.set(ana, "Good, but check the tests\n");
    keepReply("h::ana", "Go");
    keepReply("h::ana", "Go");
    expect(drafts.get(ana)).toBe("Good, but check the tests\n\nGo");
    keepReply("h::ben", " Use Postgres\n");
    keepReply("h::ben", "Use Postgres");
    expect(drafts.get(ben)).toBe("Use Postgres");
  });
});
