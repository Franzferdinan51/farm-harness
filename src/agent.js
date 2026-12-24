// The farm agent loop: model -> tool calls -> tool results -> model, until
// a final answer or the step budget runs out. No shell, no file editing,
// no browser — only farm tools. That restriction is the point.

import { ToolError } from "./util.js";
import { SYSTEM_PROMPT } from "./prompts.js";
import { buildToolRegistry } from "./tools.js";
import { createUsage, addUsage, addCall, normalizeUsage, estimateTokens } from "./usage.js";
import { buildUserContent, imageErrorHint } from "./images.js";

function cancelled() {
  const err = new ToolError("Cancelled", "aborted");
  err.aborted = true;
  return err;
}

export async function runAgent({
  client,
  prompt,
  images = [],
  history = [],
  tools: registry = null,
  maxSteps = 8,
  onEvent = null,
  systemPrompt = SYSTEM_PROMPT,
  temperature = 0.2,
  signal = null,
}) {
  const startedAt = Date.now();
  const tools = registry || buildToolRegistry();
  const definitions = tools.definitions();
  const attached = Array.isArray(images) ? images.filter((i) => i && i.dataUrl) : [];
  const messages = [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: buildUserContent(prompt, attached) },
  ];

  const toolCallLog = [];
  const usage = createUsage();
  let steps = 0;

  const checkAbort = () => {
    if (signal?.aborted) throw cancelled();
  };

  while (steps < maxSteps) {
    checkAbort();
    steps++;
    onEvent?.({ type: "step", step: steps, maxSteps });

    let stepUsage = null;
    const onUsage = (u) => {
      const norm = normalizeUsage(u);
      if (norm) stepUsage = norm;
    };
    let message;
    try {
      message =
        typeof client.chatStream === "function"
          ? await client.chatStream(messages, {
              tools: definitions,
              temperature,
              onToken: (text) => onEvent?.({ type: "token", text }),
              onUsage,
              signal,
            })
          : await client.chat(messages, { tools: definitions, temperature, signal });
    } catch (err) {
      if (err?.aborted || err?.code === "aborted" || signal?.aborted) {
        const e = cancelled();
        e.usage = usage;
        e.toolCalls = toolCallLog;
        throw e;
      }
      const hint = imageErrorHint(err, attached.length);
      if (hint && !String(err?.message || "").includes("vision-capable")) {
        err.message = `${err.message} — ${hint}`;
      }
      err.images = attached.length;
      throw err;
    }
    if (!stepUsage && message.usage) stepUsage = normalizeUsage(message.usage);

    if (stepUsage) {
      addUsage(usage, stepUsage);
      addCall(usage);
    } else {
      // Server didn't report usage: estimate so the status line is still honest (~ marked).
      const promptText = messages
        .map((m) => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.filter((p) => p?.type === "text").map((p) => p.text).join(" ") : ""))
        .join("\n");
      const completionText =
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.tool_calls || "");
      addUsage(usage, {
        promptTokens: estimateTokens(promptText),
        completionTokens: estimateTokens(completionText),
        estimated: true,
      });
      addCall(usage);
    }
    onEvent?.({ type: "usage", usage: { ...usage }, stepUsage });

    if (message.tool_calls?.length) {
      messages.push({
        role: "assistant",
        content: message.content ?? null,
        tool_calls: message.tool_calls,
      });
      for (const call of message.tool_calls) {
        checkAbort();
        const name = call.function?.name || "";
        let args = {};
        try {
          args = JSON.parse(call.function?.arguments || "{}");
        } catch {
          args = {};
        }
        onEvent?.({ type: "tool_call", name, args, id: call.id });
        const t0 = Date.now();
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
        const ms = Date.now() - t0;
        toolCallLog.push({ name, args, result, ms });
        onEvent?.({ type: "tool_result", name, args, result, ms, id: call.id });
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
    return { answer, steps, toolCalls: toolCallLog, messages, usage, elapsedMs: Date.now() - startedAt, images: attached.length };
  }
  const err = new ToolError(`Agent stopped: exceeded ${maxSteps} tool steps without a final answer`, "max_steps");
  err.usage = usage;
  err.toolCalls = toolCallLog;
  throw err;
}

/** Convenience one-shot: build a client from env, run one prompt. */
export async function ask(prompt, opts = {}) {
  const { LLMClient, defaultConfig } = await import("./client.js");
  const cfg = defaultConfig();
  const client = new LLMClient({ ...cfg, ...opts.client });
  return runAgent({ client, prompt, ...opts.agent });
}
