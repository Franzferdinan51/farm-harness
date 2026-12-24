// Plain line-based REPL (readline). Used when stdout/stdin is not a terminal,
// when the TUI cannot start, or with `farm-harness repl --plain`.
// Shares slash commands with the TUI.

import { createInterface } from "node:readline";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runAgent } from "./agent.js";
import { buildSystemPrompt } from "./prompts.js";
import { parseSlashCommand, runSlashCommand, helpText } from "./commands.js";
import { createTheme, colorEnabled } from "./theme.js";
import { createSessionUsage, createUsage, mergeUsage, formatUsage, formatDuration } from "./usage.js";
import { journalPath } from "./journal-store.js";
import { VERSION } from "./version.js";
import { buildToolRegistry } from "./tools.js";

function stateDir() {
  return join(homedir(), ".farm-harness");
}

function historyFile(env = process.env) {
  return env.FARM_HISTORY || join(stateDir(), "history.json");
}

function loadHistory(path) {
  try {
    if (!existsSync(path)) return [];
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data) ? data.filter((x) => typeof x === "string").slice(-100) : [];
  } catch {
    return [];
  }
}

function saveHistory(path, list) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(list.slice(-100), null, 1) + "\n");
  } catch {
    /* non-fatal */
  }
}

function argSummary(args) {
  if (!args || typeof args !== "object") return "";
  const entries = Object.entries(args).slice(0, 3).map(([k, v]) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return `${k}=${s.length > 24 ? s.slice(0, 21) + "…" : s}`;
  });
  return entries.length ? ` (${entries.join(", ")})` : "";
}

/**
 * Run the plain REPL. Resolves when the user exits or stdin closes.
 */
export async function runRepl({
  client,
  cfg,
  input = process.stdin,
  output = process.stdout,
  journal = null,
  historyPath = null,
  color = null,
  prompt = "farm> ",
} = {}) {
  const jp = journal || journalPath();
  const theme = createTheme({ color: color === null ? colorEnabled(output) : color });
  const hpath = historyPath || historyFile();
  const terminal = Boolean(input.isTTY && output.isTTY);

  let model = client.model || "";
  let modelError = "";
  if (!model) {
    try {
      model = await client.discoverModel();
    } catch (err) {
      modelError = err.message;
    }
  }

  const savedHistory = loadHistory(hpath);
  const rl = createInterface({
    input,
    output,
    terminal,
    history: savedHistory.slice().reverse(),
    historySize: 500,
    prompt: "",
    removeHistoryDuplicates: true,
  });

  let toolCount = 0;
  try {
    toolCount = buildToolRegistry({ config: cfg }).list.length;
  } catch {
    toolCount = 0;
  }

  const conversation = [];
  const sessionUsage = createSessionUsage();
  const prompts = [];
  let lastPrompt = null;

  const print = (text) => output.write(text + "\n");
  const transcript = () => {
    if (!conversation.length) return null;
    try {
      const dir = join(stateDir(), "transcripts");
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const path = join(dir, `farm-${stamp}.md`);
      const lines = [`# Farm Harness transcript — ${new Date().toLocaleString()}`, `model: ${model || "unknown"} · endpoint: ${cfg.baseUrl}`, ""];
      for (const m of conversation) lines.push(`## ${m.role === "user" ? "You" : "Farm Harness"}\n\n${m.content}\n`);
      writeFileSync(path, lines.join("\n"));
      return path;
    } catch {
      return null;
    }
  };

  const ctx = {
    client,
    cfg,
    journalPath: jp,
    get model() {
      return model;
    },
    say: (kind, text) => {
      if (kind === "error") print(theme.red(`✗ ${text}`));
      else print(String(text));
    },
    clear: () => {
      if (output.isTTY) output.write("\x1b[2J\x1b[H");
    },
    newSession: () => {
      conversation.length = 0;
      lastPrompt = null;
      print("New conversation started.");
    },
    exit: () => rl.close(),
    retry: async () => {
      if (!lastPrompt) {
        print(theme.red("✗ Nothing to retry yet."));
        return;
      }
      await runTurn(lastPrompt, false);
    },
    saveTranscript: () => transcript(),
    setModel: async (id) => {
      client.model = id;
      model = id;
      modelError = "";
    },
    usage: () => sessionUsage,
    history: () => prompts,
  };

  async function runTurn(promptText, recordUser = true) {
    const history = conversation.slice();
    if (recordUser) {
      prompts.push(promptText);
      conversation.push({ role: "user", content: promptText });
    }
    const turnStart = Date.now();
    let streamed = false;
    let turnUsage = createUsage();
    let toolPrinted = false;
    const ensureNewline = () => {
      if (streamed) {
        output.write("\n");
        streamed = false;
      }
    };
    try {
      const result = await runAgent({
        client,
        prompt: promptText,
        history,
        systemPrompt: buildSystemPrompt(cfg),
        maxSteps: cfg.maxSteps,
        temperature: cfg.temperature,
        onEvent: (ev) => {
          if (ev.type === "token") {
            streamed = true;
            output.write(ev.text);
          } else if (ev.type === "tool_call") {
            ensureNewline();
            toolPrinted = true;
            print(theme.dim(`  ↳ ${ev.name}${argSummary(ev.args)}`));
          } else if (ev.type === "tool_result") {
            print(theme.dim(`    ${ev.result?.ok === false ? "✗" : "✓"} ${ev.name}${ev.ms != null ? ` (${formatDuration(ev.ms)})` : ""}`));
          } else if (ev.type === "step" && ev.step > 1) {
            ensureNewline();
            print(theme.dim(`  step ${ev.step}/${ev.maxSteps}`));
          } else if (ev.type === "usage") {
            turnUsage = ev.usage;
          }
        },
      });
      ensureNewline();
      if (!streamed) print(result.answer);
      conversation.push({ role: "assistant", content: result.answer });
      mergeUsage(sessionUsage, result.usage || turnUsage);
      sessionUsage.turns += 1;
      sessionUsage.toolCalls += result.toolCalls.length;
      print(
        theme.dim(
          `  ✓ ${result.toolCalls.length} tool call${result.toolCalls.length === 1 ? "" : "s"} · ${formatDuration(Date.now() - turnStart)} · ${formatUsage(result.usage || turnUsage)}`,
        ),
      );
      print("");
      void toolPrinted;
      return { ok: true, answer: result.answer };
    } catch (err) {
      ensureNewline();
      mergeUsage(sessionUsage, err?.usage || turnUsage);
      sessionUsage.turns += 1;
      if (err?.aborted || err?.code === "aborted") {
        print(theme.dim("Cancelled."));
      } else {
        print(theme.red(`✗ ${err?.message || String(err)}`));
      }
      print("");
      return { ok: false, error: err };
    }
  }

  print(
    `${theme.paint(["bold", "brightGreen"], "🌱 Farm Harness")} ${theme.dim(`v${VERSION}`)} ${theme.dim("·")} ${theme.cyan(model || "no model")} ${theme.dim("·")} ${theme.dim(cfg.baseUrl)} ${theme.dim(`· ${toolCount} tools`)}`,
  );
  if (modelError) print(theme.dim(`model discovery: ${modelError} — /doctor to check`));
  print(theme.dim("Plain REPL — /help for commands, /exit to leave."));
  print("");
  if (terminal) output.write(theme.green(prompt));

  for await (const raw of rl) {
    const line = String(raw).trim();
    if (!line) {
      if (terminal) output.write(theme.green(prompt));
      continue;
    }
    if (line === "exit" || line === "quit" || line === ":q") break;
    const slash = parseSlashCommand(line);
    if (slash) {
      try {
        await runSlashCommand(slash, ctx);
      } catch (err) {
        print(theme.red(`✗ ${err?.message || String(err)}`));
      }
      if (terminal && !rl.closed) output.write(theme.green(prompt));
      continue;
    }
    lastPrompt = line;
    await runTurn(line);
    if (terminal && !rl.closed) output.write(theme.green(prompt));
  }

  rl.close();
  // Merge readline's session history (newest first) back into the saved file.
  const session = (rl.history || []).slice().reverse().filter((x) => typeof x === "string" && x.trim());
  const merged = [];
  for (const item of [...savedHistory, ...prompts, ...session]) {
    if (item && merged[merged.length - 1] !== item) merged.push(item);
  }
  saveHistory(hpath, merged.slice(-100));
  return { model, usage: sessionUsage, prompts };
}

export { helpText, stateDir };
