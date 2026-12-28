import test from "node:test";
import assert from "node:assert/strict";

import { dayKey, onConversationDone } from "../src/conversation.mjs";

function sse(chunks, { fail = false } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (fail) controller.error(new Error("cut off"));
      else controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "r1" },
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a finished stream counts once and passes through unchanged", async () => {
  let done = 0;
  const chunks = ['data: {"choices":[{"delta":{"content":"你好"}}]}\n\n', "data: [DO", "NE]\n\n"];
  const response = onConversationDone(sse(chunks), () => {
    done += 1;
  });
  assert.equal(response.headers.get("x-request-id"), "r1");
  assert.equal(await response.text(), chunks.join(""));
  await settle();
  assert.equal(done, 1);
});

test("a stream that never says it finished, breaks or is given up does not count", async () => {
  let done = 0;
  const count = () => {
    done += 1;
  };
  const open = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n';
  await onConversationDone(sse([open]), count).text();
  await assert.rejects(onConversationDone(sse([open], { fail: true }), count).text());
  await onConversationDone(sse([open, "data: [DONE]\n\n"]), count).body.cancel();
  await settle();
  assert.equal(done, 0);
});

test("the day turns at midnight in UTC and in Beijing", () => {
  const at = (text) => dayKey(Date.parse(text));
  assert.equal(at("2026-12-10T01:00:00Z"), at("2026-12-10T15:59:00Z"));
  assert.notEqual(at("2026-12-10T15:59:00Z"), at("2026-12-10T16:00:00Z"));
  assert.notEqual(at("2026-12-10T23:59:00Z"), at("2026-12-11T00:00:00Z"));
});
