import { test } from "node:test";
import assert from "node:assert/strict";
import { EXTRA_KEYS, EXTRA_STRINGS_RAW, extraString } from "../build/ts/i18n-extra.js";
import { SUPPORTED_LANGS, t } from "../build/ts/i18n.js";

test("every locale list in i18n-extra has exactly one non-empty string per key", () => {
  for (const [lang, list] of Object.entries(EXTRA_STRINGS_RAW)) {
    assert.equal(list.length, EXTRA_KEYS.length, `${lang} has ${list.length} strings, expected ${EXTRA_KEYS.length}`);
    list.forEach((s, i) => assert.ok(typeof s === "string" && s.trim().length > 0, `${lang}.${EXTRA_KEYS[i]} is empty`));
  }
});

test("every supported language resolves every extra key (own translation or the English fallback)", () => {
  for (const lang of SUPPORTED_LANGS) {
    for (const key of EXTRA_KEYS) {
      const value = t(key, lang);
      assert.ok(value && value !== key, `t(${key}, ${lang}) fell through to the raw key`);
    }
  }
});

test("only the English variants fall back to the generic English list", () => {
  const withoutOwnList = SUPPORTED_LANGS.filter((lang) => !EXTRA_STRINGS_RAW[lang]);
  assert.deepEqual([...withoutOwnList].sort(), ["en_GB", "en_US"]);
});

test("extraString returns undefined for a key it doesn't own, so t() keeps looking", () => {
  assert.equal(extraString("appTitle", "en"), undefined);
  assert.notEqual(t("appTitle", "en"), "appTitle");
});

test("a translated extra string is used ahead of the English one", () => {
  assert.equal(t("obNext", "ru"), "Далее");
  assert.equal(t("obNext", "es_419"), t("obNext", "es"));
  assert.equal(t("obNext", "en_GB"), "Next");
});
