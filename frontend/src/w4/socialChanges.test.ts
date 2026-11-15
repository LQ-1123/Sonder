import { afterEach, expect, it, vi } from "vitest";
afterEach(() => vi.unstubAllGlobals());

it("refreshes this tab, other tabs, and resumed pages, then removes every listener", async () => {
  const target = new EventTarget();
  const page = new EventTarget();
  const setItem = vi.fn();
  vi.stubGlobal("window", Object.assign(target, { localStorage: { setItem } }));
  vi.stubGlobal("document", Object.assign(page, { visibilityState: "visible" }));
  const { publishSocialChange, subscribeSocialChanges, SOCIAL_CHANGE_KEY } = await import("./socialChanges");
  const refresh = vi.fn();
  const stop = subscribeSocialChanges(refresh);
  publishSocialChange();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(setItem.mock.calls[0][0]).toBe(SOCIAL_CHANGE_KEY);
  const remote = Object.assign(new Event("storage"), { key: SOCIAL_CHANGE_KEY });
  target.dispatchEvent(remote);
  target.dispatchEvent(new Event("focus"));
  page.dispatchEvent(new Event("visibilitychange"));
  expect(refresh).toHaveBeenCalledTimes(4);
  stop();
  target.dispatchEvent(remote);
  target.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(4);
});

it("local refresh still works when browser storage is unavailable", async () => {
  const target = new EventTarget();
  vi.stubGlobal("window", Object.assign(target, { localStorage: { setItem: () => { throw new Error("private mode"); } } }));
  vi.stubGlobal("document", new EventTarget());
  const { publishSocialChange, subscribeSocialChanges } = await import("./socialChanges");
  const refresh = vi.fn();
  const stop = subscribeSocialChanges(refresh);
  expect(() => publishSocialChange()).not.toThrow();
  expect(refresh).toHaveBeenCalledOnce();
  stop();
});
