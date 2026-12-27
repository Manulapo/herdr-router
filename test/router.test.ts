import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, classifyWithJev, pickTier } from "../src/classify.ts";
import { buildArgs, parseConfig, parseTarget } from "../src/config.ts";
import { formatRemaining, parseDuration } from "../src/duration.ts";
import { DEFAULT_LIMIT_PATTERNS, detectLimit, parseResetTime } from "../src/limits.ts";
import { clearExhausted, loadState, markExhausted } from "../src/state.ts";

const TOML = await Bun.file(new URL("../routing.example.toml", import.meta.url)).text();

describe("config", () => {
  const cfg = parseConfig(TOML);
  test("example config parses", () => {
    expect(Object.keys(cfg.tiers)).toEqual(["plan", "impl", "quick"]);
    expect(cfg.defaultTier).toBe("impl");
  });
  test("target specs build native args", () => {
    expect(buildArgs("claude", "opus")).toEqual(["--model", "opus"]);
    expect(buildArgs("codex", "gpt-6.1-sol", "high")).toEqual(["-m", "gpt-6.1-sol", "-c", 'model_reasoning_effort="high"']);
    expect(parseTarget({ kind: "claude", model: "opus", args: ["--x"] }).args).toEqual(["--x"]);
  });
  test("rejects unknown default tier and empty chains", () => {
    expect(() => parseConfig('default_tier="x"\n[tiers.a]\nchain=["claude"]')).toThrow();
    expect(() => parseConfig("[tiers.a]\nchain=[]")).toThrow();
  });
});

describe("classification", () => {
  const cfg = parseConfig(TOML);
  test("explicit tier wins and is validated", async () => {
    expect((await classify("anything", cfg, "quick")).tier).toBe("quick");
    await expect(classify("x", cfg, "nope")).rejects.toThrow();
  });
  test("rules, then default", async () => {
    expect((await classify("design the billing architecture", cfg, undefined, { llm: false })).tier).toBe("plan");
    expect((await classify("fix typo", cfg, undefined, { llm: false })).tier).toBe("quick");
    expect((await classify("add pagination", cfg, undefined, { llm: false })).source).toBe("default");
  });
  test("pickTier takes the earliest known tier", () => {
    expect(pickTier("Tier: PLAN.", ["plan", "impl"])).toBe("plan");
    expect(pickTier("no idea", ["plan"])).toBeNull();
  });
  test("jev classifier parses a Responses API answer and degrades safely", async () => {
    process.env.OPENROUTER_API_KEY = "test";
    const ok = (async () =>
      new Response(JSON.stringify({ model: "x/y", output: [{ content: [{ type: "output_text", text: "quick" }] }] }))) as unknown as typeof fetch;
    expect((await classifyWithJev("t", cfg, ok))?.tier).toBe("quick");
    const bad = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    expect(await classifyWithJev("t", cfg, bad)).toBeNull();
    delete process.env.OPENROUTER_API_KEY;
    expect(await classifyWithJev("t", cfg)).toBeNull();
  });
});

describe("limit detection", () => {
  test("detects common messages", () => {
    for (const m of ["5-hour limit reached ∙ resets 3pm", "Claude usage limit reached.", "You've hit your usage limit", "Rate limit exceeded", "RESOURCE_EXHAUSTED: quota", "You've reached your daily limit"]) {
      expect(detectLimit(m, DEFAULT_LIMIT_PATTERNS)).not.toBeNull();
    }
    expect(detectLimit("refactoring the limiter module", DEFAULT_LIMIT_PATTERNS)).toBeNull();
  });
  test("parses absolute reset times", () => {
    const now = new Date(2026, 10, 23, 14, 0, 0);
    expect(parseResetTime("resets 3pm", now)?.getHours()).toBe(15);
    const next = parseResetTime("try again at 1:30 PM", now)!;
    expect(next.getDate()).toBe(24);
    expect(next.getHours()).toBe(13);
  });
  test("parses relative reset times", () => {
    const now = new Date(2026, 10, 23, 14, 0, 0);
    expect(parseResetTime("try again in 2 hours 10 minutes", now)!.getTime() - now.getTime()).toBe(130 * 6e4);
    expect(parseResetTime("nothing here", now)).toBeNull();
  });
});

describe("state", () => {
  const path = join(mkdtempSync(join(tmpdir(), "hroute-")), "state.json");
  test("parks, expires and clears targets", () => {
    markExhausted("a", new Date(Date.now() + 36e5), "t", path);
    markExhausted("b", new Date(Date.now() - 1000), "t", path);
    expect(Object.keys(loadState(path).exhausted)).toEqual(["a"]);
    clearExhausted("a", path);
    expect(loadState(path).exhausted).toEqual({});
  });
});

describe("duration", () => {
  test("parse and format", () => {
    expect(parseDuration("5h")).toBe(18e6);
    expect(() => parseDuration("soon")).toThrow();
    expect(formatRemaining(90 * 6e4)).toBe("1h30m");
  });
});

import { stripPrompt } from "../src/run.ts";
describe("prompt echo", () => {
  test("own prompt is not mistaken for a limit message", () => {
    const prompt = "fix the rate limit exceeded bug in the API";
    const screen = `> ${prompt}\nworking...`;
    expect(detectLimit(stripPrompt(screen, prompt), DEFAULT_LIMIT_PATTERNS)).toBeNull();
    expect(detectLimit(stripPrompt("5-hour limit reached", prompt), DEFAULT_LIMIT_PATTERNS)).not.toBeNull();
  });
});

import { mkdtempSync as mk } from "node:fs";
import { planCandidates } from "../src/plan.ts";
import { headlessCommand } from "../src/sub.ts";
import { renderAgent, GENERATED_MARK } from "../src/agents.ts";
import { normalizeUsage, parseCodexRateLimits, readClaudeUsage, writeClaudeUsage } from "../src/usage.ts";

const MULTI = `
default_max_used = 90
[accounts.claude-work]
kind = "claude"
env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }
max_used = 80
[tiers.plan]
chain = ["claude:claude-opus-5-6", "claude-work:claude-opus-5-6", "codex:gpt-6.1-sol"]
fallback_tier = "quick"
[tiers.quick]
chain = ["claude:claude-haiku-5-5"]
`;
const none = () => null;

describe("accounts", () => {
  const cfg = parseConfig(MULTI);
  test("account targets carry env, kind and threshold", () => {
    const t = cfg.tiers.plan!.chain[1]!;
    expect(t.kind).toBe("claude");
    expect(t.account).toBe("claude-work");
    expect(t.env.CLAUDE_CONFIG_DIR.endsWith("/.claude-work")).toBe(true);
    expect(t.maxUsed).toBe(80);
    expect(cfg.tiers.plan!.chain[0]!.account).toBe("claude");
  });
  test("unknown fallback tier is rejected", () => {
    expect(() => parseConfig('[tiers.a]\nchain=["claude"]\nfallback_tier="zz"')).toThrow();
  });
});

describe("planning", () => {
  const cfg = parseConfig(MULTI);
  const ids = (c: ReturnType<typeof planCandidates>) => c.filter((x) => !x.skip).map((x) => x.target.id);
  test("everything usable: chain then fallback tier, in order", () => {
    expect(ids(planCandidates(cfg, "plan", { exhausted: {}, usage: none }))).toEqual(["claude:claude-opus-5-6", "claude-work:claude-opus-5-6", "codex:gpt-6.1-sol", "claude:claude-haiku-5-5"]);
  });
  test("over threshold skips only that account (per-account max_used)", () => {
    const usage = (t: any) => (t.account === "claude" ? { usedPercent: 91, source: "t" } : t.account === "claude-work" ? { usedPercent: 85, source: "t" } : null);
    const c = planCandidates(cfg, "plan", { exhausted: {}, usage });
    expect(c.find((x) => x.target.id === "claude:claude-opus-5-6")!.skip).toContain("91%");
    expect(c.find((x) => x.target.id === "claude-work:claude-opus-5-6")!.skip).toContain("80%");
    expect(ids(c)).toEqual(["codex:gpt-6.1-sol"]);
  });
  test("parked account blocks all its models and tiers", () => {
    const exhausted = { claude: { until: "x", reason: "r", at: "x" } };
    expect(ids(planCandidates(cfg, "plan", { exhausted, usage: none }))).toEqual(["claude-work:claude-opus-5-6", "codex:gpt-6.1-sol"]);
  });
  test("fallback_tier cycles do not loop", () => {
    const c = parseConfig('[tiers.a]\nchain=["claude"]\nfallback_tier="b"\n[tiers.b]\nchain=["codex"]\nfallback_tier="a"');
    expect(planCandidates(c, "a", { exhausted: {}, usage: none })).toHaveLength(2);
  });
});

describe("usage sources", () => {
  const line = '{"rate_limits":{"limit_id":"codex","limit_name":null,"primary":{"used_percent":42.5,"window_minutes":300,"resets_at":1795386955},"secondary":{"used_percent":0.0,"window_minutes":10080,"resets_at":1795973755}}}';
  test("codex log: takes the last primary window", () => {
    expect(parseCodexRateLimits(`${line}\n${line.replace("42.5", "77.0")}`)).toEqual({ used: 77, resets: 1795386955 });
    expect(parseCodexRateLimits("nothing")).toBeNull();
  });
  test("a window that already reset reads 0%", () => {
    const now = new Date(1795390000 * 1000);
    expect(normalizeUsage(99, 1795386955, now, "x").usedPercent).toBe(0);
    expect(normalizeUsage(99, 1795390500, now, "x").usedPercent).toBe(99);
  });
  test("claude statusline sink round-trips and ignores payloads without rate_limits", () => {
    const dir = mk(join(tmpdir(), "hroute-u-"));
    const now = new Date(1795380000 * 1000);
    expect(writeClaudeUsage("a", JSON.stringify({ rate_limits: { five_hour: { used_percentage: 63, resets_at: 1795386955 } } }), now, dir)).toBe(true);
    expect(readClaudeUsage("a", now, dir)?.usedPercent).toBe(63);
    expect(writeClaudeUsage("b", '{"model":{}}', now, dir)).toBe(false);
    expect(readClaudeUsage("b", now, dir)).toBeNull();
  });
});

describe("hsub and subagents", () => {
  const cfg = parseConfig(MULTI);
  test("headless commands per kind", () => {
    const [opus, , codex] = cfg.tiers.plan!.chain;
    expect(headlessCommand(opus!, "t")).toEqual(["claude", "-p", "--model", "claude-opus-5-6", "t"]);
    expect(headlessCommand(codex!, "t")).toEqual(["codex", "exec", "-m", "gpt-6.1-sol", "t"]);
    expect(headlessCommand({ ...opus!, kind: "agy", args: ["--model", "m"] }, "t")).toEqual(["agy", "-p", "--model", "m", "t"]);
    expect(headlessCommand({ ...opus!, kind: "gemini" }, "t")).toBeNull();
  });
  test("subagent model follows live usage", () => {
    const hot = (t: any) => (t.account === "claude" ? { usedPercent: 95, source: "t" } : null);
    expect(renderAgent(cfg, "plan", { exhausted: {}, usage: none })).toContain("model: claude-opus-5-6");
    const body = renderAgent(cfg, "plan", { exhausted: {}, usage: hot });
    expect(body).toContain("model: claude-opus-5-6"); // claude-work:claude-opus-5-6 still has room
    expect(body).toContain(GENERATED_MARK);
    const allHot = () => ({ usedPercent: 99, source: "t" });
    expect(renderAgent(parseConfig('[tiers.q]\nchain=["claude:claude-haiku-5-5"]'), "q", { exhausted: {}, usage: allHot })).not.toContain("model:");
  });
});

import { classifyWithHaiku } from "../src/classify.ts";
import { buildHint, claudeUsable, hook, mergeHooks } from "../src/hook.ts";

const HK = parseConfig(`
[classifier]
mode = "auto"
[hook]
session_model = "sonnet"
[[rules]]
tier = "quick"
match = ["typo"]
[tiers.plan]
chain = ["claude:claude-opus-5-6", "codex:gpt-6.1-sol:high"]
[tiers.impl]
chain = ["claude:claude-sonnet-5-6", "codex:gpt-6.1-sol:medium"]
[tiers.quick]
chain = ["claude:claude-haiku-5-5", "codex:gpt-6-luna:low"]
`);
const ctx = { exhausted: {} as Record<string, any>, usage: none };

describe("classifier modes", () => {
  const saved = process.env.OPENROUTER_API_KEY;
  test("haiku answer is parsed; garbage falls back to default", async () => {
    delete process.env.OPENROUTER_API_KEY;
    const ok = async () => "Quick\n";
    expect((await classifyWithHaiku("t", HK, ok))?.tier).toBe("quick");
    expect(await classifyWithHaiku("t", HK, async () => "no idea")).toBeNull();
    const c = await classify("do something long and ambiguous here", HK, undefined, { runHaikuImpl: async () => "plan" });
    expect(c).toMatchObject({ tier: "plan", source: "haiku" });
    expect((await classify("do something long and ambiguous here", HK, undefined, { runHaikuImpl: async () => null })).source).toBe("default");
  });
  test("with an OpenRouter key Jev replaces Haiku; Haiku still backs it up", async () => {
    process.env.OPENROUTER_API_KEY = "k";
    let haikuCalled = false;
    const jev = (async () => new Response(JSON.stringify({ model: "m", output: [{ content: [{ text: "plan" }] }] }))) as unknown as typeof fetch;
    const c = await classify("long ambiguous prompt for the router", HK, undefined, { fetchImpl: jev, runHaikuImpl: async () => ((haikuCalled = true), "quick") });
    expect(c.source).toBe("jev");
    expect(haikuCalled).toBe(false);
    const down = (async () => new Response("x", { status: 503 })) as unknown as typeof fetch;
    expect((await classify("long ambiguous prompt for the router", HK, undefined, { fetchImpl: down, runHaikuImpl: async () => "quick" })).source).toBe("haiku");
    if (saved) process.env.OPENROUTER_API_KEY = saved; else delete process.env.OPENROUTER_API_KEY;
  });
  test("haikuAllowed=false and llm=false never call the LLM", async () => {
    const savedKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY; // a real key in the shell must not leak into this test
    const boom = async () => { throw new Error("should not run"); };
    expect((await classify("long ambiguous prompt for the router", HK, undefined, { haikuAllowed: false, runHaikuImpl: boom })).source).toBe("default");
    expect((await classify("long ambiguous prompt for the router", HK, undefined, { llm: false, runHaikuImpl: boom })).source).toBe("default");
    if (savedKey) process.env.OPENROUTER_API_KEY = savedKey;
  });
});

describe("hook", () => {
  const input = (prompt: string) => JSON.stringify({ prompt });
  test("light task -> subagent hint; default tier on Claude -> silence", async () => {
    const out = JSON.parse((await hook(input("fix the typo in the readme"), HK, ctx))!);
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain("hr-quick");
    expect(await hook(input("add pagination to the users endpoint please"), { ...HK, hook: { ...HK.hook, mode: "rules" } }, ctx)).toBeNull();
  });
  test("session model suppresses a pointless same-model subagent", () => {
    expect(buildHint(HK, { tier: "plan", source: "rule" }, ctx)).toBeNull();
  });
  test("Claude over threshold -> route to hsub on another agent", () => {
    const hot = (t: any) => (t.account === "claude" ? { usedPercent: 95, source: "t" } : null);
    const hint = buildHint(HK, { tier: "impl", source: "rule" }, { exhausted: {}, usage: hot })!;
    expect(hint).toContain('hsub impl');
    expect(hint).toContain("codex:gpt-6.1-sol:medium");
  });
  test("everything exhausted -> says so", () => {
    const all = () => ({ usedPercent: 99, source: "t" });
    expect(buildHint(HK, { tier: "impl", source: "rule" }, { exhausted: {}, usage: all })).toContain("exhausted");
  });
  test("ignores slash commands, empty input, junk, and the inner guard", async () => {
    expect(await hook(input("/model haiku"), HK, ctx)).toBeNull();
    expect(await hook("not json", HK, ctx)).toBeNull();
    expect(await hook(input(""), HK, ctx)).toBeNull();
    process.env.HROUTE_INNER = "1";
    expect(await hook(input("fix the typo"), HK, ctx)).toBeNull();
    delete process.env.HROUTE_INNER;
  });
  test("claudeUsable reflects parking and threshold", () => {
    expect(claudeUsable(HK, ctx)).toBe(true);
    expect(claudeUsable(HK, { exhausted: { claude: {} as any }, usage: none })).toBe(false);
    expect(claudeUsable(HK, { exhausted: {}, usage: () => ({ usedPercent: 91, source: "t" }) })).toBe(false);
  });
});

describe("install-hook merge", () => {
  test("adds both hooks, keeps existing settings, and is idempotent", () => {
    const first = mergeHooks({ model: "sonnet", hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } });
    expect(first.changed).toBe(true);
    expect(first.settings.model).toBe("sonnet");
    expect(first.settings.hooks.Stop).toHaveLength(2); // existing + hroute handoff
    expect(first.settings.hooks.UserPromptSubmit[0].hooks[0].command).toBe("hroute hook");
    expect(mergeHooks(first.settings).changed).toBe(false);
  });
});

describe("least-used strategy", () => {
  const c = parseConfig(`
[tiers.impl]
strategy = "least-used"
chain = ["claude:s", "codex:m", "agy:g"]
`);
  const usage = (map: Record<string, number>) => (t: any) => (t.account in map ? { usedPercent: map[t.account]!, source: "t" } : null);
  const order = (u: any, exhausted = {}) => planCandidates(c, "impl", { exhausted, usage: u }).filter((x) => !x.skip).map((x) => x.target.account);
  test("lowest known usage first, unknown last", () => {
    expect(order(usage({ claude: 70, codex: 20 }))).toEqual(["codex", "claude", "agy"]);
    expect(order(usage({ claude: 10, codex: 20 }))).toEqual(["claude", "codex", "agy"]);
  });
  test("unknown usage keeps chain order after known ones", () => {
    expect(order(usage({ codex: 80 }))).toEqual(["codex", "claude", "agy"]);
  });
  test("over-threshold and parked still drop out", () => {
    expect(order(usage({ claude: 95, codex: 30 }))).toEqual(["codex", "agy"]);
    expect(order(usage({ claude: 5, codex: 30 }), { claude: {} })).toEqual(["codex", "agy"]);
  });
  test("rejects unknown strategy", () => {
    expect(() => parseConfig('[tiers.a]\nstrategy="random"\nchain=["claude"]')).toThrow();
  });
});

import { parseEnv, loadEnvFile } from "../src/env.ts";
import { writeFileSync } from "node:fs";

describe("env file", () => {
  test("parses comments, export, quotes and inline comments", () => {
    expect(parseEnv('# c\nA=1\nexport B="two words"\nC=\'x y\'\nD=val # note\nbad line\n')).toEqual({ A: "1", B: "two words", C: "x y", D: "val" });
  });
  test("real environment wins over the file", () => {
    const f = join(mkdtempSync(join(tmpdir(), "hroute-e-")), ".env");
    writeFileSync(f, "OPENROUTER_API_KEY=from-file\nOTHER=1\n");
    const target: NodeJS.ProcessEnv = { OPENROUTER_API_KEY: "from-shell" };
    expect(loadEnvFile(f, target)).toBe(f);
    expect(target.OPENROUTER_API_KEY).toBe("from-shell");
    expect(target.OTHER).toBe("1");
    expect(loadEnvFile(join(tmpdir(), "nope.env"), {})).toBeNull();
  });
});

import { clearHandoff, extractTranscriptText, handoffPath, loadHandoff, parseSections, renderHandoff, saveHandoff, summarizerPrompt, updateHandoff, withHandoff } from "../src/handoff.ts";

describe("handoff", () => {
  const cfg = parseConfig('[handoff]\nmax_chars = 400\nmin_interval = "2m"\n[tiers.a]\nchain=["claude"]');
  const dir = mk(join(tmpdir(), "hroute-h-"));
  const note = { goal: "Add pagination to /users", done: ["handler in api/users.ts"], next: ["write tests"], decisions: ["cursor based"], updatedAt: new Date().toISOString(), cwd: "/proj" };

  test("round-trips and keeps one note per directory", () => {
    saveHandoff(note, 400, dir);
    expect(loadHandoff("/proj", dir)).toEqual(note);
    expect(loadHandoff("/other", dir)).toBeNull();
    expect(handoffPath("/proj", dir)).not.toBe(handoffPath("/other", dir));
    expect(clearHandoff("/proj", dir)).toBe(true);
  });
  test("stays under the cap, dropping old items but keeping Next", () => {
    const big = { ...note, done: Array.from({ length: 30 }, (_, i) => `finished step number ${i} in some file`), next: ["keep me"] };
    const out = renderHandoff(big, 400);
    expect(out.length).toBeLessThanOrEqual(400);
    expect(out).toContain("keep me");
    expect(out).toContain("step number 29"); // newest survives
    expect(out).not.toContain("step number 0 ");
  });
  test("parses model replies and rejects replies without a Goal", () => {
    expect(parseSections("## Goal\nShip it\n## Done\n- a\n- b\n## Next\n- c\n## Decisions\n- d")).toEqual({ goal: "Ship it", done: ["a", "b"], next: ["c"], decisions: ["d"] });
    expect(parseSections("sorry I cannot")).toBeNull();
  });
  test("transcript extraction keeps prose and tool names, drops tool results, keeps the newest text", () => {
    const j = [
      { type: "user", message: { role: "user", content: "add pagination" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "On it" }, { type: "tool_use", name: "Edit", input: { file_path: "api/users.ts" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "HUGE OUTPUT" }] } },
    ].map((x) => JSON.stringify(x)).join("\n") + "\nnot json";
    const t = extractTranscriptText(j, 10_000);
    expect(t).toContain("User: add pagination");
    expect(t).toContain("[Edit api/users.ts]");
    expect(t).not.toContain("HUGE OUTPUT");
    expect(extractTranscriptText(j, 20).length).toBeLessThanOrEqual(20);
  });
  test("update: rewrites via the model, throttles, and survives bad replies", async () => {
    const d = mk(join(tmpdir(), "hroute-h2-"));
    const good = async () => "## Goal\nShip pagination\n## Done\n- x\n## Next\n- y\n## Decisions\n- z";
    const now = new Date();
    expect(await updateHandoff({ cwd: "/p", convo: "User: hi", config: cfg, dir: d, run: good, now })).toBe("updated");
    expect(await updateHandoff({ cwd: "/p", convo: "User: hi", config: cfg, dir: d, run: good, now: new Date(now.getTime() + 30_000) })).toBe("throttled");
    expect(await updateHandoff({ cwd: "/p", convo: "User: hi", config: cfg, dir: d, run: async () => "garbage", now: new Date(now.getTime() + 3e5) })).toBe("bad-reply");
    expect(await updateHandoff({ cwd: "/p", convo: "User: hi", config: cfg, dir: d, run: async () => null, now: new Date(now.getTime() + 3e5) })).toBe("failed");
    expect(await updateHandoff({ cwd: "/p", convo: "  ", config: cfg, dir: d, run: good, now })).toBe("no-conversation");
    expect(loadHandoff("/p", d)?.goal).toBe("Ship pagination");
  });
  test("summarizer prompt carries the previous note and the cap", () => {
    expect(summarizerPrompt(note, "User: hi", 400)).toContain("Add pagination to /users");
    expect(summarizerPrompt(null, "User: hi", 400)).toContain("400 characters");
  });
  test("withHandoff prepends fresh notes only, and respects enabled=false", () => {
    const d = mk(join(tmpdir(), "hroute-h3-"));
    saveHandoff({ ...note, cwd: "/nogit-xyz" }, 400, d);
    const out = withHandoff("do the thing", "/nogit-xyz", cfg, d);
    expect(out).toContain("Add pagination to /users");
    expect(out.endsWith("do the thing")).toBe(true);
    expect(withHandoff("do the thing", "/nogit-xyz", cfg, d, new Date(Date.now() + 25 * 36e5))).toBe("do the thing");
    expect(withHandoff("x", "/none", cfg, d)).toBe("x");
    const off = parseConfig('[handoff]\nenabled = false\n[tiers.a]\nchain=["claude"]');
    expect(withHandoff("x", "/nogit-xyz", off, d)).toBe("x");
  });
  test("install-hook also registers the Stop hook", () => {
    expect(mergeHooks({}).settings.hooks.Stop[0].hooks[0].command).toBe("hroute handoff update --hook");
  });
});

describe("hook debug flag", () => {
  const input = JSON.stringify({ prompt: "fix the typo in the readme" });
  const withDebug = (debug: boolean) => ({ ...HK, hook: { ...HK.hook, debug, mode: "rules" as const } });
  test("debug=true adds a visible summary line; false keeps it out", async () => {
    const on = JSON.parse((await hook(input, withDebug(true), ctx))!);
    expect(on.systemMessage).toMatch(/^hroute: quick \(rule\) -> claude:claude-haiku/);
    const off = JSON.parse((await hook(input, withDebug(false), ctx))!);
    expect(off.systemMessage).toBeUndefined();
    expect(off.hookSpecificOutput.additionalContext).toContain("hr-quick");
  });
  test("debug=false and no hint means total silence", async () => {
    expect(await hook(JSON.stringify({ prompt: "add pagination to the users endpoint please" }), withDebug(false), ctx)).toBeNull();
  });
  test("summary shows usage and fallback hops", async () => {
    const hot = (t: any) => (t.account === "claude" ? { usedPercent: 95, source: "t" } : null);
    const out = JSON.parse((await hook(input, withDebug(true), { exhausted: {}, usage: hot }))!);
    expect(out.systemMessage).toContain("codex:gpt-6-luna:low");
    expect(out.systemMessage).toContain("claude 95%");
  });
});

describe("no-signal prompts", () => {
  test("a short unmatched prompt gets no hint and an honest debug line", async () => {
    const cfg = { ...HK, hook: { ...HK.hook, debug: true } };
    const out = JSON.parse((await hook(JSON.stringify({ prompt: "who is dhh" }), cfg, ctx))!);
    expect(out.systemMessage).toContain("no signal");
    expect(out.systemMessage).not.toContain("codex");
    expect(out.hookSpecificOutput).toBeUndefined();
    expect(buildHint(HK, { tier: "impl", source: "default" }, ctx)).toBeNull();
  });
  test("with debug off it stays completely silent", async () => {
    expect(await hook(JSON.stringify({ prompt: "who is dhh" }), HK, ctx)).toBeNull();
  });
});

import { ensureFreshHandoff, isSwitch, loadSource, recordSource } from "../src/handoff.ts";
import { utimesSync } from "node:fs";

describe("on-switch handoff", () => {
  const cfg = parseConfig('[tiers.a]\nchain=["claude"]');
  const good = async () => "## Goal\nShip it\n## Done\n- a\n## Next\n- b\n## Decisions\n- c";
  const transcript = (dir: string) => {
    const f = join(dir, "t.jsonl");
    writeFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: "add pagination" } }) + "\n");
    return f;
  };
  test("defaults to on-switch and rejects unknown modes", () => {
    expect(cfg.handoff.mode).toBe("on-switch");
    expect(() => parseConfig('[handoff]\nmode="always"\n[tiers.a]\nchain=["claude"]')).toThrow();
  });
  test("recording the source costs nothing and round-trips", () => {
    const d = mk(join(tmpdir(), "hroute-s-"));
    recordSource({ transcript: "/t", cwd: "/p", account: "claude", at: "x" }, d);
    expect(loadSource("/p", d)?.account).toBe("claude");
    expect(loadSource("/other", d)).toBeNull();
  });
  test("only a different account counts as a switch", () => {
    expect(isSwitch("claude", "codex")).toBe(true);
    expect(isSwitch("claude", "claude")).toBe(false);
  });
  test("no source -> nothing to do; stale note -> refresh; fresh note -> reuse; model failure -> failed", async () => {
    const d = mk(join(tmpdir(), "hroute-e2-"));
    expect(await ensureFreshHandoff({ cwd: "/p", config: cfg, dir: d, run: good })).toBe("no-source");

    const t = transcript(d);
    recordSource({ transcript: t, cwd: "/p", account: "claude", at: "x" }, d);
    let calls = 0;
    const counting = async (...a: Parameters<typeof good>) => (calls++, good(...a));
    expect(await ensureFreshHandoff({ cwd: "/p", config: cfg, dir: d, run: counting })).toBe("refreshed");
    expect(await ensureFreshHandoff({ cwd: "/p", config: cfg, dir: d, run: counting })).toBe("fresh");
    expect(calls).toBe(1); // the second handover reused the note

    const later = new Date(Date.now() + 60_000);
    utimesSync(t, later, later); // the conversation moved on
    expect(await ensureFreshHandoff({ cwd: "/p", config: cfg, dir: d, run: counting })).toBe("refreshed");
    expect(calls).toBe(2);

    const later2 = new Date(Date.now() + 120_000);
    utimesSync(t, later2, later2);
    expect(await ensureFreshHandoff({ cwd: "/p", config: cfg, dir: d, run: async () => null })).toBe("failed");
  });
});

import { readdirSync } from "node:fs";
import { commandHelp, COMMANDS, overview, suggest } from "../src/help.ts";

describe("examples", () => {
  const dir = new URL("../examples/", import.meta.url).pathname;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".toml"))) {
    test(`${f} parses`, async () => {
      const cfg = parseConfig(await Bun.file(dir + f).text());
      expect(Object.keys(cfg.tiers).length).toBeGreaterThan(0);
    });
  }
});

describe("help", () => {
  test("every command has usage and summary, and shows up in the overview", () => {
    for (const [name, c] of Object.entries(COMMANDS)) {
      expect(c.usage).toContain("hroute");
      expect(c.summary.length).toBeGreaterThan(10);
      expect(overview()).toContain(name);
      expect(commandHelp(name)).toContain(c.usage);
    }
    expect(commandHelp("nope")).toBeNull();
  });
  test("typos get a suggestion, nonsense does not", () => {
    expect(suggest("stauts")).toBe("status");
    expect(suggest("sync-agent")).toBe("sync-agents");
    expect(suggest("zzzzzzzzzz")).toBeNull();
  });
  test("every command the CLI handles has help", async () => {
    const src = await Bun.file(new URL("../src/cli.ts", import.meta.url)).text();
    const handled = [...src.matchAll(/case "([a-z-]+)":/g)].map((m) => m[1]!);
    for (const c of handled) expect(COMMANDS[c]).toBeDefined();
  });
});

import { patchStatusline, runSetup } from "../src/setup.ts";
import { existsSync as exists, readFileSync as read } from "node:fs";

describe("setup", () => {
  test("statusline patch handles the common shapes and refuses unsafe ones", () => {
    const a = patchStatusline('input=$(cat); model=$(echo "$input" | jq -r .m); echo "$model"')!;
    expect(a.changed).toBe(true);
    expect(a.command).toContain('input=$(cat); echo "$input" | hroute usage-sink claude >/dev/null 2>&1 & model=');
    const b = patchStatusline('input=$(cat)\nmodel=1\necho $model')!;
    expect(b.command).toContain("usage-sink claude");
    expect(b.command).toContain("& model=1");
    expect(patchStatusline(a.command)!.changed).toBe(false); // idempotent
    expect(patchStatusline("echo hi")).toBeNull();
    // the result must still be valid shell
    expect(Bun.spawnSync(["sh", "-n", "-c", a.command]).exitCode).toBe(0);
    expect(Bun.spawnSync(["sh", "-n", "-c", b.command]).exitCode).toBe(0);
  });

  test("dry run changes nothing; --yes applies, backs up, keeps existing hooks, and is idempotent", () => {
    const root = mk(join(tmpdir(), "hroute-setup-"));
    const saved = { ...process.env };
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.XDG_CONFIG_HOME = join(root, "xdg");
    process.env.HROUTE_STATE = join(root, "state", "state.json");
    delete process.env.HROUTE_ENV;
    delete process.env.HROUTE_CONFIG;
    try {
      const settingsFile = join(root, "claude", "settings.json");
      writeFileSync(join(root, "xdg-dummy"), "");
      require("node:fs").mkdirSync(join(root, "claude"), { recursive: true });
      writeFileSync(settingsFile, JSON.stringify({ model: "sonnet", statusLine: { type: "command", command: 'input=$(cat); echo "$input" | jq -r .model' }, hooks: { Stop: [{ hooks: [{ type: "command", command: "other" }] }] } }));
      const before = read(settingsFile, "utf8");

      const dry = runSetup({ apply: false, link: false });
      expect(dry.some((s) => s.state === "would")).toBe(true);
      expect(read(settingsFile, "utf8")).toBe(before);
      expect(exists(join(root, "xdg", "herdr-router", "routing.toml"))).toBe(false);

      const first = runSetup({ apply: true, link: false });
      expect(first.find((s) => s.name === "hooks")!.state).toBe("done");
      expect(first.find((s) => s.name === "usage line")!.state).toBe("done");
      expect(exists(`${settingsFile}.pre-hroute`)).toBe(true);
      expect(read(`${settingsFile}.pre-hroute`, "utf8")).toBe(before);
      expect(exists(join(root, "xdg", "herdr-router", ".env"))).toBe(true);
      expect(exists(join(root, "claude", "agents", "hr-quick.md"))).toBe(true);
      const s = JSON.parse(read(settingsFile, "utf8"));
      expect(s.model).toBe("sonnet");
      expect(s.hooks.Stop.map((g: any) => g.hooks[0].command)).toEqual(["other", "hroute handoff update --hook"]);
      expect(s.statusLine.command).toContain("usage-sink");

      const second = runSetup({ apply: true, link: false });
      expect(second.filter((s) => s.state === "done").map((s) => s.name)).toEqual(["subagents"]); // everything else already in place
      expect(second.find((s) => s.name === "hooks")!.state).toBe("already");
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  test("invalid settings.json is reported, never overwritten", () => {
    const root = mk(join(tmpdir(), "hroute-setup2-"));
    const saved = { ...process.env };
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.XDG_CONFIG_HOME = join(root, "xdg");
    try {
      require("node:fs").mkdirSync(join(root, "claude"), { recursive: true });
      writeFileSync(join(root, "claude", "settings.json"), "{ not json");
      const steps = runSetup({ apply: true, link: false });
      expect(steps.at(-1)!.state).toBe("manual");
      expect(read(join(root, "claude", "settings.json"), "utf8")).toBe("{ not json");
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
