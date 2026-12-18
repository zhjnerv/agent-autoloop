// A UTF-8 BOM can prevent startup or rule changes. Removing it anywhere else can alter text inside a JSON string.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { parseRules, RulesError } from "../protocol/rules.ts";
import { setup } from "./helpers.ts";

setup("config-files");
const { CONFIG_FILE, readConfig } = await import("../host/config.ts");

test("config.json reads the same with or without a UTF-8 BOM", () => {
  const config = { url: "http://localhost:3350", hub: { listen: "localhost:3350" } };
  for (const prefix of ["", "\uFEFF"]) {
    writeFileSync(CONFIG_FILE, prefix + JSON.stringify(config));
    assert.deepEqual(readConfig(), config);
  }
  writeFileSync(CONFIG_FILE, "\uFEFF{");
  assert.throws(readConfig, SyntaxError);
});

test("rules.json ignores a leading UTF-8 BOM but preserves one inside a value", () => {
  const askFirst = ["要\uFEFF确认"];
  const text = JSON.stringify({ sources: {}, agents: {}, rules: [], askFirst });
  const read = (json: string) => parseRules(json, 0, "UTC");
  const rules = read("\uFEFF" + text);
  assert.deepEqual(rules, read(text));
  assert.deepEqual(rules.askFirst, askFirst);
  assert.throws(() => read(text + "\uFEFF"), RulesError);
});
