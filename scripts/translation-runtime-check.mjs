import assert from "node:assert/strict";

let onMessage;
let onSettings;
let enabled = false;
let finishChunk;
const calls = [];
const streamed = [];
const ignored = { addListener() {} };
global.chrome = {
  storage: {
    onChanged: { addListener(listener) { onSettings = listener; } },
    local: { async get() { return { hoverTransPort: {
      enabled, nativeHostUpdateAutoCheck: false, provider: "claude"
    } }; } }
  },
  tabs: {
    onRemoved: ignored,
    sendMessage(tabId, message, done) { streamed.push({tabId, message}); done(); }
  },
  action: { setBadgeText() {} },
  alarms: { onAlarm: ignored },
  runtime: {
    onStartup: ignored, onInstalled: ignored,
    onMessage: { addListener(listener) { onMessage = listener; } },
    sendNativeMessage(_host, request, done) {
      calls.push(request.type);
      const base = { requestId: request.requestId, ok: true };
      if (request.type === "HOST_INFO") {
        done({ ...base, type: "HOST_INFO_RESULT", hostVersion: "test", bridgeVersion: "test", protocolVersion: 3 });
      } else if (request.type === "TRANSLATE_SUBTITLES") {
        finishChunk = () => done({ ...base, type: "SUBTITLE_TRANSLATE_RESULT",
          provider: "claude", elapsedMs: 1, cached: false,
          cues: request.cues.map(cue => ({ ...cue, translatedText: "번역" })) });
      } else if (request.type === "WRITE_SUBTITLE_TRANSLATION_CACHE") {
        done({ ...base, type: "SUBTITLE_CACHE_WRITE_RESULT" });
      } else {
        throw new Error("Unexpected native call " + request.type);
      }
    }
  }
};
await import("../dist/background/service-worker.js");

const send = (message, tabId = 7) => new Promise(resolve => {
  onMessage(message, { tab: { id: tabId } }, resolve);
});
const flush = () => new Promise(resolve => setImmediate(resolve));
const input = {
  type: "TRANSLATE_SUBTITLE_TRACK", requestId: "test", videoId: "video", provider: "claude",
  model: "haiku", targetLang: "Korean", sourceTrackIdentity: "track", sourceTimelineHash: "hash",
  promptVersion: 1, cacheEnabled: true,
  cues: [0, 60000].map(startMs => ({
    id: String(startMs), startMs, endMs: startMs + 1000, text: "Hello"
  }))
};
for (const request of [
  input, { ...input, type: "GET_SUBTITLE_TRANSLATION_CACHE" },
  { type: "TRANSLATE_CURRENT_TARGET", requestId: "text", target: { text: "Hello" } }
]) {
  assert.equal((await send(request)).error, "TRANSLATION_CANCELED");
}
assert.deepEqual(calls, [], "disabled extension must not contact the native helper");

enabled = true;
for (const reason of ["navigation", "disable", "success"]) {
  calls.length = streamed.length = 0;
  const pending = send(input);
  await flush();
  assert.deepEqual(calls, ["HOST_INFO", "TRANSLATE_SUBTITLES"]);
  if (reason === "navigation") {
    await send({ type: "CANCEL_SUBTITLE_TRANSLATION", requestId: input.requestId });
  } else if (reason === "disable") {
    onSettings({ hoverTransPort: { newValue: { enabled: false } } }, "local");
  } else {
    onSettings({ hoverTransPort: {
      oldValue: { enabled: true }, newValue: { enabled: true, triggerHotkey: { kind: "modifier", code: "AltLeft" } }
    } }, "local");
    await send({ type: "CANCEL_SUBTITLE_TRANSLATION", requestId: input.requestId }, 9);
    await send({ type: "CANCEL_SUBTITLE_TRANSLATION", requestId: "stale" });
  }
  finishChunk();
  await flush();
  if (reason === "success") {
    assert.equal(calls.filter(type => type === "TRANSLATE_SUBTITLES").length, 2);
    finishChunk();
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(result.cues.length, 2);
    assert.equal(calls.at(-1), "WRITE_SUBTITLE_TRANSLATION_CACHE");
  } else {
    assert.equal((await pending).error, "TRANSLATION_CANCELED");
    assert.deepEqual(calls, ["HOST_INFO", "TRANSLATE_SUBTITLES"]);
    assert.deepEqual(streamed.map(event => event.message.type), ["SUBTITLE_TRANSLATION_PROGRESS"]);
  }
}
console.log("translation-runtime-check: disabled, canceled and completed jobs passed.");
