import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { LLMClient } from "../src/client.js";
import { runAgent } from "../src/agent.js";
import { buildToolRegistry } from "../src/tools.js";

/** A scripted OpenAI-compatible server: first chat call asks for bed_planner,
 *  second returns a final answer. Also serves /api/v0/models and /v1/models. */
function scriptedServer() {
  let chatCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === "/api/v0/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          { id: "mock-embed", type: "embeddings", state: "loaded" },
          { id: "mock-chat", type: "llm", state: "loaded" },
        ],
      }));
      return;
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-chat" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        chatCalls++;
        const parsed = JSON.parse(body);
        assert.ok(parsed.tools?.length, "agent must send tool definitions");
        assert.ok(parsed.tools.some((t) => t.function?.name === "bed_planner"), "bed_planner must be offered");
        let message;
        if (chatCalls === 1) {
          message = {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "bed_planner", arguments: JSON.stringify({ lengthFt: 4, widthFt: 2, spacingIn: 12, rowSpacingIn: 12 }) },
              },
            ],
          };
        } else {
          // The tool result must be in the conversation before the final answer.
          const toolMsg = parsed.messages.find((m) => m.role === "tool");
          assert.ok(toolMsg, "tool result must be fed back to the model");
          const result = JSON.parse(toolMsg.content);
          assert.equal(result.plants, 8, "4ft x 2ft at 12x12in = 4 per row x 2 rows");
          message = { role: "assistant", content: "A 4x2 ft bed fits 8 tomato plants." };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message }] }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

test("agent loop: model calls a farm tool, result feeds back, final answer returned", async () => {
  const { server, port } = await scriptedServer();
  try {
    const client = new LLMClient({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "" });
    const discovered = await client.discoverModel();
    assert.equal(discovered, "mock-chat", "must skip the loaded embedding model");
    const result = await runAgent({ client, prompt: "How many tomatoes fit in a 4x2 bed?" });
    assert.equal(result.answer, "A 4x2 ft bed fits 8 tomato plants.");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "bed_planner");
    assert.equal(result.toolCalls[0].result.plants, 8);
  } finally {
    server.close();
  }
});

test("registry exposes only farm tools — no shell/code tools", () => {
  const names = buildToolRegistry().list.map((t) => t.name);
  for (const banned of ["bash", "shell", "run_command", "edit_file", "write_file", "browser", "web_browser"]) {
    assert.ok(!names.includes(banned), `${banned} must not exist`);
  }
  assert.ok(names.includes("weather_forecast"));
  assert.ok(names.includes("diagnose_plant"));
  assert.ok(names.includes("journal_add"));
});

test("unknown tool call surfaces as a tool error, not a crash", async () => {
  const registry = buildToolRegistry();
  await assert.rejects(() => registry.call("nope", {}), /Unknown tool/);
});
