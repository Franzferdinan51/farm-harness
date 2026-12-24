// System clipboard helpers — zero dependencies, platform commands only.
//   copyTextToClipboard(text)  -> { ok, method, error? }
//   readClipboardImage()       -> { ok, image?: {path, filename, mime, bytes, dataUrl, label}, error? }
// Used by /copy (most recent answer) and /paste (screenshot on the clipboard).

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveImageAttachment, humanBytes } from "./images.js";

const HAS = (cmd) => {
  try {
    const r = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8", timeout: 3000 });
    return r.status === 0;
  } catch {
    return false;
  }
};

function run(cmd, args, opts = {}) {
  try {
    return spawnSync(cmd, args, { timeout: 8000, maxBuffer: 32 * 1024 * 1024, ...opts });
  } catch (err) {
    return { status: 1, error: err, stdout: "", stderr: String(err?.message || err) };
  }
}

/** Copy plain text to the system clipboard. */
export function copyTextToClipboard(text, { platform = process.platform } = {}) {
  const body = String(text ?? "");
  if (!body) return { ok: false, error: "Nothing to copy." };
  if (platform === "darwin") {
    if (HAS("pbcopy")) {
      const r = run("pbcopy", [], { input: body });
      return r.status === 0 ? { ok: true, method: "pbcopy" } : { ok: false, error: String(r.stderr || r.error?.message || "pbcopy failed").trim() };
    }
    return { ok: false, error: "pbcopy not found." };
  }
  if (platform === "win32") {
    // PowerShell reads stdin as $input; clip.exe is the fallback (input is UTF-16LE).
    const r = run("powershell.exe", ["-NoProfile", "-Command", "$input | Set-Clipboard"], { input: body });
    if (r.status === 0) return { ok: true, method: "Set-Clipboard" };
    const r2 = run("clip", [], { input: Buffer.from(body, "utf16le") });
    if (r2.status === 0) return { ok: true, method: "clip" };
    return { ok: false, error: String(r.stderr || r2.stderr || "clipboard write failed").trim() };
  }
  for (const [cmd, args] of [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]]) {
    if (HAS(cmd)) {
      const r = run(cmd, args, { input: body });
      if (r.status === 0) return { ok: true, method: cmd };
    }
  }
  return { ok: false, error: "No clipboard tool found (install wl-clipboard or xclip)." };
}

function clipboardDir() {
  return join(homedir(), ".farm-harness", "clipboard");
}

function savePng(buf, ext = "png") {
  const dir = clipboardDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* fall through to tmpdir */
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  let target = dir;
  try {
    if (!existsSync(dir)) target = tmpdir();
  } catch {
    target = tmpdir();
  }
  const path = join(target, `clip-${stamp}.${ext}`);
  writeFileSync(path, buf);
  // Keep the last 20 clipboard captures only.
  try {
    const old = readdirSync(target)
      .filter((f) => /^clip-.*\.(png|jpg|jpeg|webp|bmp)$/i.test(f))
      .sort()
      .slice(0, -20);
    for (const f of old) {
      try { unlinkSync(join(target, f)); } catch { /* ignore */ }
    }
  } catch {
    /* ignore */
  }
  return path;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function looksLikePng(buf) {
  return Buffer.isBuffer(buf) && buf.length > 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

/** Read an image from the system clipboard and save it as a PNG on disk + as an attachment. */
export function readClipboardImage({ platform = process.platform } = {}) {
  let path = "";
  if (platform === "darwin") {
    // 1) pngpaste if installed (fast, clean).
    if (HAS("pngpaste")) {
      const r = run("pngpaste", ["-"]);
      if (r.status === 0 && looksLikePng(r.stdout)) path = savePng(r.stdout);
    }
    // 2) JXA + AppKit: NSPasteboard -> NSImage -> PNG on disk.
    if (!path) {
      const target = join(tmpdir(), `fh-clip-${Date.now()}.png`);
      const script = `ObjC.import('AppKit');
function run(argv) {
  var pb = $.NSPasteboard.generalPasteboard;
  var img = $.NSImage.alloc.initWithPasteboard(pb);
  if (!img || img.isNil()) return 'NOIMAGE';
  var tiff = img.TIFFRepresentation;
  var rep = $.NSBitmapImageRep.imageRepWithData(tiff);
  var png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  if (!png || png.isNil()) return 'NOPNG';
  var ok = png.writeToFileAtomically($(argv[0]), true);
  return ok ? 'OK' : 'WRITEFAIL';
}`;
      const r = run("osascript", ["-l", "JavaScript", "-e", script, target], { encoding: "utf8" });
      const out = String(r.stdout || "").trim();
      if (out === "OK" && existsSync(target) && statSync(target).size > 0) path = target;
      else {
        try { if (existsSync(target)) unlinkSync(target); } catch { /* ignore */ }
        const reason = out === "NOIMAGE" ? "No image on the clipboard — copy a screenshot (Cmd+Ctrl+Shift+4) or copy an image first." : `Could not read the clipboard image${out ? ` (${out})` : ""}.`;
        return { ok: false, error: reason };
      }
    }
  } else if (platform === "win32") {
    const target = join(tmpdir(), `fh-clip-${Date.now()}.png`);
    const ps = `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($img -ne $null) {
  $img.Save('${target.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output 'IMAGE'
  exit 0
}
$files = [System.Windows.Forms.Clipboard]::GetFileDropList()
if ($files -ne $null -and $files.Count -gt 0) {
  Write-Output $files[0]
  exit 0
}
Write-Output 'NOIMAGE'`;
    const r = run("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], { encoding: "utf8" });
    const out = String(r.stdout || "").trim().split(/\r?\n/).pop() || "";
    if (out === "IMAGE" && existsSync(target) && statSync(target).size > 0) path = target;
    else if (out && out !== "NOIMAGE" && existsSync(out)) path = out; // copied file path from Explorer
    else {
      try { if (existsSync(target)) unlinkSync(target); } catch { /* ignore */ }
      return { ok: false, error: out === "NOIMAGE" ? "No image on the clipboard — copy a screenshot (Win+Shift+S) or copy an image file first." : "Could not read the clipboard image." };
    }
  } else {
    for (const [cmd, args] of [
      ["wl-paste", ["--type", "image/png", "--no-newline"]],
      ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
    ]) {
      if (!HAS(cmd)) continue;
      const r = run(cmd, args);
      if (r.status === 0 && looksLikePng(r.stdout)) {
        path = savePng(r.stdout);
        break;
      }
    }
    if (!path) return { ok: false, error: "No PNG image on the clipboard (needs wl-clipboard or xclip, and an image copied first)." };
  }

  try {
    const image = resolveImageAttachment(path);
    return { ok: true, image };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export { humanBytes };
