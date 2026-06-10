import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const DATA = path.join(__dirname, "data");
const SUBS = path.join(DATA, "submissions");
fs.mkdirSync(SUBS, { recursive: true });
const CONFIG_FILE = path.join(DATA, "config.json");

const API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.MODEL || "claude-sonnet-4-5-20250929";
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || "admin";
const PORT = process.env.PORT || 3000;

const DEFAULT_CONFIG = {
  qRu: process.env.Q_RU || "Расскажите, почему вы хотите работать в нашей компании и какие ваши качества помогут в работе с клиентами. Напишите 3–5 предложений.",
  qUz: process.env.Q_UZ || "Mijozlar bilan ishlashda eng muhim deb bilgan fazilatlaringizni va nega aynan shu ishni tanlaganingizni yozing. 3–5 ta gap yozing.",
  script: process.env.SCRIPT || "both",
  threshold: Number(process.env.THRESHOLD) || 70
};
function loadConfig() {
  try { return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) }; }
  catch { return { ...DEFAULT_CONFIG }; }
}
function saveConfig(c) { fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2)); }
if (!fs.existsSync(CONFIG_FILE)) saveConfig(DEFAULT_CONFIG);

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png"
};

function sendJSON(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let d = "";
    req.on("data", c => { d += c; if (d.length > 2e6) req.destroy(); });
    req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}
function getQuery(url) {
  const q = {}; const i = url.indexOf("?");
  if (i >= 0) new URLSearchParams(url.slice(i + 1)).forEach((v, k) => q[k] = v);
  return q;
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = req.url.split("?")[0];
    if (urlPath.startsWith("/api/")) return await handleApi(req, res, urlPath, getQuery(req.url));
    // static files
    let f = urlPath === "/" ? "/index.html" : urlPath;
    const filePath = path.join(PUBLIC, path.normalize(f).replace(/^([/\\.]+)/, ""));
    if (!filePath.startsWith(PUBLIC)) { res.writeHead(403); return res.end("forbidden"); }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { "content-type": TYPES[path.extname(filePath)] || "application/octet-stream" });
      res.end(data);
    });
  } catch (e) { sendJSON(res, 500, { error: String(e.message || e) }); }
});

async function handleApi(req, res, urlPath, query) {
  const method = req.method;
  const body = method === "POST" ? await readBody(req) : {};
  const isAdmin = ((body && body.passcode) || query.passcode) === ADMIN_PASSCODE;

  if (urlPath === "/api/config" && method === "GET") {
    const c = loadConfig(); return sendJSON(res, 200, { qRu: c.qRu, qUz: c.qUz, script: c.script });
  }
  if (urlPath === "/api/config" && method === "POST") {
    if (!isAdmin) return sendJSON(res, 401, { error: "unauthorized" });
    const c = loadConfig();
    ["qRu", "qUz", "script", "threshold"].forEach(k => { if (body[k] !== undefined) c[k] = body[k]; });
    saveConfig(c); return sendJSON(res, 200, { ok: true, config: c });
  }
  if (urlPath === "/api/submit" && method === "POST") {
    const { name, position, answerRu, answerUz } = body;
    if (!name || !answerRu || !answerUz) return sendJSON(res, 400, { error: "missing fields" });
    const id = Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    const rec = { id, name, position: position || "", answerRu, answerUz, ts: Date.now(), evalRu: null, evalUz: null };
    fs.writeFileSync(path.join(SUBS, id + ".json"), JSON.stringify(rec));
    return sendJSON(res, 200, { ok: true, id });
  }
  if (urlPath === "/api/results" && method === "GET") {
    if (!isAdmin) return sendJSON(res, 401, { error: "unauthorized" });
    const subs = fs.readdirSync(SUBS).filter(f => f.endsWith(".json")).map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(SUBS, f), "utf8")); } catch { return null; }
    }).filter(Boolean).sort((a, b) => b.ts - a.ts);
    return sendJSON(res, 200, { submissions: subs, threshold: loadConfig().threshold });
  }
  if (urlPath === "/api/evaluate" && method === "POST") {
    if (!isAdmin) return sendJSON(res, 401, { error: "unauthorized" });
    if (!API_KEY) return sendJSON(res, 500, { error: "ANTHROPIC_API_KEY не задан на сервере" });
    const file = path.join(SUBS, (body.id || "") + ".json");
    if (!fs.existsSync(file)) return sendJSON(res, 404, { error: "not found" });
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    const cfg = loadConfig();
    try {
      const [ru, uz] = await Promise.all([
        evaluate("ru", cfg.qRu, rec.answerRu, cfg.script),
        evaluate("uz", cfg.qUz, rec.answerUz, cfg.script)
      ]);
      rec.evalRu = ru; rec.evalUz = uz;
      fs.writeFileSync(file, JSON.stringify(rec));
      return sendJSON(res, 200, { ok: true, submission: rec });
    } catch (e) { return sendJSON(res, 500, { error: String(e.message || e) }); }
  }
  if (urlPath === "/api/clear" && method === "POST") {
    if (!isAdmin) return sendJSON(res, 401, { error: "unauthorized" });
    fs.readdirSync(SUBS).filter(f => f.endsWith(".json")).forEach(f => fs.unlinkSync(path.join(SUBS, f)));
    return sendJSON(res, 200, { ok: true });
  }
  return sendJSON(res, 404, { error: "unknown endpoint" });
}

async function evaluate(lang, question, answer, script) {
  const langName = lang === "ru" ? "русском" : "узбекском";
  let scriptNote = "";
  if (lang === "uz") {
    scriptNote = script === "latin" ? "Ответ ожидается на узбекском латиницей (oʻzbek lotin)."
      : script === "cyrillic" ? "Ответ ожидается на узбекском кириллицей (ўзбек кирилл)."
      : "Ответ может быть на узбекском как латиницей, так и кириллицей — оба варианта корректны.";
  }
  const prompt = `Ты — строгий, но справедливый эксперт по оценке владения ${langName} языком на собеседовании при приёме в клиентскую поддержку.
Оцени письменный ответ кандидата ТОЛЬКО по качеству языка: орфография, грамматика, пунктуация, лексика, согласование слов, связность. НЕ оценивай содержание или мнение.
${scriptNote}
Найди ВСЕ ошибки. Для каждой укажи: точную цитату ошибочного фрагмента (как в тексте), правильный вариант, тип ошибки и краткое объяснение правила (почему правильно именно так).
Затем приведи полностью исправленный, грамотный вариант ответа целиком.
Если текст написан НЕ на ${langName} языке, транслитом, бессмыслицей или пуст — поставь is_target_language=false и score=0.
Шкала score: 90-100 безупречно; 75-89 хорошо с мелкими ошибками; 60-74 заметные ошибки; ниже 60 слабое владение.

Вопрос: «${question}»
Ответ кандидата: «${answer}»

Верни ТОЛЬКО валидный JSON без markdown и пояснений:
{"is_target_language":true,"score":85,"level":"B2","errors":[{"fragment":"цитата ошибки","correction":"как правильно","type":"орфография|грамматика|пунктуация|лексика|согласование","explanation":"кратко почему"}],"corrected":"полный исправленный текст ответа","summary":"вывод 1-2 предложения на русском"}`;

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 1500, messages: [{ role: "user", content: prompt }] })
  });
  if (!r.ok) { const t = await r.text(); throw new Error("Claude API " + r.status + ": " + t.slice(0, 300)); }
  const data = await r.json();
  let txt = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  txt = txt.replace(/```json/g, "").replace(/```/g, "").trim();
  const m = txt.match(/\{[\s\S]*\}/); if (m) txt = m[0];
  const o = JSON.parse(txt);
  return {
    is_target_language: !!o.is_target_language,
    score: Math.max(0, Math.min(100, Number(o.score) || 0)),
    level: o.level || "",
    errors: Array.isArray(o.errors) ? o.errors : [],
    corrected: o.corrected || "",
    summary: o.summary || ""
  };
}

server.listen(PORT, () => {
  console.log("Языковой тест запущен:  http://localhost:" + PORT);
  console.log("Панель оценщика:        откройте адрес выше, нажмите ⚙ и введите код (ADMIN_PASSCODE)");
  if (!API_KEY) console.log("ВНИМАНИЕ: ANTHROPIC_API_KEY не задан — проверка ответов работать не будет.");
});
