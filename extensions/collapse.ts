/**
 * pi-collapse — прошлые ответы ассистента свёрнуты до N строк, последний — целиком.
 *
 *   /collapse            меню настроек
 *   /collapse on|off     включить/выключить
 *   /collapse 7          оставлять 7 строк (по умолчанию 7)
 *   Ctrl+Alt+C           быстрое переключение
 *
 * Настройки: ~/.pi/agent/pi-collapse.json → { "lines": 7, "enabled": true }
 *
 * Почему не по timestamp: в живом TUI у трансформера context.timestamp всегда
 * undefined (поле заполняется только при рендере из сохранённых записей сессии),
 * поэтому «последний ответ» опознаётся по тексту его блоков. Предел: два
 * идентичных ответа подряд не различить — оба останутся полными.
 *
 * Для перерисовки ранее отрисованных ответов в pi нет API, поэтому дёргаем
 * ctx.ui.setHiddenThinkingLabel() — он пересобирает все ответы. Побочный эффект:
 * сбрасывает раскрытие thinking по Ctrl+T и кастомную подпись скрытого thinking.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Config = { lines: number; enabled: boolean };

const CONFIG_PATH = process.env.PI_COLLAPSE_CONFIG ?? join(homedir(), ".pi/agent/pi-collapse.json");
const DEFAULTS: Config = { lines: 7, enabled: true };
const MIN_LINES = 1;
const MAX_LINES = 500;
const THINKING_LABEL = "Thinking..."; // "" — скрыть подписи thinking у всех ответов (это глобально, и у последнего тоже)
const MIN_HIDDEN = 2; // не сворачивать, если спрячется 2 строки или меньше

/** Тексты текстовых блоков последнего ответа; null — ещё не знаем, ничего не трогаем. */
let newest: Set<string> | null = null;

// После /reload старый экземпляр остаётся в уже созданных компонентах чата и
// продолжил бы сворачивать по своим устаревшим настройкам. Поэтому вся логика
// сведена в один реестр на globalThis: трансформер любого экземпляра зовёт fold
// самого свежего.
const REGISTRY = Symbol.for("pi-collapse");
const registry = ((globalThis as any)[REGISTRY] ??= { fold: (markdown: string) => markdown }) as {
  fold: (markdown: string, isStreaming?: boolean) => string;
};
const FOLDED_MARKER = /\*… ещё \d+ (?:строка|строки|строк)\*$/;
// Обрывки служебной разметки вызова инструмента, попадающие в текст ответа.
const JUNK_LINE = [
  /^\s*<\/?parameter[^>]*>\s*$/,
  /^\s*<\|[^|]*\|?>\s*$/,
  /^\s*dsml\s+invoke\b.*$/i,
  /^\s*invoke\s+name=["'][^"']*["'][^>]*>\s*$/i,
];

/** Вырезает такие строки из текста ответа; внутри блоков кода правит ничего. */
const stripJunk = (markdown: string): string => {
  const lines = markdown.split("\n");
  if (!lines.some((line) => JUNK_LINE.some((re) => re.test(line)))) return markdown;
  let fence = false;
  let dropped = false;
  const kept = lines.filter((line) => {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fence = !fence;
      return true;
    }
    if (fence || !JUNK_LINE.some((re) => re.test(line))) return true;
    dropped = true;
    return false;
  });
  return dropped ? kept.join("\n") : markdown;
};

const clampLines = (value: unknown): number => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(MAX_LINES, Math.max(MIN_LINES, n)) : DEFAULTS.lines;
};

const loadConfig = (): Config => {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<Config>;
    return { lines: clampLines(raw.lines), enabled: raw.enabled !== false };
  } catch {
    return { ...DEFAULTS };
  }
};

let config = loadConfig();

const saveConfig = (patch: Partial<Config>) => {
  config = { ...config, ...patch, lines: clampLines(patch.lines ?? config.lines) };
  try {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
  } catch {}
};

const answerTexts = (message: { content?: unknown } | undefined): Set<string> => {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return new Set(
    blocks
      .filter((b: { type?: string; text?: string }) => b.type === "text" && typeof b.text === "string")
      .map((b: { text: string }) => b.text.trim())
      .filter(Boolean),
  );
};

/** «4 строки», «10 строк», «21 строка» */
const linesWord = (n: number) =>
  n % 10 === 1 && n % 100 !== 11 ? "строка" : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? "строки" : "строк";

const redraw = (ctx: ExtensionContext) => ctx.ui.setHiddenThinkingLabel(THINKING_LABEL);

/** Логика активного экземпляра: почистить текст, затем свернуть прошлый ответ. */
const transform = (raw: string, isStreaming = false): string => {
  const markdown = stripJunk(raw);
  if (isStreaming || !config.enabled || !newest) return markdown;
  // «последний» сравниваем по исходному тексту: чистка могла его изменить
  if (newest.has(raw.trim()) || FOLDED_MARKER.test(markdown.trimEnd())) return markdown;
  const lines = markdown.split("\n");
  const hidden = lines.length - config.lines;
  if (hidden <= MIN_HIDDEN) return markdown;
  return [...lines.slice(0, config.lines), `*… ещё ${hidden} ${linesWord(hidden)}*`].join("\n");
};
registry.fold = transform; // этот экземпляр — активный

const rememberNewest = (entries: readonly { type?: string; message?: { role?: string; content?: unknown } }[]) => {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "message" && entry.message?.role === "assistant") {
      newest = answerTexts(entry.message);
      return true;
    }
  }
  return false;
};

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    if (!rememberNewest(ctx.sessionManager.getEntries())) newest = new Set();
  });

  // Начало нового хода: всё прошлое сворачиваем сразу, до печати нового ответа.
  pi.on("before_agent_start", (_event, ctx: ExtensionContext) => {
    newest = new Set();
    redraw(ctx);
  });

  pi.on("message_end", (event, ctx: ExtensionContext) => {
    if (event.message?.role !== "assistant") return;
    const texts = answerTexts(event.message);
    // Сообщение без текста (только thinking или вызовы инструментов) — не ответ, «последний» не меняем.
    if (texts.size > 0) newest = texts;
    redraw(ctx);
  });

  const apply = (patch: Partial<Config>, ctx: ExtensionContext) => {
    saveConfig(patch);
    redraw(ctx);
    ctx.ui.notify(
      config.enabled ? `Прошлые ответы сворачиваются до ${config.lines} ${linesWord(config.lines)}` : "Прошлые ответы развёрнуты",
      "info",
    );
  };

  pi.registerShortcut("ctrl+alt+c", {
    description: "Свернуть/развернуть прошлые ответы",
    handler: (ctx) => apply({ enabled: !config.enabled }, ctx),
  });

  pi.registerCommand("collapse", {
    description: "Прошлые ответы: /collapse — настройки, /collapse on|off, /collapse 7",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "on" || arg === "off") return apply({ enabled: arg === "on" }, ctx);
      if (/^\d+$/.test(arg)) return apply({ lines: Number(arg) }, ctx);
      if (arg) {
        ctx.ui.notify("Использование: /collapse · /collapse on|off · /collapse <число строк>", "warning");
        return;
      }
      const toggle = config.enabled ? "Выключить" : "Включить";
      const linesLabel = `Число строк: ${config.lines}`;
      const choice = await ctx.ui.select("Сворачивание прошлых ответов", [toggle, linesLabel]);
      if (choice === toggle) return apply({ enabled: !config.enabled }, ctx);
      if (choice === linesLabel) {
        const value = await ctx.ui.input("Сколько строк оставлять от прошлого ответа?", String(config.lines));
        if (value && /^\d+$/.test(value.trim())) apply({ lines: Number(value.trim()) }, ctx);
      }
    },
  });

  pi.registerMarkdownTransformer(
    (markdown, { messageType, isStreaming }) =>
      messageType === "assistant" ? registry.fold(markdown, isStreaming) : markdown,
    { messageTypes: ["assistant"] },
  );
}
