import test from "node:test";
import assert from "node:assert/strict";

import { averagePools, botName, mergeOpenBot, mergeOpenBotActivity, modelLabel, runtimeInfo } from "../src/lib/openbot.ts";
import type { ProviderActivity, ProviderUsage } from "../src/types.ts";

const account = (id: string, gemini: number, extra: Partial<ProviderUsage> = {}): ProviderUsage => ({
  id,
  name: "Antigravity · " + id,
  connected: true,
  windows: [
    { id: "gemini-session", label: "Gemini · 5h", remainingPercent: gemini, resetAt: null },
    { id: "claude-gpt-session", label: "Claude + GPT · 5h", remainingPercent: 100 - gemini, resetAt: null }
  ],
  ...extra
});

test("every OpenBot account becomes one OpenBot entry, where the first one was", () => {
  const providers = [
    account("claude", 50),
    account("antigravity-openbot", 30),
    account("antigravity-2", 90),
    account("antigravity-openbot3", 80)
  ];
  const merged = mergeOpenBot(providers, { slots: ["antigravity-openbot", "antigravity-openbot3", "antigravity-2"], runtimes: [] });
  assert.deepEqual(merged.map((provider) => provider.id), ["claude", "antigravity-openbot", "antigravity-2"]);
  const openbot = merged[1];
  assert.equal(openbot.name, "OpenBot");
  // The most room any OpenBot account has, per window.
  assert.equal(openbot.windows.find((window) => window.id === "gemini-session")?.remainingPercent, 80);
  assert.equal(openbot.windows.find((window) => window.id === "claude-gpt-session")?.remainingPercent, 70);
  // Members list the shared Antigravity account too, after OpenBot's own.
  assert.deepEqual(openbot.members?.map((member) => member.id), ["antigravity-openbot", "antigravity-openbot3", "antigravity-2"]);
});

test("old readings only count when nothing fresh is left", () => {
  const merged = mergeOpenBot([account("antigravity-openbot", 95, { stale: true }), account("antigravity-openbot2", 20)], null);
  assert.equal(merged[0].windows[0].remainingPercent, 20);
  assert.equal(merged[0].stale, undefined);
});

test("without OpenBot accounts nothing changes", () => {
  const providers = [account("claude", 50), account("antigravity", 40)];
  assert.equal(mergeOpenBot(providers, { slots: ["antigravity"], runtimes: ["grok"] }), providers);
});

test("work in any OpenBot account lights the one entry", () => {
  const session = (id: string, state: "working" | "waiting") => ({ id, title: id, state, since: 0 });
  const activities: ProviderActivity[] = [
    { providerId: "codex", state: "working", confidence: "high", sessions: [session("c", "working")] },
    { providerId: "antigravity-openbot2", state: "working", confidence: "high", sessions: [session("a", "working")] },
    { providerId: "antigravity-openbot3", state: "waiting", confidence: "high", sessions: [session("b", "waiting")] }
  ];
  const merged = mergeOpenBotActivity(activities);
  assert.deepEqual(merged.map((activity) => activity.providerId), ["codex", "antigravity-openbot"]);
  assert.equal(merged[1].state, "waiting");
  assert.equal(merged[1].sessions.length, 2);
});

test("a bot running on another engine lights the entry; Antigravity bots are not added twice", () => {
  const bot = (name: string, provider: string, running: boolean) => ({
    name,
    provider,
    model: provider === "grok" ? "grok-4.7" : "gemini-4-neon",
    account: null,
    accountId: null,
    hue: 0,
    running,
    since: running ? "2026-11-24T14:54:21.517Z" : null
  });
  const merged = mergeOpenBotActivity([], [bot("Nicholas Benjamin", "grok", true), bot("KRZ · Flow", "antigravity", true), bot("IG · Radar", "grok", false)]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].providerId, "antigravity-openbot");
  assert.deepEqual(merged[0].sessions.map((session) => session.title), ["Nicholas Benjamin"]);
  assert.equal(merged[0].sessions[0].detail, "Grok · Grok 4.7");
});

test("bot names split into a short code and a label", () => {
  assert.deepEqual(botName("KRZ · Operador Flow 2K"), { tag: "KRZ", label: "Operador Flow 2K" });
  assert.deepEqual(botName("IG · Radar de Pautas"), { tag: "IG", label: "Radar de Pautas" });
  assert.deepEqual(botName("Nicholas Benjamin"), { tag: "NB", label: "Nicholas Benjamin" });
  assert.equal(modelLabel("gemini-4-hydrogen"), "Gemini 4 Hydrogen");
});

test("runtimes read as names, linked to the dock reading when there is one", () => {
  assert.deepEqual(runtimeInfo("grok"), { name: "Grok", providerId: "grok" });
  assert.deepEqual(runtimeInfo("opencode"), { name: "OpenCode", providerId: null });
  assert.deepEqual(runtimeInfo("hermes"), { name: "Hermes", providerId: null });
});

test("closed engine row: each pool is the average of the accounts with a fresh reading", () => {
  const pools = averagePools([
    account("antigravity-openbot", 100),
    account("antigravity-openbot3", 60),
    account("antigravity-2", 20, { stale: true }),
    account("antigravity-3", 0, { connected: false })
  ]);
  assert.deepEqual(
    pools.map((pool) => [pool.label, pool.remaining, pool.accounts]),
    [
      ["Gemini", 80, 2],
      ["Claude", 20, 2]
    ]
  );
});

test("with no fresh reading, the average uses the old ones instead of showing nothing", () => {
  const pools = averagePools([account("antigravity-2", 40, { stale: true }), account("antigravity-3", 10, { stale: true })]);
  assert.equal(pools[0].remaining, 25);
});

test("OpenBot keeps its entry when its accounts are all Antigravity windows or stopped", () => {
  const providers = [account("claude", 50), account("antigravity", 40), account("antigravity-3", 70)];
  const overview = { slots: ["antigravity", "antigravity-3"], runtimes: [], accounts: [{ id: null, slot: "antigravity" }, { id: "a222", slot: null }] };
  const merged = mergeOpenBot(providers, overview);
  const entry = merged.at(-1)!;
  assert.equal(merged.length, 4);
  assert.equal(entry.id, "antigravity-openbot");
  assert.equal(entry.name, "OpenBot");
  assert.deepEqual(entry.members?.map((member) => member.id), ["antigravity", "antigravity-3"]);
  // The Antigravity windows keep their own entries too.
  assert.ok(merged.some((provider) => provider.id === "antigravity-3"));
});
