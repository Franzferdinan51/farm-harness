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
