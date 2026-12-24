// Theme: a single palette for the TUI and coloured CLI output.
// Respects NO_COLOR / FORCE_COLOR / isTTY and --no-color.

const CODES = {
  bold: "1",
  dim: "2",
  italic: "3",
  underline: "4",
  inverse: "7",
  red: "31",
  green: "32",
  yellow: "33",
  blue: "34",
  magenta: "35",
  cyan: "36",
  white: "37",
  gray: "90",
  brightGreen: "92",
  brightCyan: "96",
  brightYellow: "93",
  brightRed: "91",
};

export function colorEnabled(stream = process.stdout, env = process.env) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return true;
  return Boolean(stream && stream.isTTY);
}

export function createTheme({ color = true } = {}) {
  const theme = { color: Boolean(color) };
  for (const [name, code] of Object.entries(CODES)) {
    theme[name] = (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  }
  /** Paint with several attributes at once: paint(["bold","green"], text). */
  theme.paint = (names, s) => {
    if (!color) return String(s);
    const codes = names.map((n) => CODES[n] || n).join(";");
    return `\x1b[${codes}m${s}\x1b[0m`;
  };
  theme.enabled = Boolean(color);
  return theme;
}

export const plainTheme = createTheme({ color: false });
