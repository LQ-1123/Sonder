import { afterEach, expect, it, vi } from "vitest";
import { sendVoiceBlob, VoiceSendError } from "./api";

afterEach(() => vi.unstubAllGlobals());

const receipt = {
  user_message: {
    id: "voice-user", sender: "user", msg_type: "voice", transcript: "Hello there",
    client_message_id: "voice-send-001", audio_url: "/api/v2/audio/user.wav", duration_ms: 4000,
    created_at: "2026-11-18T06:00:00Z",
  },
  friend_messages: [{ id: "voice-reply", sender: "friend", msg_type: "voice", transcript: "Hello!", audio_status: "queued", created_at: "2026-11-18T06:00:01Z" }],
};

it("keeps an acknowledged voice send when refreshing the thread fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => init?.method === "POST"
    ? Response.json(receipt) : new Response("temporarily unavailable", { status: 503 })));

  const messages = await sendVoiceBlob("friend-a", new Blob(["recording"], { type: "audio/webm" }), 4000);

  expect(messages?.map(message => message.id)).toEqual(["voice-user", "voice-reply"]);
  expect(messages?.find(message => message.id === "voice-user")?.audio).toBe("/api/v2/audio/user.wav");
  expect(messages?.every(message => message.friendId === "friend-a")).toBe(true);
});

it("returns a failed send instead of leaking a network rejection", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));

  await expect(sendVoiceBlob("friend-a", new Blob(["recording"]), 4000)).resolves.toBeNull();
});

it("reuses the recording's client id across retries", async () => {
  const submitted: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ messages: [] });
    submitted.push(String((init.body as FormData).get("client_message_id")));
    return Response.json(receipt);
  }));
  const blob = new Blob(["recording"], { type: "audio/webm" });

  await sendVoiceBlob("friend-a", blob, 4000, "voice-send-001");
  await sendVoiceBlob("friend-a", blob, 4000, "voice-send-001");

  expect(submitted).toEqual(["voice-send-001", "voice-send-001"]);
});

it("distinguishes a failed reply from a failed recording upload", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(
    { detail: "暂时没能生成合适的回复，请稍后重试" }, { status: 503 },
  )));

  await expect(sendVoiceBlob("friend-a", new Blob(["recording"]), 4000)).rejects.toMatchObject({
    name: "VoiceSendError", status: 503, message: "语音已收到，但对方暂时没能回复，请点重试",
  });
});

it("preserves the server's actionable recording error", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(
    { detail: "语音没有识别清楚，请重新录音" }, { status: 422 },
  )));

  await expect(sendVoiceBlob("friend-a", new Blob(["recording"]), 4000)).rejects.toBeInstanceOf(VoiceSendError);
  await expect(sendVoiceBlob("friend-a", new Blob(["recording"]), 4000)).rejects.toMatchObject({
    status: 422, message: "语音没有识别清楚，请重新录音",
  });
});
