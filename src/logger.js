// One JSON line per important event. Never log tokens, invite codes, or message bodies.
const SENSITIVE = /token|secret|code|initdata|hash|api_?key/i;

export function log(event, fields = {}) {
  const safe = {};
  for (const [k, v] of Object.entries(fields)) {
    if (SENSITIVE.test(k)) continue;
    safe[k] = v;
  }
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, ...safe }) + '\n');
}
