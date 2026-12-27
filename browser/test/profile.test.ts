import test from "node:test";
import assert from "node:assert/strict";

import { parseKeyChord } from "../src/profile.ts";

test("parseKeyChord 能按出加号键", () => {
  for (const chord of ["+", " + "]) {
    const { key, modifiers, text } = parseKeyChord(chord);
    assert.deepEqual({ key, modifiers, text }, { key: "+", modifiers: 0, text: "+" });
  }
  for (const chord of ["Control++", "Control + +"]) {
    const { key, modifiers, text } = parseKeyChord(chord);
    assert.deepEqual({ key, modifiers, text }, { key: "+", modifiers: 2, text: "" });
  }
  assert.throws(() => parseKeyChord("Hyper++"), /不支持的修饰键：Hyper/);
});

test("parseKeyChord 不把标点的字符码当成虚拟键码，否则句号会变成 Delete、括号会变成方向键", () => {
  for (const char of [".", "-", "%", "'", "(", "&", "#", "$", "!"]) {
    const { key, text, windowsVirtualKeyCode } = parseKeyChord(char);
    assert.deepEqual({ key, text, windowsVirtualKeyCode }, { key: char, text: char, windowsVirtualKeyCode: undefined });
  }
  assert.equal(parseKeyChord("a").windowsVirtualKeyCode, 65);
  assert.equal(parseKeyChord("7").windowsVirtualKeyCode, 55);
});
