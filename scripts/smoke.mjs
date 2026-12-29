#!/usr/bin/env node
/** Smoke: свёртка по настройкам, последний ответ цел, стриминг не трогаем. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pi-collapse-"));
const configPath = join(dir, "config.json");
writeFileSync(configPath, JSON.stringify({ lines: 7, enabled: true }));
process.env.PI_COLLAPSE_CONFIG = configPath;

const { default: collapse } = await import("../extensions/collapse.ts");
const api = { transformers: [], handlers: {} };
api.on = (name, fn) => (api.handlers[name] = fn);
api.registerShortcut = () => {};
api.registerCommand = () => {};
api.registerMarkdownTransformer = (fn) => api.transformers.push(fn);

const text = (n, tag) => Array.from({ length: n }, (_, i) => `${tag} строка ${i + 1}`).join("\n");
const last = text(9, "ПОСЛЕДНИЙ");
const ctx = {
  ui: { setHiddenThinkingLabel() {}, notify() {} },
  sessionManager: { getEntries: () => [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: last }] } }] },
};

collapse(api);
api.handlers.session_start({}, ctx);
const transform = (markdown, extra = {}) =>
  api.transformers.reduce((acc, fn) => fn(acc, { messageType: "assistant", isStreaming: false, ...extra }), markdown);

const folded = transform(text(20, "ПРОШЛЫЙ"));
const lines = folded.split("\n");
const checks = [
  [lines.length === 8, `20 строк → 7 + маркер, получилось ${lines.length}`],
  [lines[7] === "*… ещё 13 строк*", `маркер: ${JSON.stringify(lines[7])}`],
  [transform(last) === last, "последний ответ не тронут"],
  [transform(text(20, "X"), { isStreaming: true }) === text(20, "X"), "стриминг не тронут"],
  [transform(folded) === folded, "повторный проход не портит"],
  [
    transform(["прошлый ответ", "</parameter>", "dsml invoke name=\"bash\"", "ещё строка"].join("\n")) ===
      "прошлый ответ\nещё строка",
    "обрывки служебной разметки вырезаны",
  ],
  [
    transform(["текст", "```", 'invoke name="x"', "```"].join("\n")) === ["текст", "```", 'invoke name="x"', "```"].join("\n"),
    "внутри блока кода ничего не вырезается",
  ],
  [
    transform(["последний", "</parameter>"].join("\n")) === "последний",
    "чистка работает и у последнего ответа",
  ],
];
let failed = 0;
for (const [ok, label] of checks) {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${label}`);
}
process.exit(failed ? 1 : 0);
