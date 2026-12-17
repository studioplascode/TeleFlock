import { describe, expect, test } from "bun:test";
import type { BrowserExtension } from "@/core/gen";
import { extensionNote, extensionPage, isStoreUrl, pinnedButtons, storeExtensionId, storeInstallId } from "./extensionModel";
import { EMPTY_TABS, nthOfUrl, reduceTabs, shownAgain, type TabsState } from "./tabs";

const PASS = "ghmbeldphafepmbegfdlkpapadhbakde";

function ext(id: string, more: Partial<BrowserExtension> = {}): BrowserExtension {
  return { id, name: id.slice(0, 4), version: "1.0", source: "teleflock", action: true, enabled: true, ...more };
}

describe("the Chrome Web Store", () => {
  test("its pages, and the extension a detail page shows", () => {
    expect(storeExtensionId(`https://chromewebstore.google.com/detail/proton-pass/${PASS}`)).toBe(PASS);
    expect(storeExtensionId(`https://chromewebstore.google.com/detail/${PASS}?hl=de#reviews`)).toBe(PASS);
    expect(storeExtensionId(`https://chrome.google.com/webstore/detail/proton-pass/${PASS}`)).toBe(PASS);
    expect(storeExtensionId("https://chromewebstore.google.com/category/extensions")).toBeNull();
    expect(storeExtensionId(`https://evil.example/detail/x/${PASS}`)).toBeNull();
    expect(storeExtensionId(`http://chromewebstore.google.com/detail/x/${PASS}`)).toBeNull();
    expect(isStoreUrl("https://chromewebstore.google.com/")).toBe(true);
    expect(isStoreUrl("https://chrome.google.com/search")).toBe(false);
    expect(isStoreUrl("not a url")).toBe(false);
  });

  test("what the store hook reports: an extension id or nothing", () => {
    expect(storeInstallId(JSON.stringify({ id: PASS }))).toBe(PASS);
    for (const bad of [JSON.stringify({ id: "x" }), JSON.stringify({ id: PASS.toUpperCase() }), JSON.stringify({}), "[]", "null", "{", JSON.stringify({ id: 7 })]) {
      expect(storeInstallId(bad)).toBeNull();
    }
  });

  test("an extension's own page names it and its path", () => {
    expect(extensionPage(`chrome-extension://${PASS}/popup.html#/login`)).toEqual({ id: PASS, path: "popup.html" });
    expect(extensionPage(`chrome-extension://${PASS}/`)).toEqual({ id: PASS, path: "" });
    expect(extensionPage("https://example.com/popup.html")).toBeNull();
    expect(extensionPage("chrome-extension://notanid/popup.html")).toBeNull();
  });
});

describe("the toolbar and the menu", () => {
  test("pinned extensions: in pin order, still listed, with a toolbar button, at most the toolbar's room", () => {
    const a = ext("a".repeat(32));
    const b = ext("b".repeat(32));
    const quiet = ext("c".repeat(32), { action: false });
    const items = [a, b, quiet];
    expect(pinnedButtons(items, [b.id, a.id], 4).map((e) => e.id)).toEqual([b.id, a.id]);
    expect(pinnedButtons(items, ["d".repeat(32), quiet.id, a.id], 4).map((e) => e.id)).toEqual([a.id]);
    expect(pinnedButtons(items, [a.id, b.id], 1).map((e) => e.id)).toEqual([a.id]);
  });

  test("what the menu says about one: an error first, then turned off, a held update, an update waiting for a restart", () => {
    const held = { version: "2.0", added: ["Read your browsing history"], at: 1 };
    expect(extensionNote(ext(PASS, { error: "it failed", held }))).toBe("it failed");
    expect(extensionNote(ext(PASS, { enabled: false }))).toBe("Turned off in the browser's own window");
    expect(extensionNote(ext(PASS, { held, update: "1.5" }))).toBe("2.0 wants new permissions");
    expect(extensionNote(ext(PASS, { update: "1.5" }))).toBe("1.5 loads when the browser starts next");
    expect(extensionNote(ext(PASS))).toBeNull();
  });
});

describe("the shown tab after a relaunch", () => {
  const page = (targetId: string, url: string) => ({ targetId, type: "page", title: "", url, attached: false });
  function tabs(...urls: [string, string][]): TabsState {
    return urls.reduce((s, [id, url]) => reduceTabs(s, { type: "created", info: page(id, url), activate: false }), EMPTY_TABS);
  }

  test("it is found again by its address, the nth tab showing it, once the browser brought it back", () => {
    const before = tabs(["A", "https://mail.example/"], ["B", "https://docs.example/"], ["C", "https://mail.example/"]);
    const want = { url: "https://mail.example/", nth: nthOfUrl(before, "C") };
    expect(want.nth).toBe(1);
    expect(nthOfUrl(before, "B")).toBe(0);
    expect(nthOfUrl(before, "gone")).toBe(-1);
    // The relaunched browser brings the tabs back one by one, with new ids.
    const back = tabs(["X", "https://mail.example/"], ["Y", "https://docs.example/"]);
    expect(shownAgain(back, want)).toBeNull();
    expect(shownAgain(reduceTabs(back, { type: "created", info: page("Z", "https://mail.example/"), activate: false }), want)).toBe("Z");
  });
});
