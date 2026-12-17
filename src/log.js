// One JSON object per line on stdout/stderr. Railway, Render and Fly all parse
// this format, so logs can be filtered by level, path, status or trip.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const min = LEVELS[(process.env.LOG_LEVEL || "info").toLowerCase()] ?? LEVELS.info;

function write(level, message, fields = {}) {
  if (LEVELS[level] < min) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, message, ...fields });
  if (LEVELS[level] >= LEVELS.warn) process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}

export const log = {
  debug: (m, f) => write("debug", m, f),
  info: (m, f) => write("info", m, f),
  warn: (m, f) => write("warn", m, f),
  error: (m, f) => write("error", m, f),
};

export function errorFields(err) {
  return { error: err?.message ?? String(err), stack: err?.stack?.split("\n").slice(0, 6).join(" | ") };
}
