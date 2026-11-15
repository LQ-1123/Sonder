"""Per-call state: heard context, idempotent turns and bounded text/audio pipeline."""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, AsyncIterator

from app.v2.chat_service import _matches_language, _split_ready_sentences, split_emotion

log = logging.getLogger(__name__)


@dataclass
class CallRuntime:
    history: list[dict[str, str]] = field(default_factory=list)
    seen_turns: set[str] = field(default_factory=set)
    current_turn: str = ""
    pending: OrderedDict[str, dict] = field(default_factory=OrderedDict)
    sequence: int = 0
    played_turns: int = 0
    has_user_voice: bool = False
    generation: asyncio.Task | None = None
    socket: Any = None
    started_at: float = 0
    summarized: bool = False
    user_id: str = ""
    friend_id: str = ""
    disconnect_version: int = 0
    media: dict[str, dict] = field(default_factory=dict)
    audio_dir: str = ""
    reservations: dict[str, tuple[Any, str]] = field(default_factory=dict)
    finished_turns: set[str] = field(default_factory=set)

    def begin_turn(self, turn_id: str, text: str) -> bool:
        if not turn_id or turn_id in self.seen_turns or len(self.seen_turns) >= 2000:
            return False
        self.interrupt()
        self.current_turn = turn_id
        self.seen_turns.add(turn_id)
        self.history.append({"role": "user", "content": text})
        self.history = self.history[-20:]
        return True

    def offer_audio(self, audio_id: str, turn_id: str, text: str, index: int, *, quality: dict | None = None) -> None:
        if turn_id == self.current_turn:
            self.pending[audio_id] = {"turn_id": turn_id, "text": text, "index": index, "quality": quality or {}}
            if quality and quality.get("reservation_id"):
                self.reservations[turn_id] = (quality.get("reservation_db"), quality["reservation_id"])

    def finish_generation(self, turn_id: str) -> None:
        self.finished_turns.add(turn_id)
        self._release_finished(turn_id)

    def _release_finished(self, turn_id: str) -> None:
        if turn_id not in self.finished_turns or any(item["turn_id"] == turn_id for item in self.pending.values()):
            return
        reserved = self.reservations.pop(turn_id, None)
        if reserved:
            from app.v3.character_reservations import release_details

            release_details(*reserved)
        self.finished_turns.discard(turn_id)

    def acknowledge(self, audio_id: str, turn_id: str, *, db: Any = None,
                    source_ref: str = "", user_id: str | None = None) -> bool:
        if not self.pending or turn_id != self.current_turn:
            return False
        first = next(iter(self.pending))
        if first != audio_id:
            return False
        quality = self.pending[first].get("quality") or {}
        context = quality.get("context") or {}
        if db is not None and quality and (not self.user_id or user_id != self.user_id
                                          or context.get("user_id") != self.user_id):
            return False
        item = self.pending.pop(first)
        if item["index"] == 0:
            self.played_turns += 1
        if self.history and self.history[-1]["role"] == "assistant":
            self.history[-1]["content"] += " " + item["text"]
        else:
            self.history.append({"role": "assistant", "content": item["text"]})
        self.history = self.history[-20:]
        if db is not None and quality and source_ref:
            from app.v3 import character_memory, quality_engine

            try:
                character_memory.commit_details(db, context.get("persona") or {}, quality.get("facts") or [],
                    source_ref=source_ref, source_text=self.history[-1]["content"], user_id=self.user_id,
                    reservation_id=quality.get("reservation_id", ""))
            except Exception as exc:
                log.warning("Played call detail storage failed: %s", type(exc).__name__)
            try:
                result = quality_engine.GenerationResult("accepted", trace=quality.get("trace") or {})
                quality_engine.record_trace(db, result, source_ref=source_ref,
                    persona_id=str(context.get("persona_id") or (context.get("persona") or {}).get("id") or ""),
                    user_id=self.user_id, channel="call")
            except Exception as exc:
                log.warning("Played call quality trace failed: %s", type(exc).__name__)
        self._release_finished(turn_id)
        return True

    def interrupt(self) -> None:
        if self.generation and not self.generation.done():
            self.generation.cancel()
        self.current_turn = ""
        self.pending.clear()
        self.media.clear()
        from app.v3.character_reservations import release_details

        for db, reservation_id in self.reservations.values():
            release_details(db, reservation_id)
        self.reservations.clear()
        self.finished_turns.clear()


async def reply_audio(chat: Any, friend: dict, text: str, history: list[dict], *, audio_dir: str | None = None,
                      turn_index: int | None = None, reservation_id: str = "") -> AsyncIterator[dict]:
    """One model reader and one synthesizer, with at most 4 queued sentences.

    Backpressure bounds memory. Model/TTS failure is an error, never fabricated audio.
    The caller owns interruption and adds only playback-confirmed text to history.
    """
    llm = chat.engines.llm
    if getattr(llm, "uses_mock", False):
        raise RuntimeError("model-unavailable")
    if not text.strip():
        raise RuntimeError("empty-transcript")
    from app.v3 import character_memory, character_reservations, quality_engine

    plan_args = {"history": history}
    if turn_index is not None:
        plan_args["turn_index"] = turn_index
    plan = await asyncio.to_thread(chat._call_turn_plan, friend, text, **plan_args)
    system = chat._call_system_prompt(friend, plan)
    quality = {}
    language = friend.get("reply_language") or "en"
    if quality_engine.enabled():
        context = await asyncio.to_thread(chat._quality_context, friend, text, history, plan, channel="call")
        from app.websearch.context import enrich
        context = await enrich(getattr(chat, "db", None), llm, dict(context, conversation_id=friend.get("id") or ""))
        speech_plan = await quality_engine.plan_speech(llm, context=context, language=language)
        if speech_plan.get("status") != "accepted" or not speech_plan.get("directive", "").strip():
            raise RuntimeError("model-unavailable")
        facts = speech_plan.get("facts") or []
        if facts:
            allowed = await asyncio.to_thread(character_memory.validate_details, chat.db,
                context["persona"], facts, user_id=context["user_id"], now=context["now"])
            if len(allowed) != len(facts):
                raise RuntimeError("model-unavailable")
        quality = {"facts": facts, "context": context, "trace": speech_plan.get("trace") or {}}
        if facts:
            from app.jobs import run_db_thread

            reservation_id = reservation_id or "call:" + uuid.uuid4().hex
            reserving = asyncio.create_task(run_db_thread(character_reservations.reserve_details,
                chat.db, context["persona"], facts, reservation_id=reservation_id, user_id=context["user_id"]))
            try:
                reserved = await asyncio.shield(reserving)
            except asyncio.CancelledError:
                # The SQLite worker can still acquire the lease after interruption.
                # Drain it even if socket cleanup cancels this task a second time;
                # release only after its final write, before relinquishing ownership.
                while not reserving.done():
                    try:
                        await asyncio.shield(reserving)
                    except asyncio.CancelledError:
                        continue
                    except Exception:
                        break
                with contextlib.suppress(Exception):
                    reserving.result()
                character_reservations.release_details(chat.db, reservation_id)
                raise
            if not reserved:
                raise quality_engine.QualityUnavailable()
            quality.update(reservation_id=reservation_id, reservation_db=chat.db)
        system += "\n[Speech plan]\n" + speech_plan["directive"]
        system += "\n[Established context]\n" + json.dumps({
            "query": text, "known_facts": context["known_facts"],
            "established_life": context["established_life"],
            "permitted_new_details": facts,
            "external_information": context.get("external_information"),
            "external_information_rules": context.get("external_information_rules"),
            "world_event_awareness": context.get("world_event_awareness"),
        }, ensure_ascii=False, default=str)
        system += "\nOnly introduce the permitted new details, in their supplied wording. Do not invent other facts."
    messages = [{"role": "system", "content": system}, *history[-20:]]
    if not messages or messages[-1].get("role") != "user" or messages[-1].get("content") != text:
        messages.append({"role": "user", "content": text})
    sentences: asyncio.Queue = asyncio.Queue(maxsize=4)

    async def produce() -> None:
        from app.llm.roles import for_role

        buffer = ""
        try:
            async with asyncio.timeout(25):
                async for delta in for_role(llm, "writer").stream_chat(
                    messages, temperature=.65, max_tokens=220,
                    extra={"thinking": {"type": "disabled"}},
                ):
                    buffer += delta or ""
                    ready, buffer = _split_ready_sentences(buffer, min_chars=1, max_chars=90)
                    for sentence in ready:
                        await sentences.put(sentence)
                if buffer.strip():
                    await sentences.put(buffer.strip())
            await sentences.put(None)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await sentences.put(exc)

    producer = asyncio.create_task(produce(), name="call-model-reader")
    emitted = 0
    try:
        while True:
            sentence = await sentences.get()
            if sentence is None:
                break
            if isinstance(sentence, Exception):
                raise RuntimeError("model-unavailable") from sentence
            display, speech = split_emotion(sentence)
            if not display:
                continue
            if not _matches_language(display, language):
                raise RuntimeError("wrong-language")
            synthesis = chat._synth_sentence(speech, friend, out_dir=audio_dir) if audio_dir else chat._synth_sentence(speech, friend)
            audio = await asyncio.wait_for(synthesis, timeout=12)
            if not audio or not audio.get("url"):
                raise RuntimeError("speech-unavailable")
            yield {**audio, "text": display, "index": emitted, "quality": quality}
            emitted += 1
        if emitted == 0:
            raise RuntimeError("empty-reply")
    finally:
        producer.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await producer
        if quality.get("reservation_id") and emitted == 0:
            await asyncio.to_thread(character_reservations.release_details, chat.db, reservation_id)
