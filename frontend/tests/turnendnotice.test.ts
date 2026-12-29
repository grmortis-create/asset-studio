// The notification names the project that finished, and a click opens that project.
// Run: npm run test:turnendnotice
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { join } from "node:path";
import { turnEndNotice } from "../src/components/turnEndNotice";

const roots = [
  { id: "c--Users-me-Downloads-STUDIO", name: "STUDIO", path: "C:\\Users\\me\\Downloads\\STUDIO" },
  { id: "c--Users-me-Desktop-my-game", name: "My Game", path: "C:\\Users\\me\\Desktop\\my game" },
];
assert.deepEqual(turnEndNotice("c--Users-me-Downloads-STUDIO", "claude", roots),
  { title: "STUDIO finished", body: "Claude is done. Click to open this project.", path: roots[0].path });
// the drive letter in the other case is the same project
assert.equal(turnEndNotice("C--Users-me-Desktop-my-game", "codex", roots).title, "My Game finished");
assert.equal(turnEndNotice("C--Users-me-Desktop-my-game", "codex", roots).body, "GPT is done. Click to open this project.");
// a folder that is in no list: a readable name, and no promise that a click opens it
assert.deepEqual(turnEndNotice("d--work-old-thing", "claude", roots), { title: "work old thing finished", body: "Claude is done.", path: "" });

// the desktop side: each notification opens its own project, also when a later one came in between
const { noticeBoard } = createRequire(join(process.cwd(), "package.json"))("./electron/notices.cjs");
const made: any[] = [], opened: string[] = [];
class Fake extends EventEmitter {
  static isSupported() { return true; }
  o: any; shown = false;
  constructor(o: any) { super(); this.o = o; made.push(this); }
  show() { this.shown = true; }
}
const show = noticeBoard({ Notification: Fake, icon: undefined, open: (p: string) => opened.push(p) });
show({ title: "A finished", body: "x", path: "C:\\a" });
show({ title: "B finished", path: "C:\\b" });
show({ title: "Asset Studio" });
assert.ok(made.every((n) => n.shown));
made[0].emit("click"); made[2].emit("click"); made[1].emit("click");
assert.deepEqual(opened, ["C:\\a", "", "C:\\b"]);
console.log("turnendnotice: ok");
