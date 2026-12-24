// OpenAI-compatible chat client.
// Defaults to a local LM Studio server (like grok-local), but any
// OpenAI-compatible endpoint works: Ollama, OpenRouter, vLLM, etc.

import { ToolError } from "./util.js";

export function defaultConfig(env = process.env) {
  return {
    baseUrl: (env.FARM_BASE_URL || "http://127.0.0.1:1234/v1").replace(/\/+$/, ""),
    apiKey: env.FARM_API_KEY || "",
    model: env.FARM_MODEL || "",
    timeoutMs: Number(env.FARM_TIMEOUT_MS || 120000),
    maxSteps: Number(env.FARM_MAX_STEPS || 8),
  };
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

export class LLMClient {
  constructor({ baseUrl, apiKey = "", model = "", timeoutMs = 120000 } = {}) {
    this.baseUrl = (baseUrl || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.model = model;
    this.timeoutMs = timeoutMs;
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
   * Pick a chat model when FARM_MODEL is unset.
   * LM Studio: prefer a *loaded* llm/vlm from /api/v0/models.
   * Fallback: first /v1/models entry that is not an embedding model.
   */
  async discoverModel() {
    if (this.model) return this.model;
    try {
      const res = await this.#fetch(`${this.baseUrl}/api/v0/models`, { method: "GET" });
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data?.data) ? data.data : [];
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

  async chat(messages, { tools = null, temperature = 0.2 } = {}) {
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
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ToolError(`Chat endpoint HTTP ${res.status}: ${text.slice(0, 300)}`, "llm_error");
    }
    const data = await res.json();
    const choice = data?.choices?.[0];
    if (!choice?.message) throw new ToolError("Malformed chat response: no choices[0].message", "llm_error");
    return choice.message;
  }

  /**
   * Streaming chat completion. Reads SSE `data:` events, accumulates the
   * assistant message, and calls onToken for each content delta. Returns
   * the assembled message ({ role, content, tool_calls? }), same shape
   * as chat(). Falls back to a plain JSON response if the server ignores
   * stream:true.
   */
  async chatStream(messages, { tools = null, temperature = 0.2, onToken = null } = {}) {
    if (!this.model) await this.discoverModel();
    const body = { model: this.model, messages, temperature, stream: true };
    if (tools?.length) body.tools = tools;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      if (err?.name === "AbortError") throw new ToolError(`LLM request timed out after ${this.timeoutMs}ms`, "timeout");
      throw new ToolError(`LLM request failed: ${err.message}`, "llm_unreachable");
    } finally {
      clearTimeout(timer);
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
      return choice.message;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;
    const acc = { content: "" };
    const handleEvent = (text) => {
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") { done = true; return; }
        let obj;
        try { obj = JSON.parse(payload); } catch { continue; }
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
    if (buffer.trim()) handleEvent(buffer);
    const message = { role: "assistant", content: acc.content || null };
    if (acc.tool_calls?.length) message.tool_calls = acc.tool_calls;
    return message;
  }

  async #fetch(url, init) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } catch (err) {
      if (err?.name === "AbortError") throw new ToolError(`LLM request timed out after ${this.timeoutMs}ms`, "timeout");
      throw new ToolError(`LLM request failed: ${err.message}`, "llm_unreachable");
    } finally {
      clearTimeout(timer);
    }
  }
}
