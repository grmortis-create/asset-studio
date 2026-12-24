import assert from "node:assert/strict";
import { answerJump, promptJump, whenOf } from "../src/components/promptJump";

// Claude rows go by their id, so ten times "continue" is ten different places.
assert.equal(promptJump({ id: "abc", at: 1, text: "continue" }), "id:abc");
// GPT rows go by the text, cut as the chat cuts it (an emoji is two units there).
const long = "😀".repeat(100);
assert.equal(promptJump({ id: "1", at: 1, text: "x", key: long }), "u:" + long.slice(0, 120));
assert.equal(promptJump({ id: "1", at: 1, text: "x", key: "" }), "u:");
assert.equal(answerJump({ id: "1", at: 1, text: "x", answer: "y".repeat(300) }), "a:" + "y".repeat(120));

const now = new Date(2026, 11, 24, 12, 0).getTime();
assert.equal(whenOf(new Date(2026, 11, 24, 9, 5).getTime() / 1000, now), "09:05");
assert.equal(whenOf(new Date(2026, 7, 18, 16, 36).getTime() / 1000, now), "18 Aug 16:36");
assert.equal(whenOf(0, now), "");
console.log("promptjump: ok");
