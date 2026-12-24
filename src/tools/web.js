// Minimal web tools: fetch a page as clean text, and best-effort search.
// Deliberately small — this harness is not a browser agent.

import { fetchText, ToolError } from "../util.js";

export function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export async function webFetch(url) {
  if (!/^https?:\/\//i.test(url)) throw new ToolError("web_fetch needs an http(s) URL", "bad_args");
  const html = await fetchText(url, { headers: { "User-Agent": "farm-harness/0.1" } });
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || "";
  const text = stripHtml(html).slice(0, 8000);
  return { ok: true, source: "web_fetch", url, title, text, chars: text.length };
}

function decodeBingRedirect(href) {
  // Bing wraps result URLs in /ck/a?...&u=a1<base64-of-url>&...
  try {
    const u = new URL(href.replace(/&amp;/g, "&"), "https://www.bing.com");
    const encoded = u.searchParams.get("u");
    if (encoded && encoded.startsWith("a1")) {
      const decoded = Buffer.from(encoded.slice(2), "base64").toString("utf8");
      if (/^https?:\/\//.test(decoded)) return decoded;
    }
  } catch { /* keep raw href */ }
  return href;
}

function parseBing(html) {
  const results = [];
  const re = /<h2><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/g;
  let m;
  while ((m = re.exec(html)) && results.length < 8) {
    const snippetMatch = html.slice(m.index).match(/<p class="b_lineclamp2"[^>]*>([\s\S]*?)<\/p>/);
    results.push({
      title: stripHtml(m[2]),
      url: decodeBingRedirect(m[1]),
      snippet: snippetMatch ? stripHtml(snippetMatch[1]) : "",
    });
  }
  return results;
}

async function wikipediaSearch(query) {
  const params = new URLSearchParams({
    action: "query",
    list: "search",
    srsearch: query,
    format: "json",
    srlimit: "5",
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params}`, {
    headers: { "User-Agent": "farm-harness/0.1 (local farm assistant)" },
  });
  return (data.query?.search || []).map((r) => ({
    title: r.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, "_"))}`,
    snippet: stripHtml(r.snippet || ""),
  }));
}

export async function webSearch(query) {
  // Bing HTML first (verified working from Node), Wikipedia API as fallback.
  // If both fail, say so instead of pretending.
  const params = new URLSearchParams({ q: query });
  try {
    const html = await fetchText(`https://www.bing.com/search?${params}`, {
      headers: { "User-Agent": "Mozilla/5.0 (farm-harness/0.1)" },
    });
    const results = parseBing(html);
    if (results.length) return { ok: true, source: "Bing", query, results };
    throw new Error("no results parsed");
  } catch (bingErr) {
    try {
      const results = await wikipediaSearch(query);
      if (results.length) return { ok: true, source: "Wikipedia", query, results, note: `Bing search unavailable (${bingErr.message}); fell back to Wikipedia.` };
    } catch { /* fall through */ }
    return {
      ok: false,
      source: "web",
      query,
      error: `Search unavailable: ${bingErr.message}`,
      hint: "Use web_fetch with a known URL, or answer from the farm tools (weather, crop, diagnosis).",
    };
  }
}
