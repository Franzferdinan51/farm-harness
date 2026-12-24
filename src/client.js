// OpenAI-compatible chat client.
// Defaults to a local LM Studio server (like grok-local), but any
// OpenAI-compatible endpoint works: Ollama, OpenRouter, vLLM, etc.

import { ToolError } from "./util.js";
import { resolveConfig } from "./config.js";
import { normalizeUsage } from "./usage.js";

export function defaultConfig(env = process.env) {
  return resolveConfig({ env });
}

/**
 * Accumulate one streamed delta into an accumulator object.
 * Content concatenates; tool_calls accumulate by `index` (id, name, and
 * arguments arrive in separate chunks). Exported for unit tests.
 */
export function accumulateDelta(acc, delta) {
  if (!delta) return acc;
  if (typeof delta.content === "string" && delta.content) acc.content += delta.content;
  if (Array.isArray(delta.tool_calls)) {
    for (const tc of delta.tool_calls) {
      const idx = tc.index ?? 0;
      acc.tool_calls ??= [];
      acc.tool_calls[idx] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
      const slot = acc.tool_calls[idx];
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.function.name = tc.function.name;
      if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
    }
  }
  return acc;
}

/** Combine a timeout with an optional caller AbortSignal. */
function withTimeout(timeoutMs, external, controller) {
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  return () => {
    clearTimeout(timer);
    if (external) external.removeEventListener("abort", onAbort);
  };
}

function abortError(external, timeoutMs) {
  if (external?.aborted) {
    const err = new ToolError("Request cancelled", "aborted");
    err.aborted = true;
    return err;
  }
  return new ToolError(`LLM request timed out after ${timeoutMs}ms`, "timeout");
}

export class LLMClient {
  constructor({ baseUrl, apiKey = "", model = "", timeoutMs = 120000, streamUsage = true } = {}) {
    this.baseUrl = (baseUrl || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.streamUsage = streamUsage;
  }

  headers() {
    const h = { "Content-Type": "application/json" };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async ping() {
    // Any endpoint should answer this; LM Studio also exposes /api/v0/models.
    const res = await this.#fetch(`${this.baseUrl}/models`, { method: "GET" });
    if (!res.ok) throw new ToolError(`Model endpoint HTTP ${res.status} at ${this.baseUrl}`, "llm_unreachable");
    return await res.json();
  }

  /**
   * List models for the /model command. Returns [{ id, state, type, vision }].
   * Prefers LM Studio's /api/v0/models (has loaded state + type), falls back
   * to the plain /v1/models catalog.
   */
  /** LM Studio native model list (/api/v0/models), trying /v1 and root paths. */
  async apiV0Models() {
    const root = this.baseUrl.replace(/\/v1\/?$/, "");
    for (const url of [`${this.baseUrl}/api/v0/models`, `${root}/api/v0/models`]) {
      try {
        const res = await this.#fetch(url, { method: "GET" });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data?.data)) return data.data;
        }
      } catch {
        /* try next path */
      }
    }
    return null;
  }

  async listModels() {
    try {
      const list = await this.apiV0Models();
      if (list) {
        return list
          .filter((m) => m.type !== "embeddings" && !/audio_tokenizer/i.test(m.id || ""))
          .map((m) => ({
            id: m.id,
            state: m.state || "",
            type: m.type || "",
            vision: m.type === "vlm" || Boolean(m.vision) || Boolean(m.architecture?.vision),
          }));
      }
    } catch {
      /* fall through to /v1/models */
    }
    const data = await this.ping();
    const list = Array.isArray(data?.data) ? data.data : [];
    return list
      .filter((m) => !/embed/i.test(m.id || ""))
      .map((m) => ({ id: m.id, state: "available", type: "", vision: false }));
  }

  /**
   * Pick a chat model when FARM_MODEL is unset.
   * LM Studio: prefer a *loaded* llm/vlm from /api/v0/models.
   * Fallback: first /v1/models entry that is not an embedding model.
   */
  async discoverModel() {
    if (this.model) return this.model;
    try {
      const list = await this.apiV0Models();
      if (list) {
        const loaded = list.filter(
          (m) => m.state === "loaded" && m.type !== "embeddings" && !/audio_tokenizer/i.test(m.id || ""),
        );
        if (loaded.length) {
          this.model = loaded[0].id;
          return this.model;
        }
      }
    } catch {
      /* fall through to /v1/models */
    }
    const data = await this.ping();
    const list = Array.isArray(data?.data) ? data.data : [];
    const chat = list.find((m) => !/embed/i.test(m.id || ""));
    if (!chat) throw new ToolError("No chat model found at endpoint. Set FARM_MODEL.", "no_model");
    this.model = chat.id;
    return this.model;
  }

  async chat(messages, { tools = null, temperature = 0.2, signal = null } = {}) {
    if (!this.model) await this.discoverModel();
    const body = {
      model: this.model,
      messages,
      temperature,
      stream: false,
    };
    if (tools?.length) body.tools = tools;
    const res = await this.#fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ToolError(`Chat endpoint HTTP ${res.status}: ${text.slice(0, 300)}`, "llm_error");
    }
    const data = await res.json();
    const choice = data?.choices?.[0];
    if (!choice?.message) throw new ToolError("Malformed chat response: no choices[0].message", "llm_error");
    const usage = normalizeUsage(data.usage);
    return usage ? { ...choice.message, usage } : choice.message;
  }

  /**
   * Streaming chat completion. Reads SSE `data:` events, accumulates the
   * assistant message, and calls onToken for each content delta. Returns
   * the assembled message ({ role, content, tool_calls?, usage? }), same shape
   * as chat(). Falls back to a plain JSON response if the server ignores
   * stream:true.
   */
  async chatStream(messages, { tools = null, temperature = 0.2, onToken = null, onUsage = null, signal = null } = {}) {
    if (!this.model) await this.discoverModel();
    const buildBody = (includeUsage) => {
      const body = { model: this.model, messages, temperature, stream: true };
      if (tools?.length) body.tools = tools;
      if (includeUsage) body.stream_options = { include_usage: true };
      return body;
    };

    const controller = new AbortController();
    const cleanup = withTimeout(this.timeoutMs, signal, controller);
    try {
      const post = (includeUsage) =>
        fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(buildBody(includeUsage)),
          signal: controller.signal,
        });
      let res = await post(this.streamUsage);
      // Some OpenAI-compatible servers reject unknown stream_options with a 400.
      if (!res.ok && this.streamUsage && (res.status === 400 || res.status === 422)) {
        const text = await res.text().catch(() => "");
        if (/stream_options/i.test(text)) {
          res = await post(false);
        } else {
          throw new ToolError(`Chat endpoint HTTP ${res.status}: ${text.slice(0, 300)}`, "llm_error");
        }
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new ToolError(`Chat endpoint HTTP ${res.status}: ${text.slice(0, 300)}`, "llm_error");
      }
      if (!res.body) throw new ToolError("Streaming response had no body", "llm_error");
      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const data = await res.json();
        const choice = data?.choices?.[0];
        if (!choice?.message) throw new ToolError("Malformed chat response: no choices[0].message", "llm_error");
        const usage = normalizeUsage(data.usage);
        if (usage) onUsage?.(usage);
        return usage ? { ...choice.message, usage } : choice.message;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let done = false;
      const acc = { content: "" };
      let usage = null;
      const handleEvent = (text) => {
        for (const line of text.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") { done = true; return; }
          let obj;
          try { obj = JSON.parse(payload); } catch { continue; }
          if (obj?.usage) {
            usage = normalizeUsage(obj.usage) || usage;
            if (usage) onUsage?.(usage);
          }
          const delta = obj?.choices?.[0]?.delta;
          if (delta?.content) onToken?.(delta.content);
          accumulateDelta(acc, delta);
        }
      };
      while (!done) {
        const { done: streamDone, value } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let sep;
        while (!done && (sep = buffer.indexOf("\n\n")) !== -1) {
          const eventText = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          handleEvent(eventText);
        }
      }
      if (buffer.trim() && !done) handleEvent(buffer);
      const message = { role: "assistant", content: acc.content || null };
      if (acc.tool_calls?.length) message.tool_calls = acc.tool_calls;
      if (usage) message.usage = usage;
      return message;
    } catch (err) {
      if (err instanceof ToolError) {
        if (err.code === "timeout" && signal?.aborted) throw abortError(signal, this.timeoutMs);
        throw err;
      }
      if (err?.name === "AbortError" || controller.signal.aborted) throw abortError(signal, this.timeoutMs);
      throw new ToolError(`LLM request failed: ${err.message}`, "llm_unreachable");
    } finally {
      cleanup();
    }
  }

  async #fetch(url, init = {}) {
    const { signal: external = null, ...rest } = init;
    const ctrl = new AbortController();
    const cleanup = withTimeout(this.timeoutMs, external, ctrl);
    try {
      return await fetch(url, { ...rest, signal: ctrl.signal });
    } catch (err) {
      if (err?.name === "AbortError" || ctrl.signal.aborted) throw abortError(external, this.timeoutMs);
      throw new ToolError(`LLM request failed: ${err.message}`, "llm_unreachable");
    } finally {
      cleanup();
    }
  }
}
