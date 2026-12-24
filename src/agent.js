// The farm agent loop: model -> tool calls -> tool results -> model, until
// a final answer or the step budget runs out. No shell, no file editing,
// no browser — only farm tools. That restriction is the point.

import { ToolError } from "./util.js";
import { SYSTEM_PROMPT } from "./prompts.js";
import { buildToolRegistry } from "./tools.js";

export async function runAgent({
  client,
  prompt,
  history = [],
  tools: registry = null,
  maxSteps = 8,
  onEvent = null,
  systemPrompt = SYSTEM_PROMPT,
  temperature = 0.2,
}) {
  const tools = registry || buildToolRegistry();
  const definitions = tools.definitions();
  const messages = [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: prompt },
  ];

  const toolCallLog = [];
  let steps = 0;

  while (steps < maxSteps) {
    steps++;
    onEvent?.({ type: "step", step: steps });
    const message =
      typeof client.chatStream === "function"
        ? await client.chatStream(messages, {
            tools: definitions,
            temperature,
            onToken: (text) => onEvent?.({ type: "token", text }),
          })
        : await client.chat(messages, { tools: definitions, temperature });
    if (message.tool_calls?.length) {
      messages.push({
        role: "assistant",
        content: message.content ?? null,
        tool_calls: message.tool_calls,
      });
      for (const call of message.tool_calls) {
        const name = call.function?.name || "";
        let args = {};
        try {
          args = JSON.parse(call.function?.arguments || "{}");
        } catch {
          args = {};
        }
        onEvent?.({ type: "tool_call", name, args });
        let result;
        try {
          result = await tools.call(name, args);
        } catch (err) {
          result = {
            ok: false,
            error: err?.message || String(err),
            code: err?.code || "tool_error",
          };
        }
        toolCallLog.push({ name, args, result });
        onEvent?.({ type: "tool_result", name, args, result });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name,
          content: JSON.stringify(result),
        });
      }
      continue;
    }
    const answer = typeof message.content === "string" ? message.content : "";
    if (!answer.trim()) {
      throw new ToolError("Model returned no content and no tool calls", "empty_response");
    }
    return { answer, steps, toolCalls: toolCallLog, messages };
  }
  throw new ToolError(`Agent stopped: exceeded ${maxSteps} tool steps without a final answer`, "max_steps");
}

/** Convenience one-shot: build a client from env, run one prompt. */
export async function ask(prompt, opts = {}) {
  const { LLMClient, defaultConfig } = await import("./client.js");
  const cfg = defaultConfig();
  const client = new LLMClient({ ...cfg, ...opts.client });
  return runAgent({ client, prompt, ...opts.agent });
}
