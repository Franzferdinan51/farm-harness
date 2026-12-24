// Tiny CLI flag parser: --key value pairs, plus known boolean flags.
const BOOLEAN_FLAGS = new Set([
  "json",
  "no-color",
  "quiet",
  "verbose",
  "help",
  "version",
  "no-stream",
  "plain",
  "yes",
  "no-setup",
]);

export function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else if (argv[i] === "-h") {
      flags.help = true;
    } else if (argv[i] === "-v") {
      flags.version = true;
    } else if (argv[i] === "-q") {
      flags.quiet = true;
    } else {
      positional.push(argv[i]);
    }
  }
  return { flags, positional };
}

export { BOOLEAN_FLAGS };
