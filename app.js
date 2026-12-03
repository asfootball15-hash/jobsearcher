/* JobSearcher PWA
   Всё считается и хранится на телефоне. При первом запуске база один раз
   забирается с компьютера по домашней сети (../data/vacancies.json) и дальше
   живёт в IndexedDB; если сети нет — грузится кнопкой файлом. */

"use strict";

const MODES = ["подработка", "удаленная", "рост"];
const LABEL = { подработка: "Подработка", удаленная: "Удалённая", рост: "Рост" };
const DB_NAME = "jobsearcher";
const DB_VER = 4;

let db = null;          // база вакансий
let decisions = {};     // id -> "liked" | "skipped" | "responded"
let meta = {};          // id -> { v, at, mode } — полная запись решения
let undoStack = [];     // id в порядке решений
let MODE = "удаленная";
let LIKED_MODE = "удаленная";
let queue = [];         // очередь карточек текущей вкладки
let qi = 0;             // индекс в очереди
let filterMin = 0;      // минимальный балл для свайпа
let filterCity = "all";
let busy = false;
let idb = null;         // соединение с IndexedDB (отдельно от базы вакансий!)
let lastFetchError = null; // почему не удалось забрать базу с компьютера
let favs = {};          // id -> { at, mode } — избранное
let edits = {};         // "id|mode" -> отредактированный вручную текст письма

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

// стрелка «скрыть/раскрыть» для полного описания вакансии
function bindDescToggles(host) {
  host.querySelectorAll("[data-dt]").forEach((b) => {
    b.onclick = () => {
      const df = $("DF-" + b.dataset.dt);
      if (!df) return;
      df.hidden = !df.hidden;
      const chev = b.querySelector(".chev");
      if (chev) chev.textContent = df.hidden ? "▸" : "▾";
    };
  });
}

const descBlock = (r) => (r.description ? `<button class="desc-toggle" data-dt="${esc(r.id)}">` +
  `<span class="chev">▸</span> Описание полностью</button>` +
  `<div class="desc-full" id="DF-${esc(r.id)}" hidden>${esc(r.description)}</div>` : "");

// подпись кнопки-ссылки: не все источники — hh
const openLabel = (r) => ((r.src || "hh") === "hh" ? "Открыть на hh" : "Открыть вакансию");

/* ---------------- проверка базы ---------------- */

const need = ["id", "title", "scores"];
const validDb = (d) => !!d && Array.isArray(d.jobs) && d.jobs.every((j) => need.every((k) => k in j));

/* ---------------- IndexedDB ---------------- */

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
      if (!d.objectStoreNames.contains("decisions")) d.createObjectStore("decisions");
      if (!d.objectStoreNames.contains("letters")) d.createObjectStore("letters");
      if (!d.objectStoreNames.contains("extras")) d.createObjectStore("extras");
      if (!d.objectStoreNames.contains("favs")) d.createObjectStore("favs");
      if (!d.objectStoreNames.contains("edits")) d.createObjectStore("edits");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode) {
  return idb.transaction(store, mode).objectStore(store);
}

function put(store, key, val) {
  return new Promise((res, rej) => {
    const r = tx(store, "readwrite").put(val, key);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}

function get(store, key) {
  return new Promise((res, rej) => {
    const r = tx(store, "readonly").get(key);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

function getAll(store) {
  return new Promise((res, rej) => {
    const r = tx(store, "readonly").getAll();
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

function getAllKeys(store) {
  return new Promise((res, rej) => {
    const r = tx(store, "readonly").getAllKeys();
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

function clearStore(store) {
  return new Promise((res, rej) => {
    const r = tx(store, "readwrite").clear();
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}

function del(store, key) {
  return new Promise((res, rej) => {
    const r = tx(store, "readwrite").delete(key);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}

/* ---------------- адрес компьютера и токен ---------------- */

/* Сайт может жить на онлайн-хостинге, а компьютер — дома или за туннелем.
   Адрес и токен хранятся в телефоне (IndexedDB) и задаются в профиле. */

let pcbase = "";  // адрес компьютера, без слэша на конце
let pctoken = ""; // токен доступа к API компьютера

async function loadPcCfg() {
  try {
    pcbase = String((await get("kv", "pcbase")) || "").trim().replace(/\/+$/, "");
    pctoken = String((await get("kv", "pctoken")) || "").trim();
  } catch (e) { /* пусто — возьмём дефолт */ }
  if (!pcbase) {
    // открыто с самого компьютера (домашняя сеть) — он и есть источник;
    // иначе (онлайн-хостинг, файл) — домашний адрес по умолчанию
    pcbase = (location.protocol.startsWith("http") &&
              /(^|\.)192\.168\./.test(location.hostname) || location.hostname === "localhost")
      ? location.origin
      : "http://192.168.0.111:8765";
  }
}

function pcUrl(path, withToken) {
  let url = pcbase + path;
  if (withToken && pctoken) {
    url += (path.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(pctoken);
  }
  return url;
}

function pcHeaders(extra) {
  const h = Object.assign({}, extra || {});
  if (pctoken) h["X-JS-Token"] = pctoken;
  return h;
}

/* ---------------- загрузка базы с компьютера ---------------- */

// Один раз забирает базу с компьютера и кладёт её в IndexedDB.
// Любая ошибка (нет сети, таймаут, битый файл) -> null, тогда зовём ручную загрузку.
async function fetchDb() {
  if (!location.protocol.startsWith("http")) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(pcUrl("/data/vacancies.json", true), {
      cache: "no-store",
      signal: ctrl.signal,
    });
    if (res.status === 401) throw new Error("токен не подошёл");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!validDb(data)) throw new Error("bad shape");
    await put("kv", "db", data);
    toast("База с компьютера: " + data.jobs.length + " вакансий");
    return data;
  } catch (e) {
    lastFetchError = String((e && (e.name || e.message)) || e);
    console.warn("fetchDb", e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- утилиты ---------------- */

function toast(msg, ms = 1800) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("on");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("on"), ms);
}

function money(r) {
  const s = (r.salaryRaw || "").replace(/\s+/g, " ").trim();
  return s.length > 40 ? s.slice(0, 39) + "…" : s;
}

function workLabel(r) {
  const wf = (r.workFormat || "").toLowerCase();
  if (wf.includes("гибрид")) return "гибрид";
  if (wf.includes("удал")) return "удалённо";
  if (wf) return "офис";
  return "";
}

function totalOf(r, m) {
  const s = r.scores && r.scores[m];
  return s ? s.total : null;
}

/* ---------------- письмо ---------------- */

function letter(r, m) {
  const sc = (r.scores && r.scores[m]) || {};
  const sub = sc.subs || {};
  const bits = [];

  if (sub.match >= 4) bits.push("по задачам это почти мой текущий профиль");
  else if (sub.match >= 3) bits.push("примерно половина задач — то, что я делаю сейчас");

  const title = r.titleRaw || r.title || "";
  if (/аналит/i.test(title)) bits.push("аналитика и цифры — моя ежедневная работа");
  if (/категор|ассортимент|закуп/i.test(title)) bits.push("категорийное управление и ассортимент — мой прямой опыт");
  if (/маркетплейс|e-?com/i.test(r.description || "")) bits.push("с маркетплейсами работаю не понаслышке, в том числе в собственном магазине");

  const aiBit = sub.ai >= 3
    ? "Рутину закрываю автоматизацией: n8n и API вместо ручных выгрузок."
    : "";

  return [
    "Здравствуйте!",
    "",
    `Откликаюсь на вакансию «${title}»${r.company ? ` в ${r.company}` : ""}.`,
    "",
    "Сейчас я категорийный менеджер в аудио: ассортимент, ABC-XYZ, страховой запас, " +
      "юнит-экономика, отслеживание DSI и GMROI. Раньше работал в X5 и Ozon.",
    bits.length ? "По вакансии вижу, что " + bits.join("; ") + "." : "",
    aiBit,
    "",
    "Буду рад обсудить, что именно нужно сделать в первые месяцы.",
    "",
    "С уважением,",
  ].filter((x) => x !== "").join("\n");
}

/* -------- письмо от нейросети: сначала с телефона напрямую, иначе через компьютер.
   Ключ хранится только в этом телефоне (IndexedDB) и уходит только на api.deepseek.com
   по HTTPS. На компьютер ключ не пересылается никогда. -------- */

function hstr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return String(h);
}

function profHash(p) {
  return hstr(JSON.stringify([p.experience || "", p.sample || ""]));
}

function sigOf(p) {
  const lines = ["С уважением,"];
  if ((p.name || "").trim()) lines.push(p.name.trim());
  const contact = [
    (p.email || "").trim() ? "почта: " + p.email.trim() : "",
    (p.tg || "").trim() ? "тг: " + p.tg.trim() : "",
  ].filter(Boolean).join(" · ");
  if (contact) lines.push(contact);
  return lines.join("\n");
}

// держим текст запроса тем же, что и на сервере (jobsearcher.py, ai_letter_text)
const DS_SYS = "Ты пишешь короткие сопроводительные письма на русском для откликов на " +
  "вакансии. От первого лица, 4-7 предложений, живо и по делу. Используй " +
  "ТОЛЬКО факты из профиля кандидата, ничего не выдумывай. Не пиши " +
  "приветствие, подпись, имя и контакты — их добавят отдельно.";

function dsUserMsg(r, m, profile, extra) {
  const modeHint = {
    "подработка": "Подработка: удалённо, быстро заработать",
    "удаленная": "Удалённая работа: стабильная удалённая роль",
    "рост": "Рост: высокая вилка, Москва",
  }[m] || m;
  const exp = (profile.experience || "").trim();
  const sample = (profile.sample || "").trim();
  let msg = "ПРОФИЛЬ КАНДИДАТА:\n" + (exp ? "Опыт работы: " + exp : "(профиль не заполнен)");
  if (sample) msg += "\n\nПРИМЕР ПИСЬМА КАНДИДАТА (сохрани его стилистику и тон):\n" + sample;
  msg +=
    "\n\nЦЕЛЬ ОТКЛИКА: " + modeHint +
    "\n\nВАКАНСИЯ: «" + (r.titleRaw || r.title || "") + "», компания: " + (r.company || "не указана");
  const ex = (extra || "").trim();
  if (ex) msg += "\n\nДОП. ИНФОРМАЦИЯ ОТ КАНДИДАТА (учти её в первую очередь):\n" + ex;
  msg += "\n\nТЕКСТ ВАКАНСИИ:\n" + (r.description || "").slice(0, 4000) +
    "\n\nНапиши середину письма: почему кандидат подходит и чем цепляет именно эта вакансия.";
  return msg;
}

async function letterCacheGet(k) {
  try { return await get("letters", k); } catch (e) { return null; }
}

async function letterCachePut(k, body) {
  try { await put("letters", k, { body, at: Date.now() }); } catch (e) { /* не критично */ }
}

// прямая просьба к deepseek с телефона. Возвращает середину письма или throws.
async function deepseekDirect(key, r, m, profile, extra) {
  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + key,
    },
    body: JSON.stringify({
      model: "deepseek-chat",
      temperature: 0.7,
      max_tokens: 500,
      messages: [
        { role: "system", content: DS_SYS },
        { role: "user", content: dsUserMsg(r, m, profile, extra) },
      ],
    }),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const d = await res.json();
  return (d.choices && d.choices[0] && d.choices[0].message &&
          d.choices[0].message.content || "").trim();
}

// середина письма: кэш -> телефон напрямую -> компьютер -> null (тогда шаблон).
// force=true — переписать заново и перетереть кэш.
async function letterBody(r, m, profile, extra, force) {
  const ex = (extra || "").trim();
  const ck = r.id + "|" + m + "|" + profHash(profile) + "|" + (ex ? hstr(ex) : "-");
  if (!force) {
    const hit = await letterCacheGet(ck);
    if (hit && hit.body) return { body: hit.body, via: "cache" };
  }

  const key = String((await get("kv", "aikey")) || "").trim();
  if (key && profile.aiConsent) {
    try {
      const body = await deepseekDirect(key, r, m, profile, ex);
      if (body) {
        await letterCachePut(ck, body);
        return { body, via: "phone" };
      }
    } catch (e) {
      console.warn("deepseek direct failed", e);
      toast("Телефон до нейросети не достучался — пробую через компьютер");
    }
  }

  if (!location.protocol.startsWith("http")) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const res = await fetch(pcUrl("/api/letter"), {
      method: "POST",
      headers: pcHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ id: r.id, mode: m, profile, extra: ex, force: !!force }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const d = await res.json();
    return d.letter ? { body: d.letter, via: "server" } : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function aiLetter(r, m, extra, force) {
  const profile = await profileLocal();
  if (!profile.aiConsent) return null; // отправка в нейросеть запрещена — сразу шаблон
  const out = await letterBody(r, m, profile, extra, force);
  if (!out) return null;
  // серверный путь приходит уже с подписью; свои пути подписываем здесь
  return out.via === "server" ? out.body : out.body + "\n\n" + sigOf(profile);
}

// письмо от нейросети прошло полный цикл — вакансия «откликнута»
async function markResponded(id, mode) {
  const rec = { v: "responded", at: Date.now(), mode };
  decisions[id] = "responded";
  meta[id] = rec;
  await put("decisions", id, rec);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
}

/* ---------------- избранное ---------------- */

function starHTML(r) {
  const on = !!favs[r.id];
  return `<button class="fav-btn${on ? " on" : ""}" data-fav="${esc(r.id)}" ` +
    `aria-label="В избранное" title="В избранное">${on ? "★" : "☆"}</button>`;
}

async function toggleFav(id) {
  if (favs[id]) {
    delete favs[id];
    await del("favs", id);
    toast("Убрано из избранного");
  } else {
    const rec = { at: Date.now(), mode: meta[id] ? (meta[id].mode || MODE) : MODE };
    favs[id] = rec;
    await put("favs", id, rec);
    toast("В избранном ★");
  }
  document.querySelectorAll('[data-fav="' + id + '"]').forEach((b) => {
    b.textContent = favs[id] ? "★" : "☆";
    b.classList.toggle("on", !!favs[id]);
  });
}

function bindFavButtons(host) {
  host.querySelectorAll("[data-fav]").forEach((b) => {
    b.onclick = () => toggleFav(b.dataset.fav);
  });
}

/* ---------------- редактор письма ---------------- */

let editCtx = null;   // { key } — какое письмо сейчас открыто
let editTimer = null;

function openLetterEditor(key, title, initial) {
  editCtx = { key };
  $("edit-title").textContent = title;
  $("edit-text").value = initial || "";
  $("edit-overlay").hidden = false;
}

function closeLetterEditor() {
  $("edit-overlay").hidden = true;
  editCtx = null;
}

$("edit-close").onclick = closeLetterEditor;
// клик мимо окна (по затемнению) — тоже закрывает
$("edit-overlay").onclick = (e) => { if (e.target.id === "edit-overlay") closeLetterEditor(); };

$("edit-text").addEventListener("input", () => {
  const key = editCtx && editCtx.key;
  if (!key) return;
  clearTimeout(editTimer);
  const v = $("edit-text").value;
  editTimer = setTimeout(async () => {
    edits[key] = v;
    await put("edits", key, v);
  }, 300);
});

/* ---------------- экраны ---------------- */

let pushSkip = false; // show() вызван из обработчика системной «назад» — не пушим ещё раз

function show(id) {
  ["scr-load", "scr-swipe", "scr-liked", "scr-menu", "scr-prof", "scr-arch", "scr-anl", "scr-fav"].forEach((s) => {
    $(s).hidden = s !== id;
  });
  window.scrollTo(0, 0);
  if (pushSkip) { pushSkip = false; return; }
  try { history.pushState({ screen: id }, ""); } catch (e) {}
}

// Системная «назад» ходит по экранам приложения, а не выкидывает в браузер.
// Базовый экран — «Отбор»: с него «назад» честно выходит из приложения.
const BACK_RENDER = {
  "scr-swipe": () => { if (db) { renderTabs(); renderDeck(); } },
  "scr-liked": () => renderLiked(),
  "scr-menu": () => { renderMenu(); refreshMenuStatus(); },
  "scr-prof": () => openProfile(),
  "scr-arch": () => renderArchive(),
  "scr-anl": () => renderAnalytics(),
  "scr-fav": () => renderFav(),
};

window.addEventListener("popstate", (e) => {
  let id = (e.state && e.state.screen) || "scr-swipe";
  if (id === "scr-swipe" && !db) id = "scr-load";
  pushSkip = true;
  show(id);
  const op = BACK_RENDER[id];
  if (op) op();
});

/* ---------------- вкладки ---------------- */

function renderTabs() {
  const host = $("tabs");
  host.innerHTML = MODES.map((m) => {
    const left = remaining(m);
    return `<button class="tab" role="tab" data-m="${m}" aria-selected="${m === MODE}">` +
      `${LABEL[m]}<span class="n">${left}</span></button>`;
  }).join("");
  host.querySelectorAll(".tab").forEach((b) => {
    b.onclick = () => { MODE = b.dataset.m; buildQueue(); renderTabs(); renderDeck(); };
  });
}

/* ---------------- фильтры (Отбор и Мои отборы) ---------------- */

let flt = { srcs: new Set(), fmts: new Set(), scoreMin: null, scoreMax: null, salMin: null, salMax: null };

function salaryVal(r) {
  const cur = r.currency || "RUB";
  if (cur !== "RUB") return null; // валюты грубо не сравниваем
  return r.salaryTo || r.salaryFrom || null;
}

function passFilter(r, m) {
  const t = totalOf(r, m);
  if (flt.scoreMin != null && (t == null || t < flt.scoreMin)) return false;
  if (flt.scoreMax != null && (t == null || t > flt.scoreMax)) return false;
  if (flt.srcs.size && !flt.srcs.has(r.src || "hh")) return false;
  if (flt.fmts.size) {
    const wl = workLabel(r) || "офис";
    if (!flt.fmts.has(wl)) return false;
  }
  if (flt.salMin != null || flt.salMax != null) {
    const s = salaryVal(r);
    if (s == null) return false;
    if (flt.salMin != null && s < flt.salMin) return false;
    if (flt.salMax != null && s > flt.salMax) return false;
  }
  return true;
}

function renderFilterPanel(panel, onChange) {
  const srcs = [...new Set((db.jobs || []).map((r) => r.src || "hh"))].sort();
  const frow = (label, inner) => `<div class="frow"><div class="flabel">${label}</div>${inner}</div>`;
  const chips = (label, opts, set) =>
    frow(label, `<div class="fchips">` + opts.map((o) =>
      `<button class="fchip${set.has(o) ? " on" : ""}" data-set="${label}" data-v="${esc(o)}">${esc(o)}</button>`
    ).join("") + `</div>`);
  panel.innerHTML =
    chips("Источник", srcs, flt.srcs) +
    chips("Формат", ["удалённо", "гибрид", "офис"], flt.fmts) +
    frow("Балл", `<div class="fnum">
        <input type="number" min="0" max="100" placeholder="от" value="${flt.scoreMin ?? ""}" data-num="scoreMin">
        <input type="number" min="0" max="100" placeholder="до" value="${flt.scoreMax ?? ""}" data-num="scoreMax">
      </div>`) +
    frow("ЗП ₽/мес", `<div class="fnum">
        <input type="number" step="1000" placeholder="от" value="${flt.salMin ?? ""}" data-num="salMin">
        <input type="number" step="1000" placeholder="до" value="${flt.salMax ?? ""}" data-num="salMax">
      </div>`) +
    `<button class="btn btn-ghost btn-small f-reset">Сбросить</button>`;
  panel.querySelectorAll(".fchip").forEach((b) => {
    b.onclick = () => {
      const set = b.dataset.set === "Источник" ? flt.srcs : flt.fmts;
      const v = b.dataset.v;
      if (set.has(v)) { set.delete(v); b.classList.remove("on"); }
      else { set.add(v); b.classList.add("on"); }
      onChange();
    };
  });
  panel.querySelectorAll("[data-num]").forEach((inp) => {
    inp.onchange = () => {
      const v = parseFloat(inp.value);
      flt[inp.dataset.num] = Number.isFinite(v) ? v : null;
      onChange();
    };
  });
  panel.querySelector(".f-reset").onclick = () => {
    flt = { srcs: new Set(), fmts: new Set(), scoreMin: null, scoreMax: null, salMin: null, salMax: null };
    renderFilterPanel(panel, onChange);
    onChange();
  };
}

function fltHint() {
  const n = flt.srcs.size + flt.fmts.size +
    (flt.scoreMin != null) + (flt.scoreMax != null) +
    (flt.salMin != null) + (flt.salMax != null);
  return n ? "Фильтр · " + n : "Фильтр";
}

function setupFilterToggle(btnId, panelId, onChange) {
  const btn = $(btnId), panel = $(panelId);
  const change = () => { btn.textContent = fltHint(); onChange(); };
  btn.onclick = () => {
    if (panel.hidden) {
      renderFilterPanel(panel, change);
      panel.hidden = false;
      btn.classList.add("on");
    } else {
      panel.hidden = true;
      btn.classList.remove("on");
    }
  };
}

function pool(m) {
  if (!db) return [];
  let a = db.jobs.filter((r) => r.scores && r.scores[m]);
  if (filterMin > 0) a = a.filter((r) => totalOf(r, m) >= filterMin);
  if (filterCity === "msk") a = a.filter((r) => /москв/i.test(r.city || ""));
  a = a.filter((r) => passFilter(r, m));
  a.sort((x, y) => totalOf(y, m) - totalOf(x, m));
  return a;
}

function remaining(m) {
  return pool(m).filter((r) => !decisions[r.id]).length;
}

function buildQueue() {
  queue = pool(MODE);
  qi = 0;
  while (qi < queue.length && decisions[queue[qi].id]) qi++;
  $("left-count").textContent = remaining(MODE) + " осталось";
}

/* ---------------- карточка свайпа ---------------- */

function cardHTML(r) {
  const t = totalOf(r, MODE);
  const sc = r.scores[MODE];
  const wl = workLabel(r);
  const tags = [];
  const mm = money(r);
  if (r.src) tags.push(`<span class="chip src">${esc(r.src)}</span>`);
  if (mm) tags.push(`<span class="chip money">${esc(mm)}</span>`);
  if (r.city) tags.push(`<span class="chip">${esc(r.city)}</span>`);
  if (wl) tags.push(`<span class="chip${wl === "офис" ? " office" : ""}">${esc(wl)}</span>`);
  if (r.experience) tags.push(`<span class="chip">${esc(r.experience)}</span>`);

  return `<article class="card" data-id="${esc(r.id)}">
    ${starHTML(r)}
    <div class="score-row">
      <span class="score">${t}</span>
      <span class="score-lbl">балл под «${esc(LABEL[MODE])}»</span>
      <span class="echo">${sc.subs.match}/${sc.subs.money}/${sc.subs.format}/${sc.subs.barrier}/${sc.subs.ai}</span>
    </div>
    <h2>${esc(r.title)}</h2>
    <div class="co">${esc(r.company || "—")}</div>
    <div class="chips">${tags.join("")}</div>
    <div class="desc-scroll">${esc(r.description || "")}</div>
    <div class="why">${esc(sc.why || "")}</div>
    <div class="more">
      <a class="btn btn-secondary btn-small" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(openLabel(r))}</a>
    </div>
    <div class="stamp like" data-stamp="like">Оставить</div>
    <div class="stamp nope" data-stamp="nope">Пропустить</div>
  </article>`;
}

function renderDeck() {
  const host = $("deck");
  while (qi < queue.length && decisions[queue[qi].id]) qi++;
  const cur = queue[qi];
  const nxt = (() => {
    let k = qi + 1;
    while (k < queue.length && decisions[queue[k].id]) k++;
    return queue[k];
  })();

  if (!cur) {
    host.innerHTML = `<div class="empty">
      <h2>Всё отобрано</h2>
      <p>В этой вкладке больше нет карточек.</p>
      <button class="btn btn-primary" id="empty-liked">Открыть мои отборы</button>
      <p class="small">Или смени вкладку сверху, чтобы продолжить там.</p>
    </div>`;
    $("btn-no").disabled = true;
    $("btn-yes").disabled = true;
    const b = $("empty-liked");
    if (b) b.onclick = openLiked;
    return;
  }
  $("btn-no").disabled = false;
  $("btn-yes").disabled = false;
  host.innerHTML = (nxt ? cardHTML(nxt).replace('class="card"', 'class="card under"') : "") + cardHTML(cur);
  bindFavButtons(host);
  bindDrag(host.querySelector('.card:not(.under)'));
  $("left-count").textContent = remaining(MODE) + " осталось";
}

/* ---------------- свайп ---------------- */

function bindDrag(card) {
  if (!card || busy) return;
  let x0 = 0, y0 = 0, dx = 0, dragging = false, decided = false;
  const stLike = card.querySelector('[data-stamp="like"]');
  const stNope = card.querySelector('[data-stamp="nope"]');
  const W = () => card.offsetWidth || 320;

  function paint() {
    const rot = dx / W() * 10;
    card.style.transform = `translate(${dx}px, ${Math.abs(dx) * 0.03}px) rotate(${rot}deg)`;
    const p = Math.min(1, Math.abs(dx) / (W() * 0.45));
    stLike.style.opacity = dx > 0 ? p : 0;
    stNope.style.opacity = dx < 0 ? p : 0;
  }

  function reset() {
    card.classList.remove("drag");
    card.style.transform = "";
    stLike.style.opacity = 0;
    stNope.style.opacity = 0;
  }

  card.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    // внутри описания скроллим текст, а не двигаем карточку
    if (e.target.closest("a,button,.desc-full,.desc-scroll")) return;
    dragging = true;
    decided = false;
    x0 = e.clientX;
    y0 = e.clientY;
    dx = 0;
    card.classList.add("drag");
    card.setPointerCapture(e.pointerId);
  });

  card.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    dx = e.clientX - x0;
    const dy = e.clientY - y0;
    if (Math.abs(dy) > Math.abs(dx) * 1.4 && Math.abs(dx) < 20) return;
    e.preventDefault();
    paint();
  });

  card.addEventListener("pointerup", (e) => {
    if (!dragging) return;
    dragging = false;
    card.classList.remove("drag");
    const th = W() * 0.28;
    if (dx > th) { decided = true; commit(card, "liked"); }
    else if (dx < -th) { decided = true; commit(card, "skipped"); }
    else reset();
  });

  card.addEventListener("pointercancel", () => {
    dragging = false;
    reset();
  });
}

function commit(card, verdict) {
  if (busy || !card) return;
  busy = true;
  const id = card.dataset.id;
  const dist = (verdict === "liked" ? 1 : -1) * (card.offsetWidth + 160);
  card.classList.add("gone");
  card.style.transform = `translate(${dist}px, 40px) rotate(${verdict === "liked" ? 18 : -18}deg)`;

  setTimeout(async () => {
    decisions[id] = verdict;
    undoStack.push(id);
    await put("decisions", id, { v: verdict, at: Date.now(), mode: MODE });
    qi++;
    busy = false;
    renderTabs();
    renderDeck();
    if ($("btn-undo")) $("btn-undo").hidden = undoStack.length === 0;
  }, 240);
}

async function undo() {
  const id = undoStack.pop();
  if (!id) return;
  delete decisions[id];
  await put("decisions", id, { v: null, at: Date.now(), mode: MODE });
  let k = queue.findIndex((r) => r.id === id);
  if (k >= 0) qi = k;
  $("btn-undo").hidden = undoStack.length === 0;
  renderTabs();
  renderDeck();
}

/* ---------------- мои отборы ---------------- */

function likedList(m) {
  if (!db) return [];
  const t0 = startOfToday();
  return db.jobs
    .filter((r) => {
      const v = decisions[r.id];
      if (v === "liked") return !!(r.scores && r.scores[m]);
      // откликнутые сегодня остаются в списке на своём месте, в архив — через 24 часа
      if (v === "responded" && meta[r.id] && meta[r.id].at >= t0) {
        return (meta[r.id].mode || m) === m;
      }
      return false;
    })
    .filter((r) => passFilter(r, m))
    .sort((x, y) => totalOf(y, m) - totalOf(x, m));
}

function openLiked() {
  show("scr-liked");
  renderLiked();
}

function renderLikedTabs() {
  const host = $("liked-tabs");
  host.innerHTML = MODES.map((m) => {
    const n = likedList(m).length;
    return `<button class="tab" role="tab" data-m="${m}" aria-selected="${m === LIKED_MODE}">` +
      `${LABEL[m]}<span class="n">${n}</span></button>`;
  }).join("");
  host.querySelectorAll(".tab").forEach((b) => {
    b.onclick = () => { LIKED_MODE = b.dataset.m; renderLiked(); };
  });
}

async function renderLiked() {
  renderLikedTabs();
  const items = likedList(LIKED_MODE);
  const extras = {};
  try {
    const ev = await getAll("extras");
    const ek = await getAllKeys("extras");
    ek.forEach((k, i) => { extras[k] = ev[i] || ""; });
  } catch (e) { /* нет подсказок — пусто */ }
  $("liked-count").textContent = items.length ? items.length + " шт." : "";
  $("liked-summary").textContent = items.length
    ? "Зелёные — откликнутые сегодня: лежат на своём месте, завтра уедут в архив."
    : "";

  if (!items.length) {
    $("liked-list").innerHTML = `<div class="empty">
      <h2>Пока пусто</h2>
      <p>Здесь появятся вакансии, которые ты оставил свайпом вправо.</p>
      <button class="btn btn-primary" id="go-swipe-empty">Начать отбор</button>
    </div>`;
    const b = $("go-swipe-empty");
    if (b) b.onclick = () => { show("scr-swipe"); renderDeck(); };
    return;
  }

  $("liked-list").innerHTML = items.map((r) => {
    const isDone = decisions[r.id] === "responded";
    const t = totalOf(r, LIKED_MODE);
    const wl = workLabel(r);
    const tags = [];
    if (isDone) tags.push(`<span class="chip ok">откликнуто</span>`);
    if (r.src) tags.push(`<span class="chip src">${esc(r.src)}</span>`);
    const mm = money(r);
    if (mm) tags.push(`<span class="chip money">${esc(mm)}</span>`);
    if (r.city) tags.push(`<span class="chip">${esc(r.city)}</span>`);
    if (wl) tags.push(`<span class="chip${wl === "офис" ? " office" : ""}">${esc(wl)}</span>`);
    const acts = isDone
      ? `<button class="btn btn-secondary btn-small" data-regen="${esc(r.id)}">Переписать письмо</button>
         <button class="btn btn-secondary btn-small" data-edit="${esc(r.id)}" title="Открыть и править письмо">📄 Письмо</button>
         <a class="btn btn-secondary btn-small" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(openLabel(r))}</a>`
      : `<input class="extra" id="EX-${esc(r.id)}" placeholder="Доп информация: на чём сконцентрировать письмо" maxlength="500" value="${esc(extras[r.id] || "")}">
         <button class="btn btn-primary btn-small" data-gen="${esc(r.id)}">Написать сопроводительное</button>
         <a class="btn btn-secondary btn-small" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(openLabel(r))}</a>`;
    return `<div class="item${isDone ? " ok" : ""}" data-id="${esc(r.id)}">
      ${starHTML(r)}
      <h3>${esc(r.title)}</h3>
      <div class="co">${esc(r.company || "—")} · ${t} балл</div>
      <div class="chips">${tags.join("")}</div>
      <div class="acts">${acts}</div>
      <div class="letter" id="LT-${esc(r.id)}"></div>
      ${descBlock(r)}
    </div>`;
  }).join("");
  bindDescToggles($("liked-list"));
  bindFavButtons($("liked-list"));

  // отредактированные письма восстанавливаем на своих карточках
  items.forEach((r) => {
    if (decisions[r.id] !== "responded") return;
    const ek = r.id + "|" + LIKED_MODE;
    if (edits[ek] != null) {
      const box = $("LT-" + r.id);
      if (box) { box.textContent = edits[ek]; box.dataset.on = "1"; }
    }
  });

  // подсказки сохраняем по мере ввода (с небольшой задержкой)
  $("liked-list").querySelectorAll("input.extra").forEach((inp) => {
    let t = null;
    inp.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(() => put("extras", inp.id.slice(3), inp.value), 400);
    });
  });

  async function writeLetter(r, b, force) {
    const extra = (($("EX-" + r.id) || {}).value ?? extras[r.id] ?? "").trim();
    const old = b.textContent;
    b.disabled = true;
    b.textContent = "Пишем…";
    const box = $("LT-" + r.id);
    const ai = await aiLetter(r, LIKED_MODE, extra, force);
    if (ai) {
      box.textContent = ai;
      box.dataset.on = "1";
      await markResponded(r.id, LIKED_MODE);
      // новое письмо от нейросети перетирает ручную правку
      const ek = r.id + "|" + LIKED_MODE;
      if (edits[ek] != null) { delete edits[ek]; await del("edits", ek); }
      const ok = await copyText(ai);
      toast(ok ? "Письмо готово и скопировано — вакансия отмечена как откликнутая"
               : "Письмо готово — вакансия отмечена как откликнутая");
      renderLiked();
      return;
    }
    const tpl = letter(r, LIKED_MODE);
    box.textContent = tpl;
    box.dataset.on = "1";
    const ok = await copyText(tpl);
    toast(ok ? "Нейросеть недоступна — скопирован шаблон (цикл не отмечен)"
             : "Нейросеть недоступна (цикл не отмечен)");
    b.disabled = false;
    b.textContent = old;
  }

  $("liked-list").querySelectorAll("[data-gen]").forEach((b) => {
    b.onclick = () => writeLetter(items.find((x) => x.id === b.dataset.gen), b, false);
  });
  $("liked-list").querySelectorAll("[data-regen]").forEach((b) => {
    b.onclick = () => writeLetter(
      (db.jobs || []).find((x) => x.id === b.dataset.regen), b, true);
  });
  $("liked-list").querySelectorAll("[data-edit]").forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.edit;
      const r = (db.jobs || []).find((x) => x.id === id);
      const key = id + "|" + LIKED_MODE;
      const box = $("LT-" + id);
      const cur = edits[key] != null ? edits[key] : (box ? box.textContent : "");
      openLetterEditor(key, "Письмо — " + ((r && (r.titleRaw || r.title)) || ""), cur);
    };
  });
}

/* ---------------- архив ---------------- */

/* Архив — только просмотр, без кнопок: откликнутое (тёмно-зелёное, уходит сюда
   на следующий день) и пропущенное в отборе (тёмно-красное, попадает сразу). */

let ARCH_MODE = "удаленная";

function archList(m) {
  if (!db) return [];
  const t0 = startOfToday();
  return db.jobs.filter((r) => {
    const d = meta[r.id];
    if (!d) return false;
    const inMode = d.mode ? d.mode === m : !!(r.scores && r.scores[m]);
    if (!inMode) return false;
    if (d.v === "responded") return d.at < t0;
    if (d.v === "skipped") return true;
    return false;
  }).sort((x, y) => (meta[y.id].at || 0) - (meta[x.id].at || 0));
}

function renderArchTabs() {
  const host = $("arch-tabs");
  host.innerHTML = MODES.map((m) => {
    const n = archList(m).length;
    return `<button class="tab" role="tab" data-m="${m}" aria-selected="${m === ARCH_MODE}">` +
      `${LABEL[m]}<span class="n">${n}</span></button>`;
  }).join("");
  host.querySelectorAll(".tab").forEach((b) => {
    b.onclick = () => { ARCH_MODE = b.dataset.m; renderArchive(); };
  });
}

function renderArchive() {
  if (!db) return;
  renderArchTabs();
  const items = archList(ARCH_MODE);
  $("arch-count").textContent = items.length ? items.length + " шт." : "";
  if (!items.length) {
    $("arch-list").innerHTML = `<div class="empty">
      <h2>Пока пусто</h2>
      <p>Откликнутое уйдёт сюда на следующий день, пропущенное в отборе — сразу.</p>
    </div>`;
    return;
  }
  $("arch-list").innerHTML = items.map((r) => {
    const isOk = decisions[r.id] === "responded";
    const d = meta[r.id] || {};
    const when = d.at ? new Date(d.at).toLocaleDateString() : "";
    const mm = money(r);
    const chips = [];
    if (r.src) chips.push(`<span class="chip src">${esc(r.src)}</span>`);
    chips.push(`<span class="chip ${isOk ? "ok" : "no"}">${isOk ? "откликнуто" : "брак"}</span>`);
    if (isOk && d.int) chips.push(`<span class="chip int">✓ собес</span>`);
    if (when) chips.push(`<span class="chip">${esc(when)}</span>`);
    if (mm) chips.push(`<span class="chip money">${esc(mm)}</span>`);
    if (r.city) chips.push(`<span class="chip">${esc(r.city)}</span>`);
    return `<div class="item ${isOk ? "ok" : "no"}">
      ${starHTML(r)}
      <h3>${esc(r.title)}</h3>
      <div class="co">${esc(r.company || "—")}</div>
      <div class="chips">${chips.join("")}</div>
      ${isOk ? `<button class="int-btn${d.int ? " on" : ""}" data-int="${esc(r.id)}" ` +
        `aria-label="Отметить собеседование" title="Отметить собеседование">✓</button>` : ""}
      ${descBlock(r)}
    </div>`;
  }).join("");
  bindDescToggles($("arch-list"));
  bindFavButtons($("arch-list"));
  $("arch-list").querySelectorAll("[data-int]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.int;
      const rec = meta[id] || { v: "responded", at: Date.now(), mode: ARCH_MODE };
      rec.int = !rec.int;
      meta[id] = rec;
      await put("decisions", id, rec);
      renderArchive();
    };
  });
}

$("btn-arch").onclick = () => { renderArchive(); show("scr-arch"); };
$("back-arch").onclick = () => { renderMenu(); refreshMenuStatus(); show("scr-menu"); };

/* ---------------- избранное: экран ---------------- */

function favList() {
  if (!db) return [];
  return db.jobs
    .filter((r) => favs[r.id])
    .sort((x, y) => (favs[y.id].at || 0) - (favs[x.id].at || 0));
}

function renderFav() {
  if (!db) return;
  const items = favList();
  $("fav-count").textContent = items.length ? items.length + " шт." : "";
  if (!items.length) {
    $("fav-list").innerHTML = `<div class="empty">
      <h2>Пока пусто</h2>
      <p>Жми звёздочку ★ на любой карточке — она появится здесь.</p>
    </div>`;
    return;
  }
  $("fav-list").innerHTML = items.map((r) => {
    const f = favs[r.id] || {};
    const m = f.mode && MODES.includes(f.mode) ? f.mode : "удаленная";
    const when = f.at ? new Date(f.at).toLocaleDateString() : "";
    const wl = workLabel(r);
    const tags = [];
    if (r.src) tags.push(`<span class="chip src">${esc(r.src)}</span>`);
    tags.push(`<span class="chip">${esc(LABEL[m])}</span>`);
    if (when) tags.push(`<span class="chip">${esc(when)}</span>`);
    const mm = money(r);
    if (mm) tags.push(`<span class="chip money">${esc(mm)}</span>`);
    if (r.city) tags.push(`<span class="chip">${esc(r.city)}</span>`);
    if (wl) tags.push(`<span class="chip${wl === "офис" ? " office" : ""}">${esc(wl)}</span>`);
    const done = decisions[r.id] === "responded";
    return `<div class="item" data-id="${esc(r.id)}">
      ${starHTML(r)}
      <h3>${esc(r.title)}</h3>
      <div class="co">${esc(r.company || "—")}</div>
      <div class="chips">${tags.join("")}</div>
      <div class="acts">
        <button class="btn btn-secondary btn-small" data-todeck="${esc(r.id)}">В отбор</button>
        <button class="btn btn-primary btn-small" data-favgen="${esc(r.id)}">Написать сопроводительное</button>
        <button class="btn btn-secondary btn-small" data-favedit="${esc(r.id)}" title="Открыть и править письмо">📄</button>
        <a class="btn btn-secondary btn-small" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(openLabel(r))}</a>
      </div>
      ${done ? `<div class="small" style="color:var(--app-faint)">письмо уже написано — вакансия откликнута</div>` : ""}
      <div class="letter" id="FT-${esc(r.id)}"></div>
      ${descBlock(r)}
    </div>`;
  }).join("");
  bindDescToggles($("fav-list"));
  bindFavButtons($("fav-list"));

  $("fav-list").querySelectorAll("[data-todeck]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.todeck;
      await put("decisions", id, { v: null, at: Date.now(), mode: favs[id] ? favs[id].mode : MODE });
      delete decisions[id];
      delete meta[id];
      toast("Вернул в отбор — карточка снова в колоде");
      renderFav();
    };
  });

  $("fav-list").querySelectorAll("[data-favgen]").forEach((b) => {
    b.onclick = () => writeFavLetter(
      (db.jobs || []).find((x) => x.id === b.dataset.favgen), b, false);
  });

  $("fav-list").querySelectorAll("[data-favedit]").forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.favedit;
      const r = (db.jobs || []).find((x) => x.id === id);
      const m = favs[id] ? favs[id].mode : "удаленная";
      const key = id + "|" + m;
      const box = $("FT-" + id);
      const cur = edits[key] != null ? edits[key] : (box ? box.textContent : "");
      openLetterEditor(key, "Письмо — " + ((r && (r.titleRaw || r.title)) || ""), cur);
    };
  });
}

async function writeFavLetter(r, b, force) {
  if (!r) return;
  const m = favs[r.id] && MODES.includes(favs[r.id].mode) ? favs[r.id].mode : "удаленная";
  let extra = "";
  try { extra = String((await get("extras", r.id)) || "").trim(); } catch (e) {}
  const old = b.textContent;
  b.disabled = true;
  b.textContent = "Пишем…";
  const box = $("FT-" + r.id);
  const ai = await aiLetter(r, m, extra, force);
  if (ai) {
    box.textContent = ai;
    box.dataset.on = "1";
    await markResponded(r.id, m);
    const ek = r.id + "|" + m;
    if (edits[ek] != null) { delete edits[ek]; await del("edits", ek); }
    const ok = await copyText(ai);
    toast(ok ? "Письмо готово и скопировано — вакансия отмечена как откликнутая"
             : "Письмо готово — вакансия отмечена как откликнутая");
    b.disabled = false;
    b.textContent = old;
    renderFav();
    return;
  }
  const tpl = letter(r, m);
  box.textContent = tpl;
  box.dataset.on = "1";
  const ok = await copyText(tpl);
  toast(ok ? "Нейросеть недоступна — скопирован шаблон"
           : "Нейросеть недоступна");
  b.disabled = false;
  b.textContent = old;
}

$("btn-fav").onclick = () => { renderFav(); show("scr-fav"); };
$("back-fav").onclick = () => { renderMenu(); refreshMenuStatus(); show("scr-menu"); };

/* ---------------- загрузка базы ---------------- */

async function start() {
  if (!db) {
    show("scr-load");
    return;
  }
  pushSkip = true;
  show("scr-swipe");
  // базовая запись истории — сам «Отбор», чтобы «назад» с него выходил из приложения
  try { history.replaceState({ screen: "scr-swipe" }, ""); } catch (e) {}
  LIKED_MODE = MODE;
  buildQueue();
  renderTabs();
  renderDeck();
  $("btn-undo").hidden = undoStack.length === 0;
}

/* ---------------- меню ---------------- */

function renderMenu() {
  if (!db) return;
  const liked = Object.values(decisions).filter((d) => d === "liked").length;
  const resp = Object.values(decisions).filter((d) => d === "responded").length;
  const skipped = Object.values(decisions).filter((d) => d === "skipped").length;
  $("menu-stats").innerHTML =
    `Вакансий в базе: <b>${db.jobs.length}</b><br>` +
    `Собрано: ${esc((db.builtAt || "").replace("T", " ").slice(0, 16))}<br>` +
    `Оставлено: <b>${liked}</b> · откликнуто: <b>${resp}</b> · брак: <b>${skipped}</b><br>` +
    `Не разобрано: <b>${db.jobs.length - liked - resp - skipped}</b>`;
}

/* ---------------- аналитика: отдельный экран ---------------- */

/* Помесячно, в разрезе вкладки: добавлено / отклики / собесы / брак / конверсия.
   Конверсия = собесы / отклики. Собесы — галочки, которые ты ставишь в архиве. */

let ANL_MODE = "все";
const ANL_TABS = [["все", "Все"], ["подработка", "Подработка"], ["удаленная", "Удалённая"], ["рост", "Рост"]];

function anlData(m) {
  const months = {};
  const slot = (k) => months[k] || (months[k] = { add: 0, ok: 0, int: 0, no: 0 });
  (db.jobs || []).forEach((r) => {
    if (m !== "все" && !(r.scores && r.scores[m])) return;
    const mk = String(r.addedAt || (db.builtAt || "").slice(0, 10)).slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(mk)) slot(mk).add++;
  });
  Object.entries(meta).forEach(([id, d]) => {
    if (!d || !d.at) return;
    if (m !== "все" && d.mode !== m) return;
    const dt = new Date(d.at);
    const mk = dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0");
    if (d.v === "responded") { slot(mk).ok++; if (d.int) slot(mk).int++; }
    else if (d.v === "skipped") slot(mk).no++;
  });
  return months;
}

function renderAnalytics() {
  if (!db) return;
  const host = $("anl-tabs");
  host.innerHTML = ANL_TABS.map(([m, lbl]) => {
    return `<button class="tab" role="tab" data-m="${m}" aria-selected="${m === ANL_MODE}">${lbl}</button>`;
  }).join("");
  host.querySelectorAll(".tab").forEach((b) => {
    b.onclick = () => { ANL_MODE = b.dataset.m; renderAnalytics(); };
  });

  const months = anlData(ANL_MODE);
  const keys = Object.keys(months).sort().reverse().slice(0, 24);
  const lbl = (ANL_TABS.find(([k]) => k === ANL_MODE) || ["", ""])[1];
  $("anl-sub").textContent = lbl;
  if (!keys.length) {
    $("anl-body").innerHTML = `<div class="empty"><h2>Пока нет данных</h2>
      <p>Появятся после первого обновления базы и первых решений.</p></div>`;
    return;
  }
  const conv = (o) => o.ok ? Math.round(o.int / o.ok * 100) + "%" : "—";
  const tot = { add: 0, ok: 0, int: 0, no: 0 };
  const rows = keys.map((k) => {
    const o = months[k];
    tot.add += o.add; tot.ok += o.ok; tot.int += o.int; tot.no += o.no;
    return `<tr><td>${k}</td><td>${o.add}</td><td>${o.ok}</td><td>${o.int}</td><td>${o.no}</td><td>${conv(o)}</td></tr>`;
  }).join("");
  $("anl-body").innerHTML = `<div class="anl">
    <table>
      <thead><tr><th>Месяц</th><th>Добавл.</th><th>Отклики</th><th>Собесы</th><th>Брак</th><th>Конверс.</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td>Всё время</td><td>${tot.add}</td><td>${tot.ok}</td><td>${tot.int}</td><td>${tot.no}</td><td>${conv(tot)}</td></tr></tfoot>
    </table>
    <p class="small" style="margin-top:8px">Конверсия = собесы / отклики. «Собес» — галочка на карточке в архиве.</p>
  </div>`;
}

$("btn-anl").onclick = () => { renderAnalytics(); show("scr-anl"); };
$("back-anl").onclick = () => { renderMenu(); refreshMenuStatus(); show("scr-menu"); };

/* ---------------- события ---------------- */

$("btn-yes").onclick = () => commit($("deck").querySelector('.card:not(.under)'), "liked");
$("btn-no").onclick = () => commit($("deck").querySelector('.card:not(.under)'), "skipped");
$("btn-undo").onclick = undo;
$("go-liked").onclick = openLiked;
$("back-swipe").onclick = () => { show("scr-swipe"); renderDeck(); renderTabs(); };
$("back-swipe2").onclick = () => { show("scr-swipe"); renderDeck(); };
$("go-menu").onclick = () => { renderMenu(); show("scr-menu"); refreshMenuStatus(); };

setupFilterToggle("flt-swipe-btn", "flt-panel-swipe", () => {
  buildQueue();
  renderTabs();
  renderDeck();
});
setupFilterToggle("flt-liked-btn", "flt-panel-liked", () => {
  renderLiked();
});

/* ---------------- профиль ---------------- */

/* Профиль живёт в телефоне (IndexedDB) и работает без компьютера.
   На компьютер уходит резервная копия — когда он включён. */

const PROF_DEFAULT = { name: "", email: "", tg: "", experience: "", sample: "", aiConsent: true };

async function profileLocal() {
  let p = null;
  try { p = await get("kv", "profile"); } catch (e) { p = null; }
  const merged = Object.assign({}, PROF_DEFAULT, p || {});
  // старые версии хранили три поля — склеиваем их в «Опыт работы»
  if (!merged.experience && p && (p.now || p.background || p.skills)) {
    merged.experience = [p.now, p.background, p.skills].filter(Boolean).join("\n");
  }
  return merged;
}

async function profileToForm(p) {
  $("pf-name").value = p.name || "";
  $("pf-email").value = p.email || "";
  $("pf-tg").value = p.tg || "";
  $("pf-exp").value = p.experience || "";
  $("pf-sample").value = p.sample || "";
  $("pf-consent").checked = !!p.aiConsent;
  $("pf-pc").value = pcbase || "";
  $("pf-pctoken").value = pctoken || "";
  let key = "";
  try { key = String((await get("kv", "aikey")) || ""); } catch (e) {}
  $("pf-key").value = key;
}

function formToProfile() {
  return {
    name: $("pf-name").value,
    email: $("pf-email").value,
    tg: $("pf-tg").value,
    experience: $("pf-exp").value,
    sample: $("pf-sample").value,
    aiConsent: $("pf-consent").checked,
  };
}

async function openProfile() {
  show("scr-prof");
  const p = await profileLocal();
  await profileToForm(p);
  loadTgList();
  // профиль ещё не заполняли — попробуем взять копию с компьютера, если она есть
  if (!p.name && !p.experience && location.protocol.startsWith("http")) {
    try {
      const res = await fetch(pcUrl("/api/profile", true), { cache: "no-store" });
      if (res.ok) {
        const srv = await res.json();
        if (srv && (srv.name || srv.experience)) {
          await profileToForm(srv);
          await put("kv", "profile", formToProfile());
          toast("Профиль взял с компьютера");
        }
      }
    } catch (e) { /* компьютера нет — работаем с пустым */ }
  }
}

$("btn-prof").onclick = openProfile;
// с экрана ошибки «Настройки подключения» открываются даже без загруженной базы
$("btn-load-prof").onclick = openProfile;
$("back-prof").onclick = () => {
  if (!db) { show("scr-load"); return; }
  renderMenu(); show("scr-menu"); refreshMenuStatus();
};

/* -------- телеграм-каналы: добавление и удаление, список живёт на компьютере -------- */

function renderTgList(chs) {
  $("tg-count").textContent = chs.length ? "· " + chs.length : "";
  const host = $("tg-list");
  host.innerHTML = chs.map((ch, i) =>
    `<div class="tg-item"><span class="tg-name">@${esc(ch)}</span>` +
    `<button class="tg-del" data-tgdel="${i}" aria-label="Удалить">×</button></div>`).join("") ||
    `<div class="small" style="color:var(--app-faint)">Список пуст — добавьте каналы ниже</div>`;
  host.querySelectorAll("[data-tgdel]").forEach((b) => {
    b.onclick = () => tgApply({ remove: chs[+b.dataset.tgdel] });
  });
}

async function tgApply(body) {
  try {
    const res = await fetch(pcUrl("/api/tg"), {
      method: "POST",
      headers: pcHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const d = await res.json();
    renderTgList(d.channels || []);
    return true;
  } catch (e) {
    toast("Компьютер не отвечает — каналы недоступны");
    return false;
  }
}

async function loadTgList() {
  try {
    const d = await (await fetch(pcUrl("/api/tg", true), { cache: "no-store" })).json();
    renderTgList(d.channels || []);
  } catch (e) {
    $("tg-list").innerHTML =
      `<div class="small" style="color:var(--app-faint)">Список на компьютере — включите сервер</div>`;
  }
}

$("btn-tg-add").onclick = async () => {
  const inp = $("tg-new");
  const name = inp.value.trim().replace(/^@/, "").replace(/\s+/g, "");
  if (!name) return;
  if (await tgApply({ add: name })) {
    inp.value = "";
    toast("Канал добавлен: @" + name);
  }
};

$("btn-prof-save").onclick = async () => {
  const p = formToProfile();
  await put("kv", "profile", p);
  // адрес компьютера и токен — отдельно, живут только в телефоне
  pcbase = $("pf-pc").value.trim().replace(/\/+$/, "");
  pctoken = $("pf-pctoken").value.trim();
  await put("kv", "pcbase", pcbase);
  await put("kv", "pctoken", pctoken);
  // ключ — отдельно и только в телефоне: в копии профиля для компьютера его нет
  await put("kv", "aikey", $("pf-key").value.trim());
  let note = "Профиль сохранён на телефоне";
  try {
    const res = await fetch(pcUrl("/api/profile"), {
      method: "POST",
      headers: pcHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(p),
    });
    note += res.ok ? " (+ копия на компьютере)" : " (компьютер не принял копию)";
  } catch (e) {
    note += " (компьютер выключен — копии нет)";
  }
  toast(note, 2600);
};

/* ---------------- кнопка «искать новые вакансии» ---------------- */

let pollTimer = null;

function pollRefresh() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    let st;
    try {
      st = await (await fetch(pcUrl("/api/status", true), { cache: "no-store" })).json();
    } catch (e) { return; }
    if (st.running) {
      $("refresh-note").textContent = st.progress
        ? "Идёт сбор: " + st.progress
        : "Идёт сбор вакансий…";
      $("btn-stop").hidden = false;
      return;
    }
    clearInterval(pollTimer);
    $("btn-stop").hidden = true;
    if (st.lastErr) {
      $("refresh-note").textContent = "Сбор остановлен/упал: " + st.lastErr;
    } else {
      $("refresh-note").textContent = "Готово: в базе " + (st.lastJobs != null ? st.lastJobs : "?") + " вакансий";
    }
    const fresh = await fetchDb();
    if (fresh) {
      db = fresh;
      renderMenu();
      refreshMenuStatus();
    }
  }, 5000);
}

$("btn-stop").onclick = async () => {
  try {
    await fetch(pcUrl("/api/stop"), { method: "POST", headers: pcHeaders() });
    $("refresh-note").textContent = "Останавливаю сбор — то, что успели собрать, сохранится…";
  } catch (e) {
    toast("Компьютер не отвечает");
  }
};

async function startRefresh(only) {
  const note = $("refresh-note");
  try {
    const res = await fetch(pcUrl("/api/refresh"), {
      method: "POST",
      headers: pcHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(only ? { only } : {}),
    });
    if (res.status === 429) {
      const d = await res.json();
      const m = Math.max(1, Math.ceil((d.retryAfter || 0) / 60));
      note.textContent = "Недавно искали — следующий запуск примерно через " + m + " мин.";
      return;
    }
    if (res.status === 409) {
      note.textContent = "Сбор уже идёт на компьютере…";
      pollRefresh();
      return;
    }
    if (!res.ok) {
      note.textContent = "Компьютер не ответил (код " + res.status + ")";
      return;
    }
    note.textContent = only === "tg"
      ? "Тг-проход пошёл — одна-две минуты, база обновится сама."
      : "Сбор пошёл — можно закрыть приложение и вернуться позже.";
    pollRefresh();
  } catch (e) {
    note.textContent = "Компьютер недоступен — сервер запущен?";
  }
}

$("btn-refresh").onclick = async () => {
  const b = $("btn-refresh");
  b.disabled = true;
  await startRefresh(null);
  b.disabled = false;
};

$("btn-refresh-tg").onclick = async () => {
  const b = $("btn-refresh-tg");
  b.disabled = true;
  await startRefresh("tg");
  b.disabled = false;
};

async function refreshMenuStatus() {
  if (!location.protocol.startsWith("http")) return;
  try {
    const st = await (await fetch(pcUrl("/api/status", true), { cache: "no-store" })).json();
    if (st.running) {
      $("refresh-note").textContent = st.progress
        ? "Идёт сбор: " + st.progress
        : "Идёт сбор вакансий на компьютере…";
      $("btn-stop").hidden = false;
      pollRefresh();
    } else if (st.last && db && String(st.last).slice(0, 16) > String(db.builtAt || "").slice(0, 16)) {
      // на компьютере база свежее, чем в телефоне (сбор закончился, пока телефон спал) — забираем
      $("refresh-note").textContent = "На компьютере база новее — забираю…";
      const fresh = await fetchDb();
      if (fresh) {
        db = fresh;
        renderMenu();
        toast("База обновлена: " + fresh.jobs.length + " вакансий");
        $("refresh-note").textContent = "База обновлена из компьютера.";
      } else {
        $("refresh-note").textContent = "На компьютере база новее, но забрать не вышло — перезагрузите страницу.";
      }
    } else if (st.lastErr) {
      $("btn-stop").hidden = true;
      $("refresh-note").textContent = "Последний сбор: " + st.lastErr;
    } else if (st.last) {
      $("btn-stop").hidden = true;
      $("refresh-note").textContent = "Последний сбор: " + String(st.last).replace("T", " ").slice(0, 16) +
        " · вакансий: " + (st.lastJobs != null ? st.lastJobs : "?");
    } else {
      $("btn-stop").hidden = true;
    }
  } catch (e) { /* сервер не запущен — просто молчим */ }
}

$("btn-import").onclick = () => $("file").click();
$("btn-reimport").onclick = () => $("file").click();
$("file").onchange = async (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) await loadFromFile(f);
  e.target.value = "";
};

$("btn-export").onclick = async () => {
  if (!db) return;
  // полное состояние: база, решения (с собесами), подсказки, кэш писем, профиль.
  // Ключ нейросети в файл не попадает никогда.
  const pairs = async (store) => {
    const rows = await getAll(store);
    const keys = await getAllKeys(store);
    return rows.map((row, i) => [keys[i], row]);
  };
  const payload = {
    kind: "jobsearcher-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    db,
    decisions: await pairs("decisions"),
    letters: await pairs("letters"),
    extras: await pairs("extras"),
    favs: await pairs("favs"),
    edits: await pairs("edits"),
    profile: await profileLocal(),
  };
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "jobsearcher-backup-" + new Date().toISOString().slice(0, 10) + ".json";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast("Сохранено всё: база, решения, профиль, письма");
};

async function restoreBackup(b) {
  if (b.db && validDb(b.db)) {
    await put("kv", "db", b.db);
    db = b.db;
  }
  const restorePairs = async (store, arr, onRow) => {
    if (!Array.isArray(arr)) return;
    await clearStore(store);
    for (const [k, row] of arr) {
      if (k == null || row == null) continue;
      await put(store, k, row);
      if (onRow) onRow(k, row);
    }
  };
  await restorePairs("decisions", b.decisions, (k, row) => {
    if (row && row.v) { decisions[k] = row.v; meta[k] = row; }
  });
  await restorePairs("letters", b.letters);
  await restorePairs("extras", b.extras);
  favs = {};
  await restorePairs("favs", b.favs, (k, row) => { if (row) favs[k] = row; });
  edits = {};
  await restorePairs("edits", b.edits, (k, row) => { edits[k] = row; });
  if (b.profile && typeof b.profile === "object") await put("kv", "profile", b.profile);
  toast("Резерв восстановлен");
  await start();
}

async function loadFromFile(file) {
  const text = await file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    toast("Файл не читается: это не JSON");
    return false;
  }
  if (data && data.kind === "jobsearcher-backup") {
    await restoreBackup(data);
    return true;
  }
  if (!data || !Array.isArray(data.jobs)) {
    toast("В файле нет поля jobs — это не база JobSearcher");
    return false;
  }
  if (!validDb(data)) {
    toast("В базе не хватает обязательных полей (id, title, scores)");
    return false;
  }
  await put("kv", "db", data);
  db = data;
  toast("База загружена: " + data.jobs.length + " вакансий");
  start();
  return true;
}

$("btn-reset-swipes").onclick = async () => {
  if (!confirm("Сбросить все решения? Лайкнутые и пропущенные станут снова новыми.")) return;
  await clearStore("decisions");
  decisions = {};
  undoStack = [];
  buildQueue();
  renderTabs();
  renderDeck();
  renderMenu();
  toast("Решения сброшены");
};

$("copy-all").onclick = async () => {
  const items = likedList(LIKED_MODE);
  if (!items.length) { toast("Список пуст"); return; }
  const text = items.map((r, i) =>
    `--- ${i + 1}. ${r.title} (${r.company || "—"}) ---\n${r.url}\n\n${letter(r, LIKED_MODE)}`
  ).join("\n\n\n");
  const ok = await copyText(text);
  toast(ok ? "Все письма и ссылки скопированы" : "Не получилось скопировать");
};

document.addEventListener("keydown", (e) => {
  if ($("scr-swipe").hidden) return;
  if (e.key === "ArrowRight") $("btn-yes").click();
  if (e.key === "ArrowLeft") $("btn-no").click();
  if (e.key === "Backspace") { e.preventDefault(); undo(); }
});

/* ---------------- старт ---------------- */

(async () => {
  try {
    idb = await openDB();
    const saved = await get("kv", "db");
    if (validDb(saved)) db = saved;
    else db = null;
  } catch (e) {
    db = null;
  }
  try {
    const rows = await getAll("decisions");
    const keys = await getAllKeys("decisions");
    decisions = {};
    meta = {};
    rows.forEach((row, i) => {
      if (row && row.v) {
        decisions[keys[i]] = row.v;
        meta[keys[i]] = row;
      }
    });
  } catch (e) {
    decisions = {};
    meta = {};
  }
  try {
    const fv = await getAll("favs");
    const fk = await getAllKeys("favs");
    favs = {};
    fk.forEach((k, i) => { if (fv[i]) favs[k] = fv[i]; });
  } catch (e) {
    favs = {};
  }
  try {
    const ev = await getAll("edits");
    const ek = await getAllKeys("edits");
    edits = {};
    ek.forEach((k, i) => { edits[k] = ev[i]; });
  } catch (e) {
    edits = {};
  }

  if (!db && location.protocol.startsWith("http")) {
    await loadPcCfg();
    db = await fetchDb();
  }

  if (db) await start();
  else {
    show("scr-load");
    $("load-body").innerHTML = `<h2>База не загружена</h2>
      <p>Компьютер с базой не ответил. Проверьте, что на нём запущен сервер,
      и что в настройках ниже указаны верные <b>адрес компьютера</b> и <b>токен</b>,
      затем перезагрузите страницу.<br>
      Либо возьмите файл <b>vacancies.json</b> с компьютера и загрузите его кнопкой ниже.<br>
      Файл останется на этом телефоне.</p>
      ${lastFetchError ? `<p class="muted" style="font-size:13px">Причина: ${esc(lastFetchError)}</p>` : ""}`;
    $("btn-load-prof").hidden = false;
  }

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").then(async () => {
      // после установки оболочки предложим установить приложение на главный экран
      try { if (await navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
    }).catch(() => {});
  }
})();
