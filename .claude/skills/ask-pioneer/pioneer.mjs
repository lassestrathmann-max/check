#!/usr/bin/env node
// Pioneer ask helper — zero-dependency Node client for the Pioneer grounded-agent
// API. Subcommands: ask | agents | refresh. See SKILL.md. Pure functions are
// exported for unit testing; main() runs only when executed directly.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const DEFAULT_URL = "http://localhost:8080";

// ---------- pure: SSE parsing (ported from web/app.js:parseEvents) ----------

// Incrementally parse an SSE buffer. Returns the events fully delimited by a
// blank line and the unconsumed remainder.
export function parseSSEBuffer(buffer) {
  const events = [];
  let idx;
  while ((idx = buffer.indexOf("\n\n")) !== -1) {
    const raw = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 2);
    let event = "message";
    const data = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    events.push({ event, data: data.join("\n") });
  }
  return { events, rest: buffer };
}

// Feed an array of string chunks through the incremental parser and return all
// fully-delimited events (test + streaming helper).
export function collectEvents(chunks) {
  let buffer = "";
  const all = [];
  for (const chunk of chunks) {
    buffer += chunk;
    const { events, rest } = parseSSEBuffer(buffer);
    all.push(...events);
    buffer = rest;
  }
  return all;
}

// ---------- pure: events -> structured result ----------

// Reduce ordered SSE events into a structured result. Malformed JSON in a frame
// is skipped (mirrors web/app.js's per-event try/catch), never thrown.
export function eventsToResult(events) {
  const result = {
    mode: "single", ended: null, rounds: null, agent: null,
    answer: "", turns: [], summary: "", error: null, interrupted: false,
  };
  let current = null;        // open turn
  let lastModerator = null;  // most recent moderator turn (verdict target)
  let inSummary = false;
  let sawTurn = false;
  const parse = (d) => { try { return JSON.parse(d); } catch { return null; } };

  for (const { event, data } of events) {
    if (event === "turn_start") {
      const p = parse(data); if (!p) continue;
      sawTurn = true;
      result.mode = "debate";
      current = { agentId: p.agentId, agentName: p.agentName, round: p.round,
        role: p.role, text: "", isSummary: inSummary };
      result.turns.push(current);
      if (p.role === "moderator") lastModerator = current;
    } else if (event === "message") {
      if (current) current.text += data;
      else result.answer += data;
    } else if (event === "turn_end") {
      current = null;
    } else if (event === "verdict") {
      const p = parse(data); if (!p) continue;
      if (lastModerator) {
        lastModerator.verdict = p.verdict;
        if (p.reason !== undefined) lastModerator.reason = p.reason;
      }
    } else if (event === "summary_start") {
      inSummary = true;
    } else if (event === "summary_end") {
      inSummary = false;
    } else if (event === "done") {
      const p = parse(data) ?? {};
      result.ended = p.ended ?? null;
      result.rounds = p.rounds ?? null;
      if (p.agent !== undefined) result.agent = p.agent;
    } else if (event === "error") {
      const p = parse(data);
      result.error = p?.message ?? data;
      result.interrupted = true;
      if (current) { current.text += "\n[interrupted]"; current = null; }
    }
  }
  result.summary = result.turns.filter((t) => t.isSummary).map((t) => t.text).join("\n").trim();
  if (!sawTurn) result.mode = "single";
  return result;
}

// ---------- pure: result -> text ----------

export function renderText(result) {
  if (result.mode === "single") {
    const lines = [result.answer.trim()];
    if (result.error) lines.push(`\nError: ${result.error}`);
    if (result.agent) lines.push(`\nAnswered by ${result.agent}.`);
    return lines.join("\n");
  }
  const parts = [];
  for (const t of result.turns) {
    if (t.isSummary) continue;
    parts.push(`## ${t.agentName} · round ${t.round}`);
    parts.push(t.text.trim());
    if (t.verdict) parts.push(`verdict: ${t.verdict}${t.reason ? ` — ${t.reason}` : ""}`);
    parts.push("");
  }
  if (result.summary) { parts.push("## Summary"); parts.push(result.summary); parts.push(""); }
  if (result.error) parts.push(`Error: ${result.error}`);
  if (result.ended) {
    const label = result.ended === "consensus" ? "consensus"
      : result.ended === "cap" ? "round cap" : result.ended;
    parts.push(`Debate ended (${label}) after ${result.rounds} rounds.`);
  }
  return parts.join("\n");
}

// A result is complete only if a terminal frame was seen: a `done` (ended set)
// or an `error`. A stream that drops mid-flight leaves both null — the caller
// must treat that as a failure, never as a (blank) successful answer.
export function isComplete(result) {
  return result.error != null || result.ended != null;
}

// Parse a required-numeric CLI flag; throws a usage Error on non-finite input
// (so `--timeout foo` is a clear usage error, not an instant NaN-ms abort).
export function numericFlag(name, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number (got: ${raw})`);
  return n;
}

// ---------- pure: roster block ----------

function escapeCell(s) {
  return String(s).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

// Build the roster markdown table from the /api/agents `agents` array. The
// source is the local server's own trusted agent registry (id/name/description
// come from factory code, not user/corpus input), so cell text is escaped only
// for table layout (`|`, newlines), not against ROSTER-marker forgery.
export function buildRosterTable(agents) {
  const header = "| id | name | description |\n|----|------|-------------|";
  const rows = agents.map((a) => `| \`${a.id}\` | ${escapeCell(a.name)} | ${escapeCell(a.description)} |`);
  return [header, ...rows].join("\n");
}

// Ids currently listed in the SKILL.md roster block (for diff reporting).
export function extractRosterIds(skillMd) {
  const block = skillMd.match(/<!-- ROSTER:START -->([\s\S]*?)<!-- ROSTER:END -->/);
  if (!block) return [];
  return [...block[1].matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1]);
}

// Replace the content between the ROSTER markers. Throws if markers are absent.
export function rewriteRoster(skillMd, agents) {
  const re = /(<!-- ROSTER:START -->)[\s\S]*?(<!-- ROSTER:END -->)/;
  if (!re.test(skillMd)) throw new Error("ROSTER markers not found in SKILL.md");
  const next = skillMd.replace(re, `$1\n${buildRosterTable(agents)}\n$2`);
  return { text: next, changed: next !== skillMd };
}

// ---------- CLI shell (I/O) ----------

export function parseArgs(argv) {
  const args = { _: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "--agents") args.agents = argv[++i];
    else if (a === "--rounds") args.rounds = argv[++i];
    else if (a === "--url") args.url = argv[++i];
    else if (a === "--timeout") args.timeout = argv[++i];
    else args._.push(a);
  }
  return args;
}

function resolveUrl(args) {
  return (args.url || process.env.PIONEER_URL || DEFAULT_URL).replace(/\/+$/, "");
}

function unreachable(url, err) {
  return `Pioneer not reachable at ${url}. Start it: just dev (tsx) or just run (container).\n(${err?.message ?? err})`;
}

async function cmdAgents(args) {
  const url = resolveUrl(args);
  let res;
  try { res = await fetch(`${url}/api/agents`); }
  catch (err) { console.error(unreachable(url, err)); process.exit(1); }
  if (!res.ok) { console.error(`HTTP ${res.status} from /api/agents`); process.exit(1); }
  const agents = (await res.json())?.agents;
  if (!Array.isArray(agents)) { console.error("unexpected /api/agents response (no agents array)"); process.exit(1); }
  if (args.json) { console.log(JSON.stringify({ agents }, null, 2)); return; }
  for (const a of agents) console.log(`${a.id}\t${a.name}\t${a.description}`);
}

async function cmdAsk(args) {
  const url = resolveUrl(args);
  const question = args._[1];
  if (!question) { console.error('usage: ask "<question>" --agents id1,id2 [--rounds N]'); process.exit(2); }
  const agents = (args.agents || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (agents.length === 0) { console.error("error: --agents is required (comma-separated ids)"); process.exit(2); }

  let body, timeoutMs;
  try {
    body = { question, agents };
    if (args.rounds !== undefined) body.rounds = numericFlag("rounds", args.rounds);
    timeoutMs = (args.timeout !== undefined ? numericFlag("timeout", args.timeout) : 600) * 1000;
  } catch (err) {
    console.error(err.message); process.exit(2);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${url}/api/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === "AbortError") { console.error(`Timed out after ${timeoutMs / 1000}s.`); process.exit(1); }
    console.error(unreachable(url, err)); process.exit(1);
  }
  if (!res.ok) {
    clearTimeout(timer);
    if (res.status === 413) { console.error("Question too large."); process.exit(1); }
    let msg = `HTTP ${res.status}`;
    try { const j = await res.json(); if (j?.error) msg = j.error; } catch { /* non-JSON body */ }
    console.error(msg);
    process.exit(1);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const { events: evs, rest } = parseSSEBuffer(buffer);
      events.push(...evs);
      buffer = rest;
    }
  } catch (err) {
    if (err?.name === "AbortError") { console.error(`Timed out after ${timeoutMs / 1000}s.`); process.exit(1); }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const result = eventsToResult(events);
  console.log(args.json ? JSON.stringify(result, null, 2) : renderText(result));
  if (!isComplete(result)) {
    // Stream ended without a `done` or `error` frame — server crash or dropped
    // connection. Exit non-zero so a partial/blank answer is never read as success.
    console.error("Stream ended before completion (no done/error frame) — the server may have crashed or the connection dropped.");
    process.exit(1);
  }
  if (result.error) process.exit(1);
}

async function cmdRefresh(args) {
  const url = resolveUrl(args);
  let res;
  try { res = await fetch(`${url}/api/agents`); }
  catch (err) { console.error(unreachable(url, err)); process.exit(1); }
  if (!res.ok) { console.error(`HTTP ${res.status} from /api/agents`); process.exit(1); }
  const agents = (await res.json())?.agents;
  if (!Array.isArray(agents)) { console.error("unexpected /api/agents response (no agents array)"); process.exit(1); }
  const skillPath = join(dirname(fileURLToPath(import.meta.url)), "SKILL.md");
  const before = await readFile(skillPath, "utf8");
  const beforeIds = extractRosterIds(before);
  const { text, changed } = rewriteRoster(before, agents);
  if (changed) await writeFile(skillPath, text);
  const afterIds = agents.map((a) => a.id);
  const added = afterIds.filter((id) => !beforeIds.includes(id));
  const removed = beforeIds.filter((id) => !afterIds.includes(id));
  console.log(changed ? `Roster updated (${afterIds.length} agents).` : "Roster already up to date.");
  if (added.length) console.log(`  + ${added.join(", ")}`);
  if (removed.length) console.log(`  - ${removed.join(", ")}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (cmd === "ask") await cmdAsk(args);
  else if (cmd === "agents") await cmdAgents(args);
  else if (cmd === "refresh") await cmdRefresh(args);
  else { console.error("usage: pioneer.mjs <ask|agents|refresh> [...]"); process.exit(2); }
}

// Run main() only when executed directly (not when imported by tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err?.stack ?? String(err)); process.exit(1); });
}
