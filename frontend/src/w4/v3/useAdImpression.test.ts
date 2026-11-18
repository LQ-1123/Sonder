import { afterEach, expect, it, vi } from "vitest";
import { observeAdImpression } from "./useAdImpression";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it("requires continuous half visibility and resets after backgrounding", async () => {
  vi.useFakeTimers();
  let callback: (entries: unknown[]) => void = () => undefined;
  let visibility: () => void = () => undefined;
  const doc = { hidden: false, addEventListener: (_: string, fn: () => void) => { visibility=fn; }, removeEventListener: vi.fn() };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IntersectionObserver", class { constructor(fn: typeof callback) { callback=fn; } observe() {} disconnect() {} });
  const report=vi.fn().mockResolvedValue(undefined);
  const stop=observeAdImpression({} as Element,report);
  callback([{isIntersecting:true,intersectionRatio:.6}]);
  await vi.advanceTimersByTimeAsync(800);
  doc.hidden=true; visibility();
  await vi.advanceTimersByTimeAsync(2000); expect(report).not.toHaveBeenCalled();
  doc.hidden=false; visibility();
  await vi.advanceTimersByTimeAsync(999); expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(report).toHaveBeenCalledTimes(1);
  callback([{isIntersecting:true,intersectionRatio:1}]);
  await vi.advanceTimersByTimeAsync(2000); expect(report).toHaveBeenCalledTimes(1);
  stop();
});
