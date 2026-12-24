import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { LLMClient, accumulateDelta } from "../src/client.js";
import { runAgent } from "../src/agent.js";
import { parseSlashCommand, wrapText } from "../src/tui.js";

test("accumulateDelta: content and split tool_call chunks assemble", () => {
  const acc = { content: "" };
  accumulateDelta(acc, { content: "Checking" });
  accumulateDelta(acc, { content: " the bed…" });
  accumulateDelta(acc, {
    tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bed_planner", arguments: '{"lengthFt": 4,' } }],
  });
  accumulateDelta(acc, {
    tool_calls: [{ index: 0, function: { arguments: ' "widthFt": 2}' } }],
  });
  assert.equal(acc.content, "Checking the bed…");
  assert.equal(acc.tool_calls.length, 1);
  assert.equal(acc.tool_calls[0].id, "call_1");
  assert.equal(acc.tool_calls[0].function.name, "bed_planner");
  assert.deepEqual(JSON.parse(acc.tool_calls[0].function.arguments), { lengthFt: 4, widthFt: 2 });
});

/** SSE server: first chat call streams a tool call in split chunks, second streams an answer. */
function sseServer() {
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        calls++;
        const parsed = JSON.parse(body);
        assert.equal(parsed.stream, true, "chatStream must request streaming");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const send = (delta) => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
        if (calls === 1) {
          send({ role: "assistant", content: "Checking" });
          send({ content: " the bed…" });
          send({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bed_planner", arguments: '{"lengthFt": 4,' } }] });
          send({ tool_calls: [{ index: 0, function: { arguments: ' "widthFt": 2, "spacingIn": 12, "rowSpacingIn": 12}' } }] });
        } else {
          // The tool result must be fed back before the final answer.
          assert.ok(parsed.messages.some((m) => m.role === "tool"), "tool result must be fed back");
          send({ role: "assistant", content: "A 4x2 ft bed fits " });
          send({ content: "8 tomato plants." });
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

test("chatStream: SSE deltas assemble into a message with tool calls", async () => {
  const { server, port } = await sseServer();
  try {
    const client = new LLMClient({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "mock-chat" });
    const tokens = [];
    const msg = await client.chatStream([{ role: "user", content: "How many tomatoes fit?" }], {
      onToken: (t) => tokens.push(t),
    });
    assert.equal(msg.content, "Checking the bed…");
    assert.deepEqual(tokens, ["Checking", " the bed…"]);
    assert.equal(msg.tool_calls.length, 1);
    assert.equal(msg.tool_calls[0].function.name, "bed_planner");
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), {
      lengthFt: 4, widthFt: 2, spacingIn: 12, rowSpacingIn: 12,
    });
  } finally {
    server.close();
  }
});

test("agent loop streams: uses chatStream when present, emits token + tool_result events", async () => {
  let calls = 0;
  const client = {
    async chatStream(messages, { onToken }) {
      calls++;
      if (calls === 1) {
        onToken("Looking up");
        onToken("…");
        return {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "c1",
            type: "function",
            function: { name: "bed_planner", arguments: JSON.stringify({ lengthFt: 4, widthFt: 2, spacingIn: 12, rowSpacingIn: 12 }) },
          }],
        };
      }
      return { role: "assistant", content: "A 4x2 ft bed fits 8 tomato plants." };
    },
  };
  const events = [];
  const result = await runAgent({ client, prompt: "How many tomatoes fit in a 4x2 bed?", onEvent: (ev) => events.push(ev) });
  assert.equal(result.answer, "A 4x2 ft bed fits 8 tomato plants.");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].result.plants, 8);
  assert.ok(events.some((e) => e.type === "token" && e.text === "Looking up"));
  assert.ok(events.some((e) => e.type === "tool_result" && e.name === "bed_planner"));
});

test("parseSlashCommand: names and args", () => {
  assert.deepEqual(parseSlashCommand("/weather Huber Heights, Ohio"), { name: "weather", args: "Huber Heights, Ohio" });
  assert.deepEqual(parseSlashCommand("/moon"), { name: "moon", args: "" });
  assert.deepEqual(parseSlashCommand("/MOON 2026-12-25"), { name: "moon", args: "2026-12-25" });
  assert.equal(parseSlashCommand("what should I plant?"), null);
  assert.equal(parseSlashCommand(""), null);
});

test("wrapText: wraps on word boundaries, keeps paragraphs", () => {
  const lines = wrapText("one two three four five", 9);
  assert.deepEqual(lines, ["one two", "three", "four five"]);
  assert.deepEqual(wrapText("a\n\nb", 10), ["a", "", "b"]);
});
