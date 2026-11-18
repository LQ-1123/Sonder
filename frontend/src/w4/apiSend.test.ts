import { afterEach,expect,it,vi } from "vitest";
import { sendText } from "./api";

afterEach(()=>vi.unstubAllGlobals());
it("keeps the acknowledged message and reply when the follow-up thread request fails",async()=>{
  vi.stubGlobal("fetch",vi.fn(async(_url,init)=>init?.method==="POST" ? new Response(JSON.stringify({
    user_message:{id:"user-a",sender:"user",msg_type:"text",transcript:"Hello A",client_message_id:"switch-a-001",created_at:"2026-01-01T00:00:00Z"},
    friend_messages:[{id:"reply-a",sender:"friend",msg_type:"text",transcript:"Reply A",created_at:"2026-01-01T00:00:01Z"}],
  })) : new Response("temporary failure",{status:503})));
  const messages=await sendText("friend-a","Hello A","switch-a-001");
  expect(messages?.map(message=>message.id)).toEqual(["user-a","reply-a"]);
  expect(messages?.every(message=>message.friendId==="friend-a")).toBe(true);
  expect(messages?.find(message=>message.id==="user-a")?.clientId).toBe("switch-a-001");
});

it("keeps overlapping sends to two friends independent when replies arrive out of order",async()=>{
  let releaseA:()=>void=()=>undefined;
  const waitingA=new Promise<void>(resolve=>{releaseA=resolve;});
  vi.stubGlobal("fetch",vi.fn(async(url,init)=>{
    if(init?.method!=="POST")return new Response("offline refresh",{status:503});
    const friend=String(url).includes("friend-a")?"friend-a":"friend-b";
    if(friend==="friend-a")await waitingA;
    return new Response(JSON.stringify({user_message:{id:`user-${friend}`,sender:"user",msg_type:"text",transcript:friend,friend_id:friend,client_message_id:friend},
      friend_messages:[{id:`reply-${friend}`,sender:"friend",msg_type:"text",transcript:`Reply ${friend}`,friend_id:friend}]}));
  }));
  const first=sendText("friend-a","Hello A","friend-a");
  const second=await sendText("friend-b","Hello B","friend-b");
  expect(second).toHaveLength(2);
  expect(second?.every(message=>message.friendId==="friend-b")).toBe(true);
  releaseA();
  const finished=await first;
  expect(finished).toHaveLength(2);
  expect(finished?.every(message=>message.friendId==="friend-a")).toBe(true);
});
