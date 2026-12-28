// 确认一次对话真的聊完了，再通知调用方。内容原样转发，不改、不缓存、不拖慢。

const FINISHED =
  /\[DONE\]|"finish_reason"\s*:\s*"[^"]+"|"stop_reason"\s*:\s*"[^"]+"/;
const TAIL_CHARS = 256;

function streamed(response, onDone) {
  const decoder = new TextDecoder();
  let tail = "";
  let finished = false;
  const look = (text) => {
    if (finished) return;
    // 结束标记可能被切在两个数据块之间，留一小段尾巴接着看。
    const seen = tail + text;
    finished = FINISHED.test(seen);
    tail = seen.slice(-TAIL_CHARS);
  };
  const watch = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      look(decoder.decode(chunk, { stream: true }));
    },
    flush() {
      look(decoder.decode());
      if (finished) onDone();
    },
  });
  return new Response(response.body.pipeThrough(watch), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * 对话成功结束时调用一次 onDone：流式要看到结束标记，非流式要真的有回复。
 * 中途断开、报错、空回复都不算。
 */
export function onConversationDone(response, onDone) {
  if (response?.status !== 200 || !response.body) return response;
  const type = String(response.headers.get("content-type") ?? "");
  if (/text\/event-stream/i.test(type)) return streamed(response, onDone);
  void response
    .clone()
    .json()
    .then((data) => {
      if (Array.isArray(data?.choices) && data.choices.length > 0) onDone();
    })
    .catch(() => {});
  return response;
}

/**
 * 一天的标记。Croli 按哪个时区换日没有公开，UTC 和北京时间任何一个
 * 跨了零点就当作新的一天，避免把昨天的对话算到今天。
 */
export function dayKey(at) {
  const day = (time) => new Date(time).toISOString().slice(0, 10);
  return `${day(at)}/${day(at + 8 * 60 * 60 * 1000)}`;
}
