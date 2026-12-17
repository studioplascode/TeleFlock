import { describe, expect, test } from "bun:test";
import { leavesOrigin, originOf, refusedNavigation, shownOrigin } from "./originLock";

const TAB = "E6ACABBC92309B808FE51B39D2DB5D31";
const ORIGIN = "http://127.0.0.1:49152";
const doc = (url: string, frameId = TAB, resourceType = "Document") => ({ request: { url }, frameId, resourceType });

describe("a tab kept to its preview's origin", () => {
  test("its origin is its opening address's", () => {
    expect(originOf("http://127.0.0.1:49152/admin/?x=1#y")).toBe(ORIGIN);
    expect(originOf("about:blank")).toBeNull();
    expect(originOf("data:text/html,<p>x")).toBeNull();
    expect(originOf("not a url")).toBeNull();
  });

  test("navigations within the origin go on, about:blank too", () => {
    for (const url of ["http://127.0.0.1:49152/", "http://127.0.0.1:49152/landed?x=1", "blob:http://127.0.0.1:49152/6c1e", "about:blank"]) {
      expect(leavesOrigin(url, ORIGIN)).toBeNull();
      expect(refusedNavigation(doc(url), TAB, ORIGIN)).toBeNull();
    }
  });

  test("a top-level navigation anywhere else is refused, named by its origin alone", () => {
    expect(refusedNavigation(doc("https://example.com/r?token=secret#x"), TAB, ORIGIN)).toBe("https://example.com");
    // The same host by another name, scheme or port is another origin (another program may answer there).
    expect(refusedNavigation(doc("http://localhost:49152/"), TAB, ORIGIN)).toBe("http://localhost:49152");
    expect(refusedNavigation(doc("https://127.0.0.1:49152/"), TAB, ORIGIN)).toBe("https://127.0.0.1:49152");
    expect(refusedNavigation(doc("http://127.0.0.1:49153/"), TAB, ORIGIN)).toBe("http://127.0.0.1:49153");
    expect(refusedNavigation(doc("http://[::1]:49152/"), TAB, ORIGIN)).toBe("http://[::1]:49152");
    // An address with user info is still its host's origin; one without an origin is named by its scheme.
    expect(refusedNavigation(doc("http://127.0.0.1:49152@evil.example/"), TAB, ORIGIN)).toBe("http://evil.example");
    expect(refusedNavigation(doc("data:text/html,<p>x"), TAB, ORIGIN)).toBe("data:");
    expect(shownOrigin("blob:https://evil.example/6c1e")).toBe("https://evil.example");
  });

  test("a frame's document, another kind of request and a tab not kept go on", () => {
    expect(refusedNavigation(doc("https://example.com/embed", "FRAME-2"), TAB, ORIGIN)).toBeNull();
    expect(refusedNavigation(doc("https://example.com/x.js", TAB, "Script"), TAB, ORIGIN)).toBeNull();
    expect(refusedNavigation(doc("https://example.com/"), TAB, undefined)).toBeNull();
  });
});
