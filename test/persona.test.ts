import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "./helpers.ts";
import { PersonaStore, diffPersona, redactJson, redactToml, redactText, between } from "../src/persona.ts";

test("secrets in JSON settings are redacted; env and headers lose every value", () => {
  const out = redactJson({
    model: "opus",
    apiKey: "sk-1",
    mcpServers: { gh: { command: "gh-mcp", env: { GH_HOST: "x", ANY: "y" }, headers: { "X-Thing": "z" } } },
    nested: { client_secret: { a: 1 } },
  }) as any;
  assert.equal(out.model, "opus");
  assert.equal(out.apiKey, "<redacted>");
  assert.equal(out.mcpServers.gh.command, "gh-mcp");
  assert.deepEqual(out.mcpServers.gh.env, { GH_HOST: "<redacted>", ANY: "<redacted>" });
  assert.deepEqual(out.mcpServers.gh.headers, { "X-Thing": "<redacted>" });
  assert.deepEqual(out.nested.client_secret, { a: "<redacted>" });
});

test("TOML redaction covers secret keys, env tables and inline env", () => {
  const toml = [
    'model = "gpt-5"',
    'personality = "pragmatic"',
    "[mcp_servers.gh]",
    'command = "gh-mcp"',
    'env = { GH_TOKEN = "abc" }',
    "[mcp_servers.gh.env]",
    'GH_HOST = "example"',
    "[auth]",
    'api_key = "sk"',
  ].join("\n");
  const out = redactToml(toml);
  assert.match(out, /model = "gpt-5"/);
  assert.match(out, /command = "gh-mcp"/);
  assert.doesNotMatch(out, /abc|example|"sk"/);
  assert.equal(redactText("AGENTS.md", 'token = "kept: instructions are not settings"').redacted, false);
});

test("a scan keeps redacted copies, skips credential files, and a diff names what changed", () => {
  const dir = tmpDir("persona");
  const store = new PersonaStore(path.join(dir, "blobs"));
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "skills", "review"), { recursive: true });
  fs.mkdirSync(path.join(home, "skills", "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(home, "AGENTS.md"), "Be terse.\n");
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ model: "m", env: { SECRET: "s3cr3t" } }));
  fs.writeFileSync(path.join(home, "auth.json"), '{"token":"never"}');
  fs.writeFileSync(path.join(home, "skills", "review", "SKILL.md"), "# review\n");
  fs.writeFileSync(path.join(home, "skills", "node_modules", "junk.md"), "skip me\n");
  const specs = [
    { kind: "instructions" as const, scope: "user" as const, label: "AGENTS.md", path: path.join(home, "AGENTS.md") },
    { kind: "settings" as const, scope: "user" as const, label: "settings", path: path.join(home, "settings.json") },
    { kind: "settings" as const, scope: "user" as const, label: "auth", path: path.join(home, "auth.json") },
    { kind: "skills" as const, scope: "user" as const, label: "skills", path: path.join(home, "skills"), dir: true },
    { kind: "memory" as const, scope: "project" as const, label: "MEMORY.md", path: path.join(home, "nope.md"), optional: true },
    { kind: "instructions" as const, scope: "project" as const, label: "CLAUDE.md", path: path.join(home, "CLAUDE.md") },
    { kind: "launch" as const, scope: "fleet" as const, label: "fleet instructions", text: "You are a worker." },
  ];
  const before = store.scan(specs);
  const byLabel = (items: typeof before, l: string) => items.filter((i) => i.label === l);

  const settings = byLabel(before, "settings")[0];
  assert.equal(settings.redacted, true);
  assert.doesNotMatch(store.read(settings.blob!)!, /s3cr3t/);
  const auth = byLabel(before, "auth")[0];
  assert.equal(auth.blob, undefined, "credential files are never copied");
  assert.match(auth.note ?? "", /credentials/);
  assert.deepEqual(byLabel(before, "skills").map((i) => i.file), ["review/SKILL.md"], "node_modules is skipped");
  assert.equal(byLabel(before, "MEMORY.md").length, 0, "a missing optional source is left out");
  assert.equal(byLabel(before, "CLAUDE.md")[0].exists, false, "a missing required source is listed as absent");
  assert.equal(store.read(byLabel(before, "fleet instructions")[0].blob!), "You are a worker.");

  // The agent learns something, gains a skill and drops its instructions.
  fs.writeFileSync(path.join(home, "skills", "review", "SKILL.md"), "# review v2\n");
  fs.mkdirSync(path.join(home, "skills", "deploy"));
  fs.writeFileSync(path.join(home, "skills", "deploy", "SKILL.md"), "# deploy\n");
  fs.rmSync(path.join(home, "AGENTS.md"));
  const changes = diffPersona(before, store.scan(specs));
  const summary = changes.map((c) => `${c.change} ${c.item.label}${c.item.file ? `/${c.item.file}` : ""}`).sort();
  assert.deepEqual(summary, ["added skills/deploy/SKILL.md", "modified skills/review/SKILL.md", "removed AGENTS.md"]);
});

test("between lists folders from the git top down to the working folder", () => {
  const top = path.resolve("/a/repo");
  assert.deepEqual(between(top, path.join(top, "pkg", "x")), [top, path.join(top, "pkg"), path.join(top, "pkg", "x")]);
  assert.deepEqual(between(top, path.resolve("/elsewhere")), [path.resolve("/elsewhere")]);
});
