import { afterEach, expect, it, vi } from "vitest";

const revokeAll = vi.hoisted(() => vi.fn());
const endLocally = vi.hoisted(() => vi.fn());
vi.mock("./session", () => ({ logoutAllSessions: revokeAll, logoutSession: vi.fn() }));
vi.mock("./callSession", () => ({ callSession: { endLocally } }));
vi.mock("../queryClient", () => ({ queryClient: { cancelQueries: vi.fn(), clear: vi.fn() } }));
vi.mock("./preferences", () => ({ usePreferences: { setState: vi.fn() } }));
vi.mock("../audioBus", () => ({ stopAudio: vi.fn() }));
vi.mock("./logoutCleanup", () => ({ clearLocalClientData: () => [], clearSessionState: vi.fn() }));
afterEach(() => vi.clearAllMocks());

it("does not suppress logout-all failure or clear the active account", async () => {
  revokeAll.mockRejectedValue(new Error("server unavailable"));
  const { performLogout } = await import("./logoutFlow");
  await expect(performLogout(true)).rejects.toThrow("server unavailable");
  expect(endLocally).not.toHaveBeenCalled();
});
