// Telegram Bot — remote MCP connector for claude.ai, runs on Cloudflare Workers (free plan).
// Single file: paste into the Cloudflare dashboard editor (or deploy with wrangler).
// Telegram pushes every update to /tg/webhook, the worker stores it in KV; Claude reads it via MCP tools.
// Bindings (Settings → Variables and Secrets / Bindings):
//   TELEGRAM_BOT_TOKEN  (Secret)  — token from @BotFather
//   ACCESS_TOKEN        (Secret)  — any long random string; the connector URL is https://<worker>/mcp/<ACCESS_TOKEN>
//   TG_WEBHOOK_SECRET   (Secret)  — random string [A-Za-z0-9_-], 32+ chars; Telegram sends it back in a header
//   TG                  (KV namespace binding) — message storage (30 days)
//   ALLOWED_CHAT_IDS    (Variable, optional) — comma-separated chat ids; updates from other chats are dropped

// ======== Moderation (tg-moderator/moderator.js) ========
// Group moderation for the Telegram bot (captcha, antiflood, link filter, warns, admin commands, logs).
// Plugs into the telegram-connector worker: call moderate(update, env, ctx) from the webhook, cron(env) from scheduled().
// Bindings:
//   DB              (D1 binding)  — warns, newcomers, captcha, settings. Tables are created on first run.
//   MOD_CHAT_IDS    (Variable)    — comma-separated group ids to moderate; empty = moderation off
//   LOG_CHAT_ID     (Variable)    — where to send the action log (owner's private chat id)

const CAPTCHA_SEC = 5 * 60;
const NEWBIE_SEC = 24 * 3600;
const FLOOD_MSGS = 5, FLOOD_WINDOW = 10, FLOOD_MUTE = 10 * 60;
const MAX_WARNS = 3, WARN_MUTE = 24 * 3600;
const NOTICE_TTL = 60; // service replies of the bot get deleted after this many seconds
const DEFAULT_WHITELIST = "nexusmods.com,github.com,t.me/tianku_mods,youtube.com,youtu.be,steamcommunity.com,store.steampowered.com";
const DEFAULT_WELCOME = "Привет, {name}! Тут обсуждают моды Tianku. Правила: /rules";

const now = () => Math.floor(Date.now() / 1000);
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const nameOf = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id);
const link = (u) => `<a href="tg://user?id=${u.id}">${esc(nameOf(u))}</a>`;
const NO_PERMS = { can_send_messages: false, can_send_audios: false, can_send_documents: false, can_send_photos: false, can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false, can_add_web_page_previews: false };

async function api(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.log(`tg ${method} failed: ${j.description}`); // moderation must never throw into the webhook
  return j.ok ? j.result : null;
}

// ---- D1 ----
let schemaReady = false;
async function db(env) {
  if (!schemaReady) {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS warns (chat TEXT, user INTEGER, n INTEGER, PRIMARY KEY (chat, user))"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS members (chat TEXT, user INTEGER, joined INTEGER, PRIMARY KEY (chat, user))"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS pending (chat TEXT, user INTEGER, msg INTEGER, deadline INTEGER, PRIMARY KEY (chat, user))"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (chat TEXT, k TEXT, v TEXT, PRIMARY KEY (chat, k))"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS cleanup (chat TEXT, msg INTEGER, at INTEGER)"),
    ]);
    schemaReady = true;
  }
  return env.DB;
}
const q = async (env, sql, ...args) => (await db(env)).prepare(sql).bind(...args);
const getSetting = async (env, chat, k, def) => (await (await q(env, "SELECT v FROM settings WHERE chat=? AND k=?", chat, k)).first("v")) ?? def;
const setSetting = async (env, chat, k, v) => (await q(env, "INSERT OR REPLACE INTO settings VALUES (?,?,?)", chat, k, v)).run();

// ---- In-memory caches (per isolate; good enough, costs zero storage writes) ----
const adminCache = new Map(); // chat -> { at, ids:Set }
const flood = new Map(); // chat:user -> [timestamps]

async function isAdmin(env, chat, userId) {
  let c = adminCache.get(chat);
  if (!c || now() - c.at > 300) {
    const list = await api(env, "getChatAdministrators", { chat_id: chat });
    c = { at: now(), ids: new Set((list || []).map((a) => a.user.id)) };
    adminCache.set(chat, c);
  }
  return c.ids.has(userId);
}

async function log(env, text) {
  if (env.LOG_CHAT_ID) await api(env, "sendMessage", { chat_id: env.LOG_CHAT_ID, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
}

async function notice(env, chat, text, ttl = NOTICE_TTL) {
  const m = await api(env, "sendMessage", { chat_id: chat, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  if (m && ttl) await (await q(env, "INSERT INTO cleanup VALUES (?,?,?)", chat, m.message_id, now() + ttl)).run();
  return m;
}

const del = (env, chat, msg) => api(env, "deleteMessage", { chat_id: chat, message_id: msg });
const mute = (env, chat, user, sec) => api(env, "restrictChatMember", { chat_id: chat, user_id: user, permissions: NO_PERMS, until_date: sec ? now() + sec : 0 });
async function unmute(env, chat, user) {
  const c = await api(env, "getChat", { chat_id: chat }); // restore the group's default permissions, not "everything allowed"
  return api(env, "restrictChatMember", { chat_id: chat, user_id: user, permissions: c?.permissions || { can_send_messages: true } });
}
async function kick(env, chat, user) {
  await api(env, "banChatMember", { chat_id: chat, user_id: user, until_date: now() + 60 });
  await api(env, "unbanChatMember", { chat_id: chat, user_id: user, only_if_banned: true });
}

function parseDuration(s, def) {
  const m = /^(\d+)\s*([smhdмчд]?)/i.exec(s || "");
  if (!m) return def;
  const mult = { s: 1, m: 60, "м": 60, h: 3600, "ч": 3600, d: 86400, "д": 86400 }[m[2].toLowerCase()] || 60;
  return Math.max(60, Math.min(Number(m[1]) * mult, 365 * 86400));
}
const fmtDur = (s) => (s >= 86400 ? `${Math.round(s / 86400)} д` : s >= 3600 ? `${Math.round(s / 3600)} ч` : `${Math.round(s / 60)} мин`);

// ---- Captcha ----
// Main path: a URL button opens the bot's DM with /start v<chat>_<user>; passing it there also "starts" the bot,
// so later it can DM the person (invite links, notices). Fallback: a plain callback button right in the group.
let botUsername = null;
async function getBotUsername(env) {
  if (!botUsername) botUsername = (await api(env, "getMe", {}))?.username || null;
  return botUsername;
}

async function onJoin(env, chat, chatTitle, u) {
  if (u.is_bot) return;
  if (await isAdmin(env, chat, u.id)) return;
  await mute(env, chat, u.id, 0);
  const bot = await getBotUsername(env);
  const rows = [];
  if (bot) rows.push([{ text: "✅ Пройти проверку в боте", url: `https://t.me/${bot}?start=v${String(chat).replace("-", "")}_${u.id}` }]);
  rows.push([{ text: "Я не бот", callback_data: `cap:${u.id}` }]);
  const m = await api(env, "sendMessage", {
    chat_id: chat,
    text: `${link(u)}, подтверди, что ты не бот, в течение ${CAPTCHA_SEC / 60} минут, иначе бот тебя выкинет. Лучше через верхнюю кнопку: так бот сможет присылать тебе важное в личку.`,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: rows },
  });
  await (await q(env, "INSERT OR REPLACE INTO pending VALUES (?,?,?,?)", chat, u.id, m?.message_id || 0, now() + CAPTCHA_SEC)).run();
}

async function passCaptcha(env, chat, user) {
  const p = await (await q(env, "SELECT msg FROM pending WHERE chat=? AND user=?", chat, user.id)).first();
  if (!p) return false;
  await (await q(env, "DELETE FROM pending WHERE chat=? AND user=?", chat, user.id)).run();
  await (await q(env, "INSERT OR REPLACE INTO members VALUES (?,?,?)", chat, user.id, now())).run();
  await unmute(env, chat, user.id);
  if (p.msg) await del(env, chat, p.msg);
  const tpl = await getSetting(env, chat, "welcome", DEFAULT_WELCOME);
  await notice(env, chat, esc(tpl).replaceAll("{name}", link(user)), 5 * 60);
  await log(env, `✅ Капча пройдена: ${link(user)}`);
  return true;
}

async function onCallback(env, cb) {
  const chat = String(cb.message?.chat?.id || "");
  const [kind, target] = (cb.data || "").split(":");
  if (kind !== "cap" || !chat) return api(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (Number(target) !== cb.from.id) return api(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Это не твоя кнопка.", show_alert: true });
  await api(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Добро пожаловать!" });
  await passCaptcha(env, chat, cb.from);
}

async function onPrivateStart(env, m, chats) {
  const mm = /^\/start v(\d+)_(\d+)$/.exec(m.text || "");
  if (!mm) return;
  const chat = "-" + mm[1];
  const reply = (text) => api(env, "sendMessage", { chat_id: m.chat.id, text });
  if (!chats.includes(chat)) return;
  if (Number(mm[2]) !== m.from.id) return reply("Эта ссылка для другого человека. Нажми свою кнопку в чате.");
  const ok = await passCaptcha(env, chat, m.from);
  return reply(ok
    ? "Готово, можешь писать в чате. Не блокируй и не останавливай бота: сюда будут приходить ссылки на вход после разбана и важные уведомления по модам."
    : "Проверка уже пройдена или время вышло. Если тебя выкинуло, просто зайди в чат заново.");
}

// ---- Filters ----
function hasLink(m) {
  const ents = [...(m.entities || []), ...(m.caption_entities || [])];
  const text = m.text || m.caption || "";
  const urls = [];
  for (const e of ents) {
    if (e.type === "url") urls.push(text.substr(e.offset, e.length));
    else if (e.type === "text_link") urls.push(e.url);
  }
  return urls;
}
const whitelisted = (url, list) => {
  const u = url.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "");
  return list.some((d) => u === d || u.startsWith(d + "/") || u.startsWith(d + "?") || u.endsWith("." + d) || u.includes("." + d + "/"));
};

function isFlood(chat, user) {
  const key = `${chat}:${user}`, t = now();
  const arr = (flood.get(key) || []).filter((x) => t - x < FLOOD_WINDOW);
  arr.push(t);
  flood.set(key, arr);
  if (flood.size > 5000) flood.clear(); // keep the isolate's memory bounded
  return arr.length > FLOOD_MSGS;
}

async function addWarn(env, chat, u, by, reason) {
  await (await q(env, "INSERT INTO warns VALUES (?,?,1) ON CONFLICT(chat,user) DO UPDATE SET n=n+1", chat, u.id)).run();
  const n = await (await q(env, "SELECT n FROM warns WHERE chat=? AND user=?", chat, u.id)).first("n");
  const why = reason ? ` Причина: ${esc(reason)}` : "";
  if (n >= MAX_WARNS) {
    await mute(env, chat, u.id, WARN_MUTE);
    await (await q(env, "DELETE FROM warns WHERE chat=? AND user=?", chat, u.id)).run();
    await notice(env, chat, `${link(u)} получил ${n}/${MAX_WARNS} предупреждений, мьют на ${fmtDur(WARN_MUTE)}.${why}`);
    await log(env, `🔇 ${link(u)}: ${n} варна → мьют ${fmtDur(WARN_MUTE)} (${by}).${why}`);
  } else {
    await notice(env, chat, `${link(u)}, предупреждение ${n}/${MAX_WARNS}.${why}`);
    await log(env, `⚠️ Варн ${n}/${MAX_WARNS}: ${link(u)} (${by}).${why}`);
  }
}

// ---- Admin commands ----
async function onCommand(env, m, chat, cmd, arg) {
  const from = m.from;
  const anonAdmin = m.sender_chat && String(m.sender_chat.id) === chat;
  const admin = anonAdmin || (from && (await isAdmin(env, chat, from.id)));
  const by = anonAdmin ? "анонимный админ" : link(from);
  const reply = m.reply_to_message;
  let target = reply?.from;
  // Without a reply: "/ban 123456789 reason" or a text mention (picked from the @-autocomplete for users without username).
  if (!target && ["warn", "unwarn", "warns", "mute", "unmute", "ban", "unban", "kick"].includes(cmd)) {
    const tm = (m.entities || []).find((e) => e.type === "text_mention");
    const idm = /^(\d{5,})\b\s*/.exec(arg);
    if (tm) target = tm.user;
    else if (idm) { target = { id: Number(idm[1]), first_name: idm[1] }; arg = arg.slice(idm[0].length); }
  }

  if (cmd === "rules") {
    const rules = await getSetting(env, chat, "rules", "Правила пока не заданы.");
    return notice(env, chat, esc(rules), 3 * 60);
  }
  if (cmd === "report") {
    if (!reply) return notice(env, chat, "Ответь командой /report на сообщение, которое нарушает правила.");
    await del(env, chat, m.message_id);
    const url = String(chat).startsWith("-100") ? `https://t.me/c/${String(chat).slice(4)}/${reply.message_id}` : "";
    await log(env, `🚩 Жалоба от ${link(from)} на ${target ? link(target) : "сообщение"}: ${esc((reply.text || reply.caption || "").slice(0, 300))}\n${url}`);
    return notice(env, chat, "Жалоба отправлена админам.", 15);
  }
  if (!admin) return; // ordinary users: silently ignore admin commands

  const needTarget = ["warn", "unwarn", "warns", "mute", "unmute", "ban", "unban", "kick", "del"];
  if (needTarget.includes(cmd) && !target) return notice(env, chat, `Команду /${cmd} надо отправить ответом на сообщение нарушителя или указать id: /${cmd} 123456789`, 20);
  if (cmd === "del" && !reply) return notice(env, chat, "Команду /del надо отправить ответом на сообщение.", 20);
  if (needTarget.includes(cmd)) await del(env, chat, m.message_id); // keep the chat clean of admin commands
  if (target && (target.is_bot || (await isAdmin(env, chat, target.id))) && !["del", "warns"].includes(cmd))
    return notice(env, chat, "Админов и ботов не трогаю.", 20);

  switch (cmd) {
    case "warn": if (reply) await del(env, chat, reply.message_id); return addWarn(env, chat, target, by, arg);
    case "unwarn": {
      await (await q(env, "UPDATE warns SET n=MAX(n-1,0) WHERE chat=? AND user=?", chat, target.id)).run();
      await log(env, `↩️ Снят варн: ${link(target)} (${by})`);
      return notice(env, chat, `С ${link(target)} снято одно предупреждение.`);
    }
    case "warns": {
      const n = (await (await q(env, "SELECT n FROM warns WHERE chat=? AND user=?", chat, target.id)).first("n")) || 0;
      return notice(env, chat, `У ${link(target)} ${n}/${MAX_WARNS} предупреждений.`);
    }
    case "mute": {
      const sec = parseDuration(arg, 3600);
      await mute(env, chat, target.id, sec);
      await log(env, `🔇 Мьют ${fmtDur(sec)}: ${link(target)} (${by})`);
      return notice(env, chat, `${link(target)} в мьюте на ${fmtDur(sec)}.`);
    }
    case "unmute":
      await unmute(env, chat, target.id);
      await log(env, `🔊 Размьют: ${link(target)} (${by})`);
      return notice(env, chat, `${link(target)} снова может писать.`);
    case "ban":
      await api(env, "banChatMember", { chat_id: chat, user_id: target.id, revoke_messages: true });
      await log(env, `⛔ Бан: ${link(target)} (${by})${arg ? ". Причина: " + esc(arg) : ""}`);
      return notice(env, chat, `${link(target)} забанен.`);
    case "unban":
      await api(env, "unbanChatMember", { chat_id: chat, user_id: target.id, only_if_banned: true });
      await log(env, `🟢 Разбан: ${link(target)} (${by})`);
      {
        // One-time invite in DM; works only if the user has pressed /start in the bot before.
        const inv = await api(env, "createChatInviteLink", { chat_id: chat, member_limit: 1, expire_date: now() + 86400, name: `unban ${target.id}` });
        const dm = inv && (await api(env, "sendMessage", { chat_id: target.id, text: `Тебя разбанили в чате. Вернуться можно по ссылке (одноразовая, сутки): ${inv.invite_link}` }));
        return notice(env, chat, `${link(target)} разбанен${dm ? ", ссылка на вход отправлена в личку" : ", может вернуться по ссылке"}.`);
      }
    case "kick":
      await kick(env, chat, target.id);
      await log(env, `👢 Кик: ${link(target)} (${by})`);
      return notice(env, chat, `${link(target)} выкинут из чата.`);
    case "del":
      return del(env, chat, reply.message_id);
    case "setwelcome":
    case "setrules": {
      const text = arg || reply?.text;
      if (!text) return notice(env, chat, `Напиши текст после /${cmd} или ответь командой на сообщение с текстом. {name} подставит имя.`, 30);
      await setSetting(env, chat, cmd === "setwelcome" ? "welcome" : "rules", text);
      return notice(env, chat, cmd === "setwelcome" ? "Приветствие сохранено." : "Правила сохранены.", 15);
    }
    case "allowlink": case "denylink": {
      const list = (await getSetting(env, chat, "whitelist", DEFAULT_WHITELIST)).split(",").filter(Boolean);
      const d = (arg || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "");
      if (!d) return notice(env, chat, `Белый список ссылок:\n${list.join("\n")}`, 60);
      const next = cmd === "allowlink" ? [...new Set([...list, d])] : list.filter((x) => x !== d);
      await setSetting(env, chat, "whitelist", next.join(","));
      return notice(env, chat, `Готово. Белый список:\n${next.join("\n")}`, 30);
    }
    case "addword": case "delword": case "words": {
      const words = (await getSetting(env, chat, "stopwords", "")).split(",").filter(Boolean);
      const w = (arg || "").toLowerCase().trim();
      if (cmd === "words" || !w) return log(env, `Стоп-слова: ${esc(words.join(", ") || "нет")}`); // to DM, not to the group
      const next = cmd === "addword" ? [...new Set([...words, w])] : words.filter((x) => x !== w);
      await setSetting(env, chat, "stopwords", next.join(","));
      await del(env, chat, m.message_id); // don't leave the word itself hanging in the chat
      return log(env, `Стоп-слова обновлены (${by}): ${esc(next.join(", ") || "нет")}`);
    }
    case "modhelp":
      return notice(env, chat,
        "Ответом на сообщение: /warn [причина], /unwarn, /warns, /mute [30m|2h|1d], /unmute, /kick, /ban [причина], /unban, /del\n" +
        "Настройки: /setwelcome текст, /setrules текст, /allowlink домен, /denylink домен, /addword слово, /delword слово, /words\n" +
        "Для всех: /rules, /report", 120);
  }
}

// ---- Entry points ----
async function moderate(u, env) {
  if (!env.DB || !env.MOD_CHAT_IDS) return;
  await ensureCallbackUpdates(env); // once per isolate; don't wait for the first cron run
  const chats = env.MOD_CHAT_IDS.split(",").map((s) => s.trim());
  if (u.callback_query) {
    if (chats.includes(String(u.callback_query.message?.chat?.id))) await onCallback(env, u.callback_query);
    return;
  }
  const m = u.message || u.edited_message;
  if (!m) return;
  if (u.message && m.chat.type === "private") return onPrivateStart(env, m, chats);
  const chat = String(m.chat.id);
  if (!chats.includes(chat)) return;

  if (m.new_chat_members) {
    await del(env, chat, m.message_id); // hide the "X joined" service line
    for (const nu of m.new_chat_members) await onJoin(env, chat, m.chat.title, nu);
    return;
  }
  if (m.left_chat_member) { await del(env, chat, m.message_id); return; }
  if (m.is_automatic_forward) return; // channel post mirrored into the discussion group

  const text = m.text || m.caption || "";
  const cmdMatch = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (cmdMatch && u.message) return onCommand(env, m, chat, cmdMatch[1].toLowerCase(), (cmdMatch[2] || "").trim());

  const user = m.from;
  if (!user || m.sender_chat) return; // channels / anonymous admins
  if (await isAdmin(env, chat, user.id)) return;

  // Still pending captcha (e.g. restriction failed): drop the message.
  const pend = await (await q(env, "SELECT 1 AS x FROM pending WHERE chat=? AND user=?", chat, user.id)).first("x");
  if (pend) return del(env, chat, m.message_id);

  if (u.message && isFlood(chat, user.id)) {
    flood.delete(`${chat}:${user.id}`);
    await mute(env, chat, user.id, FLOOD_MUTE);
    await del(env, chat, m.message_id);
    await notice(env, chat, `${link(user)}, не флуди. Мьют на ${fmtDur(FLOOD_MUTE)}.`);
    return log(env, `🌊 Флуд: ${link(user)}, мьют ${fmtDur(FLOOD_MUTE)}`);
  }

  const stop = (await getSetting(env, chat, "stopwords", "")).split(",").filter(Boolean);
  const low = text.toLowerCase();
  const hit = stop.find((w) => low.includes(w));
  if (hit) {
    await del(env, chat, m.message_id);
    await log(env, `🧹 Стоп-слово «${esc(hit)}» от ${link(user)}: ${esc(text.slice(0, 200))}`);
    return addWarn(env, chat, user, "бот", "стоп-слово");
  }

  const joined = await (await q(env, "SELECT joined FROM members WHERE chat=? AND user=?", chat, user.id)).first("joined");
  const newbie = joined && now() - joined < NEWBIE_SEC; // people who were here before the bot are trusted
  if (newbie) {
    const wl = (await getSetting(env, chat, "whitelist", DEFAULT_WHITELIST)).split(",").filter(Boolean);
    const bad = hasLink(m).filter((x) => !whitelisted(x, wl));
    const fwdChannel = m.forward_origin && m.forward_origin.type === "channel";
    if (bad.length || fwdChannel) {
      await del(env, chat, m.message_id);
      await notice(env, chat, `${link(user)}, новичкам первые сутки нельзя кидать ссылки и репосты из каналов.`, 30);
      return log(env, `🔗 Удалено от новичка ${link(user)}: ${esc(text.slice(0, 200))}`);
    }
  }
}

let webhookChecked = false;
async function ensureCallbackUpdates(env) {
  // The webhook was registered before moderation existed; button presses need "callback_query" in allowed_updates.
  if (webhookChecked) return;
  const wh = await api(env, "getWebhookInfo", {});
  if (wh?.url && !(wh.allowed_updates || []).includes("callback_query"))
    await api(env, "setWebhook", { url: wh.url, secret_token: env.TG_WEBHOOK_SECRET, allowed_updates: ["message", "edited_message", "channel_post", "edited_channel_post", "callback_query"] });
  webhookChecked = !!wh;
}

async function cron(env) {
  if (!env.DB) return;
  await ensureCallbackUpdates(env);
  const t = now();
  const expired = (await (await q(env, "SELECT chat, user, msg FROM pending WHERE deadline < ?", t)).all()).results;
  for (const p of expired) {
    await kick(env, p.chat, p.user);
    if (p.msg) await del(env, p.chat, p.msg);
    await log(env, `👢 Не прошёл капчу: <a href="tg://user?id=${p.user}">${p.user}</a>, кикнут`);
  }
  if (expired.length) await (await q(env, "DELETE FROM pending WHERE deadline < ?", t)).run();
  const old = (await (await q(env, "SELECT chat, msg FROM cleanup WHERE at < ?", t)).all()).results;
  for (const c of old) await del(env, c.chat, c.msg);
  if (old.length) await (await q(env, "DELETE FROM cleanup WHERE at < ?", t)).run();
  await (await q(env, "DELETE FROM members WHERE joined < ?", t - 7 * 86400)).run(); // newbie window is long over
}

// ======== Steam build watcher (steam-watch/steam.js) ========
// Steam build watcher. Plugs into the telegram-connector worker (same bot, same D1):
//   steamCron(env)            from scheduled(): checks ONE game per run (round-robin) to stay inside free-plan CPU limits
//   STEAM_TOOLS / steamTool() MCP tools, merged into the connector's tool list
// Data: api.steamcmd.net (public PICS mirror, no Steam login) + Steam Web API news (public, no key).
// Env (optional): STEAM_NOTIFY_CHAT (default LOG_CHAT_ID), STEAM_EVERY_MIN (default 2),
//                 GH_DISPATCH_TOKEN + GH_DISPATCH_REPO ("owner/repo") -> repository_dispatch "steam-build" on public build change.

const STEAM_DEFAULT_GAMES = [
  [1259420, "Days Gone", "ReserveWeaponSlots"],
  [251570, "7 Days to Die", "DroneVoice2B JP"],
  [219990, "Grim Dawn", "GrimDLSS"],
  [335300, "DARK SOULS II: Scholar of the First Sin", "DS2Sense"],
  [1203620, "Enshrouded", "EnshroudedSense"],
  [3105440, "Heroes of Might and Magic: Olden Era", "OldenDLSS"],
  [2747660, "Zombie Assault: Resurgence", "Русификатор"],
];

const swNow = () => Math.floor(Date.now() / 1000);
const swEsc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const swIso = (t) => (t ? new Date(t * 1000).toISOString().replace(".000Z", "Z") : null);
const swGB = (b) => (b ? `${(b / 1e9).toFixed(b > 1e10 ? 0 : 1)} ГБ` : "?");

let swReady = false;
async function swDb(env) {
  if (!env.DB) throw new Error("Не привязана D1 база DB.");
  if (!swReady) {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS steam_games (appid INTEGER PRIMARY KEY, name TEXT, mod TEXT, state TEXT, checked INTEGER DEFAULT 0, changed INTEGER DEFAULT 0, err TEXT)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS steam_history (appid INTEGER, at INTEGER, branch TEXT, old_build TEXT, new_build TEXT, depots TEXT, news TEXT)"),
    ]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM steam_meta_seeded").first("n").catch(() => null);
    if (n === null) {
      await env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS steam_meta_seeded (x INTEGER)"),
        env.DB.prepare("INSERT INTO steam_meta_seeded VALUES (1)"),
        ...STEAM_DEFAULT_GAMES.map(([a, nm, md]) => env.DB.prepare("INSERT OR IGNORE INTO steam_games (appid, name, mod) VALUES (?,?,?)").bind(a, nm, md)),
      ]);
    }
    swReady = true;
  }
  return env.DB;
}

// ---- Sources ----
async function swInfo(appid) {
  const r = await fetch(`https://api.steamcmd.net/v1/info/${appid}`, { headers: { "User-Agent": "steam-watch/1.0" } });
  if (!r.ok) throw new Error(`steamcmd.net HTTP ${r.status}`);
  const j = await r.json();
  const d = j?.data?.[appid];
  if (j.status !== "success" || !d) throw new Error(`steamcmd.net: нет данных для ${appid}`);
  const branches = {};
  for (const [k, v] of Object.entries(d.depots?.branches || {}))
    branches[k] = { build: String(v.buildid), at: Number(v.timeupdated) || null, pwd: !!v.pwdrequired, desc: v.description || undefined };
  const depots = {};
  for (const [k, v] of Object.entries(d.depots || {})) {
    if (!/^\d+$/.test(k) || !v?.manifests?.public) continue; // skip shared/redistributable depots without own manifest
    const m = v.manifests.public;
    depots[k] = { gid: String(m.gid ?? m), size: Number(m.size) || 0, os: v.config?.oslist || "", lang: v.config?.language || "", name: v.name || "" };
  }
  return { name: d.common?.name || String(appid), branches, depots };
}

function swStrip(s) {
  return String(s || "")
    .replace(/\{STEAM_CLAN_IMAGE\}\S*/g, "")
    .replace(/\[img[^\]]*\][\s\S]*?\[\/img\]/gi, "")
    .replace(/\[\*\]/g, "\n• ")
    .replace(/\[\/?[a-z0-9]+(=[^\]]*)?\]/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function swNews(appid, count = 5, maxlength = 0) {
  const r = await fetch(`https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${appid}&count=${count}&maxlength=${maxlength}&feeds=steam_community_announcements`);
  if (!r.ok) throw new Error(`Steam News HTTP ${r.status}`);
  const j = await r.json();
  return (j.appnews?.newsitems || []).map((n) => ({
    title: n.title, date: n.date, at: swIso(n.date), url: n.url, patchnotes: (n.tags || []).includes("patchnotes"), text: swStrip(n.contents),
  }));
}

// ---- Check one game ----
async function swCheck(env, row, notify = true) {
  const db = await swDb(env);
  const prev = row.state ? JSON.parse(row.state) : null;
  let cur;
  try { cur = await swInfo(row.appid); }
  catch (e) {
    await db.prepare("UPDATE steam_games SET checked=?, err=? WHERE appid=?").bind(swNow(), String(e.message || e), row.appid).run();
    return { appid: row.appid, error: String(e.message || e) };
  }
  const res = { appid: row.appid, name: row.name || cur.name, build: cur.branches.public?.build, changed: [] };
  if (prev) {
    for (const [b, v] of Object.entries(cur.branches)) {
      const old = prev.branches?.[b]?.build;
      if (old !== v.build) res.changed.push({ branch: b, old: old || null, new: v.build, pwd: v.pwd });
    }
  }
  const depotsChanged = prev ? Object.entries(cur.depots).filter(([k, v]) => prev.depots?.[k]?.gid !== v.gid).map(([k, v]) => ({ depot: k, ...v })) : [];
  const pub = res.changed.find((c) => c.branch === "public");
  let news = [];
  if (pub) news = (await swNews(row.appid, 5, 1500).catch(() => [])).filter((n) => n.date > swNow() - 3 * 86400);

  const stmts = [db.prepare("UPDATE steam_games SET name=?, state=?, checked=?, err=NULL" + (res.changed.length ? ", changed=?" : "") + " WHERE appid=?")
    .bind(...[res.name, JSON.stringify(cur), swNow(), ...(res.changed.length ? [swNow()] : []), row.appid])];
  for (const c of res.changed)
    stmts.push(db.prepare("INSERT INTO steam_history VALUES (?,?,?,?,?,?,?)").bind(row.appid, swNow(), c.branch, c.old, c.new,
      c.branch === "public" ? JSON.stringify(depotsChanged) : null, c.branch === "public" ? JSON.stringify(news.map(({ title, url, at }) => ({ title, url, at }))) : null));
  await db.batch(stmts);

  if (notify && res.changed.length) await swNotify(env, row, cur, res.changed, depotsChanged, news);
  if (pub && env.GH_DISPATCH_TOKEN && env.GH_DISPATCH_REPO) await swDispatch(env, row, pub, depotsChanged).catch((e) => console.log("dispatch: " + e));
  res.depots_changed = depotsChanged;
  res.news = news.map(({ title, url, at }) => ({ title, url, at }));
  return res;
}

async function swNotify(env, row, cur, changed, depots, news) {
  const chat = env.STEAM_NOTIFY_CHAT || env.LOG_CHAT_ID;
  if (!chat) return;
  const pub = changed.find((c) => c.branch === "public");
  const lines = [];
  if (pub) {
    lines.push(`🔄 <b>${swEsc(row.name)}</b> обновилась${row.mod ? ` (мод ${swEsc(row.mod)})` : ""}`);
    lines.push(`Билд <code>${pub.old}</code> → <code>${pub.new}</code>`);
    const win = depots.filter((d) => !d.os || d.os.includes("windows"));
    if (win.length) lines.push("Депо: " + win.slice(0, 6).map((d) => `${d.depot}${d.name ? ` ${swEsc(d.name)}` : ""} (${swGB(d.size)})`).join(", "));
    const pn = news.find((n) => n.patchnotes) || news[0];
    if (pn) {
      lines.push("", `📝 <a href="${swEsc(pn.url)}">${swEsc(pn.title)}</a>`);
      if (pn.text) lines.push(swEsc(pn.text.slice(0, 900)) + (pn.text.length > 900 ? "…" : ""));
    } else lines.push("", "Патчноута в Steam пока нет.");
  }
  const other = changed.filter((c) => c.branch !== "public" && !c.pwd);
  if (other.length) {
    if (!pub) lines.push(`🧪 <b>${swEsc(row.name)}</b>: обновилась ветка`);
    for (const c of other) lines.push(`ветка <code>${swEsc(c.branch)}</code>: ${c.old || "новая"} → ${c.new}`);
  }
  if (!lines.length) return; // only password-protected branches moved: not interesting
  lines.push(`\n<a href="https://steamdb.info/app/${row.appid}/patchnotes/">SteamDB</a>`);
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: lines.join("\n").slice(0, 4000), parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
  });
}

async function swDispatch(env, row, pub, depots) {
  const r = await fetch(`https://api.github.com/repos/${env.GH_DISPATCH_REPO}/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "steam-watch", "Content-Type": "application/json" },
    body: JSON.stringify({ event_type: "steam-build", client_payload: { appid: row.appid, name: row.name, mod: row.mod, old_build: pub.old, new_build: pub.new, depots: depots.map((d) => d.depot) } }),
  });
  if (!r.ok) throw new Error(`GitHub HTTP ${r.status}`);
}

// ---- Cron: one game per run, rotating by minute (7 games x 2 min = each game every 14 min) ----
async function steamCron(env, event) {
  if (!env.DB) return;
  const every = Math.max(1, Number(env.STEAM_EVERY_MIN) || 2);
  const minute = Math.floor((event?.scheduledTime || Date.now()) / 60000);
  if (minute % every) return;
  const db = await swDb(env);
  const n = await db.prepare("SELECT COUNT(*) AS n FROM steam_games").first("n");
  if (!n) return;
  const row = await db.prepare("SELECT * FROM steam_games ORDER BY appid LIMIT 1 OFFSET ?").bind(Math.floor(minute / every) % n).first();
  if (row) await swCheck(env, row);
}

// ---- MCP tools ----
const STEAM_TOOLS = [
  {
    name: "steam_watch_list",
    description: "Игры, за чьими билдами в Steam следит воркер: текущий build id (public и другие ветки), когда проверялось и когда последний раз менялось, ошибки. Новый билд public = сразу уведомление в Telegram владельцу с патчноутом.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "steam_check_now",
    description: "Проверить билды прямо сейчас (одну игру или все). Если что-то поменялось, запишет в историю и пришлёт уведомление в Telegram.",
    inputSchema: { type: "object", properties: { appid: { type: "integer", description: "Steam AppID; без него проверяются все" }, notify: { type: "boolean", description: "Слать уведомление в TG при изменении (по умолчанию true)" } } },
  },
  {
    name: "steam_build_history",
    description: "История смен билдов (то, что воркер успел увидеть): ветка, старый и новый build id, какие депо поменялись, патчноуты на момент смены.",
    inputSchema: { type: "object", properties: { appid: { type: "integer" }, limit: { type: "integer", minimum: 1, maximum: 100 } } },
  },
  {
    name: "steam_app_info",
    description: "Любое приложение Steam (не только из списка): ветки с build id и датой, депо с manifest id, размером и ОС. Без входа в Steam, через публичное зеркало PICS.",
    inputSchema: { type: "object", properties: { appid: { type: "integer" } }, required: ["appid"] },
  },
  {
    name: "steam_patch_notes",
    description: "Последние анонсы разработчиков из Steam (патчноуты помечены patchnotes=true), с текстом без разметки.",
    inputSchema: { type: "object", properties: { appid: { type: "integer" }, count: { type: "integer", minimum: 1, maximum: 20 }, maxlength: { type: "integer", description: "Обрезать текст до N символов, 0 = целиком (по умолчанию 3000)" } }, required: ["appid"] },
  },
  {
    name: "steam_watch_add",
    description: "Добавить игру в слежение (или поменять название мода). Первая проверка просто запоминает текущий билд.",
    inputSchema: { type: "object", properties: { appid: { type: "integer" }, mod: { type: "string", description: "Какой мод владельца к ней относится" } }, required: ["appid"] },
  },
  {
    name: "steam_watch_remove",
    description: "Убрать игру из слежения (история остаётся).",
    inputSchema: { type: "object", properties: { appid: { type: "integer" } }, required: ["appid"] },
  },
];

async function steamTool(env, name, a) {
  const db = await swDb(env);
  switch (name) {
    case "steam_watch_list": {
      const rows = (await db.prepare("SELECT * FROM steam_games ORDER BY name").all()).results;
      return rows.map((r) => {
        const s = r.state ? JSON.parse(r.state) : null;
        const br = s ? Object.fromEntries(Object.entries(s.branches).filter(([, v]) => !v.pwd).map(([k, v]) => [k, `${v.build} (${swIso(v.at)})`])) : null;
        return { appid: r.appid, name: r.name, mod: r.mod, public_build: s?.branches.public?.build ?? null, branches: br, checked: swIso(r.checked), last_change_seen: swIso(r.changed), error: r.err || undefined };
      });
    }
    case "steam_check_now": {
      const rows = a.appid
        ? [await db.prepare("SELECT * FROM steam_games WHERE appid=?").bind(a.appid).first()].filter(Boolean)
        : (await db.prepare("SELECT * FROM steam_games").all()).results;
      if (!rows.length) throw new Error("Этой игры нет в списке, добавьте через steam_watch_add.");
      const out = [];
      for (const r of rows) out.push(await swCheck(env, r, a.notify !== false));
      return out;
    }
    case "steam_build_history": {
      const lim = Math.min(100, a.limit || 20);
      const st = a.appid
        ? db.prepare("SELECT h.*, g.name FROM steam_history h LEFT JOIN steam_games g USING(appid) WHERE appid=? ORDER BY at DESC LIMIT ?").bind(a.appid, lim)
        : db.prepare("SELECT h.*, g.name FROM steam_history h LEFT JOIN steam_games g USING(appid) ORDER BY at DESC LIMIT ?").bind(lim);
      return (await st.all()).results.map((h) => ({ ...h, at: swIso(h.at), depots: h.depots ? JSON.parse(h.depots) : undefined, news: h.news ? JSON.parse(h.news) : undefined }));
    }
    case "steam_app_info": {
      const i = await swInfo(a.appid);
      for (const b of Object.values(i.branches)) b.at = swIso(b.at);
      return i;
    }
    case "steam_patch_notes":
      return swNews(a.appid, a.count || 3, a.maxlength ?? 3000);
    case "steam_watch_add": {
      const i = await swInfo(a.appid);
      await db.prepare("INSERT INTO steam_games (appid, name, mod, state, checked) VALUES (?,?,?,?,?) ON CONFLICT(appid) DO UPDATE SET mod=COALESCE(excluded.mod, mod), name=excluded.name")
        .bind(a.appid, i.name, a.mod ?? null, JSON.stringify(i), swNow()).run();
      return { ok: true, appid: a.appid, name: i.name, public_build: i.branches.public?.build };
    }
    case "steam_watch_remove": {
      const r = await db.prepare("DELETE FROM steam_games WHERE appid=?").bind(a.appid).run();
      return { ok: true, removed: r.meta?.changes ?? 0 };
    }
  }
  return undefined;
}

// ======== Connector ========
const TTL = 60 * 60 * 24 * 30;
const TG_API = "https://api.telegram.org";
const pad = (n) => String(n).padStart(14, "0");

const TOOLS = [
  {
    name: "tg_read_messages",
    description:
      "Прочитать сообщения, которые пришли боту в Telegram (группы, личка, каналы). По умолчанию только непрочитанные, и после чтения они помечаются прочитанными. " +
      "Хранятся 30 дней. Фото/документы приходят как file_id: открыть их можно через tg_get_file.",
    inputSchema: {
      type: "object",
      properties: {
        unread_only: { type: "boolean", description: "Только новые (по умолчанию true)" },
        mark_read: { type: "boolean", description: "Пометить выданные сообщения прочитанными (по умолчанию true; игнорируется при unread_only=false)" },
        chat_id: { type: "string", description: "Только из этого чата" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Сколько максимум, по умолчанию 50 (самые старые непрочитанные первыми)" },
      },
    },
  },
  {
    name: "tg_send_message",
    description:
      "Отправить сообщение в чат от имени бота. ВЫЗЫВАТЬ ТОЛЬКО ПО ПРЯМОЙ КОМАНДЕ ВЛАДЕЛЬЦА, с текстом, который он одобрил. Никогда не отвечать в чат по своей инициативе.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: "ID чата (из tg_read_messages или tg_list_chats)" },
        text: { type: "string", description: "Текст, до 4096 символов" },
        reply_to_message_id: { type: "integer", description: "Ответить на конкретное сообщение" },
        message_thread_id: { type: "integer", description: "Тема (topic) в форум-группе" },
      },
      required: ["chat_id", "text"],
    },
  },
  {
    name: "tg_list_chats",
    description: "Чаты, из которых бот получал сообщения: id, тип, название, сколько непрочитанных.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tg_get_file",
    description: "Скачать файл по file_id (скриншот, документ из сообщения). Картинки возвращаются превью, текстовые файлы текстом (до 20 МБ, ограничение Bot API).",
    inputSchema: { type: "object", properties: { file_id: { type: "string" } }, required: ["file_id"] },
  },
  {
    name: "tg_status",
    description: "Проверить бота и вебхук: getMe, getWebhookInfo (ошибки доставки, очередь), сколько сообщений в хранилище и непрочитанных.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tg_setup_webhook",
    description: "Привязать вебхук бота к этому воркеру (одноразовая настройка, или после смены домена/секрета).",
    inputSchema: { type: "object", properties: { drop_pending: { type: "boolean", description: "Выбросить накопившиеся у Telegram апдейты (по умолчанию false)" } } },
  },
];

async function tg(env, method, body) {
  const r = await fetch(`${TG_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method}: HTTP ${r.status} ${j.description || ""}`);
  return j.result;
}

// ---- Webhook: compact the update and store it ----
function compact(u) {
  const kind = ["message", "edited_message", "channel_post", "edited_channel_post"].find((k) => u[k]);
  if (!kind) return null;
  const m = u[kind];
  const from = m.from || m.sender_chat || {};
  const att = [];
  if (m.photo?.length) att.push({ type: "photo", file_id: m.photo[m.photo.length - 1].file_id });
  for (const t of ["document", "video", "voice", "audio", "animation", "sticker", "video_note"])
    if (m[t]) att.push({ type: t, file_id: m[t].file_id, name: m[t].file_name, mime: m[t].mime_type, emoji: m[t].emoji });
  return {
    update_id: u.update_id,
    kind,
    chat: { id: String(m.chat.id), type: m.chat.type, title: m.chat.title || [m.chat.first_name, m.chat.last_name].filter(Boolean).join(" ") || m.chat.username },
    message_id: m.message_id,
    thread_id: m.message_thread_id,
    date: new Date((m.edit_date || m.date) * 1000).toISOString(),
    from: { id: from.id, name: [from.first_name, from.last_name].filter(Boolean).join(" ") || from.title, username: from.username },
    text: m.text || m.caption || "",
    reply_to: m.reply_to_message ? { message_id: m.reply_to_message.message_id, text: (m.reply_to_message.text || m.reply_to_message.caption || "").slice(0, 300) } : undefined,
    forward_from: m.forward_origin ? m.forward_origin.sender_user?.first_name || m.forward_origin.chat?.title || m.forward_origin.sender_user_name : undefined,
    attachments: att.length ? att : undefined,
  };
}

async function handleWebhook(req, env) {
  if (!safeEq(req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.TG_WEBHOOK_SECRET || "")) return new Response("Forbidden", { status: 403 });
  let u;
  try { u = await req.json(); } catch { return new Response("ok"); }
  try { await moderate(u, env); } catch (e) { console.log("moderation error: " + (e.stack || e)); }
  const c = compact(u);
  if (!c) return new Response("ok"); // joins, reactions etc. — ignore
  const allowed = (env.ALLOWED_CHAT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(c.chat.id)) return new Response("ok");
  await env.TG.put(`u:${pad(c.update_id)}`, JSON.stringify(c), { expirationTtl: TTL, metadata: { chat: c.chat.id } });
  const ck = `chat:${c.chat.id}`;
  const prev = await env.TG.get(ck, "json");
  if (!prev || prev.title !== c.chat.title) await env.TG.put(ck, JSON.stringify(c.chat)); // KV free plan: 1000 writes/day, don't rewrite every time
  return new Response("ok"); // always 200, otherwise Telegram retries the same update
}

// ---- Storage helpers ----
async function listUpdates(env) {
  const keys = [];
  let cursor;
  do {
    const r = await env.TG.list({ prefix: "u:", cursor });
    keys.push(...r.keys);
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return keys; // lexicographic = chronological thanks to padding
}
const lastRead = async (env) => Number((await env.TG.get("state:last_read")) || 0);

async function readMessages(env, a) {
  const unreadOnly = a.unread_only !== false;
  const limit = Math.min(Math.max(a.limit || 50, 1), 200);
  const lr = await lastRead(env);
  let keys = await listUpdates(env);
  if (unreadOnly) keys = keys.filter((k) => Number(k.name.slice(2)) > lr);
  if (a.chat_id) keys = keys.filter((k) => k.metadata?.chat === String(a.chat_id));
  if (!unreadOnly) keys = keys.slice(-limit); // history: newest N
  else keys = keys.slice(0, limit);
  const msgs = (await Promise.all(keys.map((k) => env.TG.get(k.name, "json")))).filter(Boolean);
  let marked = null;
  // Only move the pointer when reading all chats, otherwise other chats' messages would be skipped.
  if (unreadOnly && a.mark_read !== false && msgs.length && !a.chat_id) {
    marked = msgs[msgs.length - 1].update_id;
    if (marked > lr) await env.TG.put("state:last_read", String(marked));
  }
  const remaining = unreadOnly ? (await listUpdates(env)).filter((k) => Number(k.name.slice(2)) > (marked || lr)).length : undefined;
  return { count: msgs.length, unread_left: remaining, marked_read_up_to: marked, messages: msgs };
}

async function listChats(env) {
  const lr = await lastRead(env);
  const keys = await listUpdates(env);
  const unread = {};
  for (const k of keys) if (Number(k.name.slice(2)) > lr) unread[k.metadata?.chat] = (unread[k.metadata?.chat] || 0) + 1;
  const chats = [];
  let cursor;
  do {
    const r = await env.TG.list({ prefix: "chat:", cursor });
    for (const k of r.keys) chats.push(await env.TG.get(k.name, "json"));
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return chats.filter(Boolean).map((c) => ({ ...c, unread: unread[c.id] || 0 }));
}

function b64(buf) {
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
}

async function getFile(env, fileId) {
  const f = await tg(env, "getFile", { file_id: fileId });
  const r = await fetch(`${TG_API}/file/bot${env.TELEGRAM_BOT_TOKEN}/${f.file_path}`);
  if (!r.ok) throw new Error(`Не удалось скачать файл: HTTP ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  const ext = (f.file_path.split(".").pop() || "").toLowerCase();
  const imgMime = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" }[ext];
  const info = { type: "text", text: JSON.stringify({ file_path: f.file_path, size: f.file_size }) };
  if (imgMime) return [info, { type: "image", data: b64(buf), mimeType: imgMime }];
  if (["txt", "log", "ini", "cfg", "json", "xml", "csv", "md", "lua", "py", "js", "toml", "yaml", "yml"].includes(ext) || buf.length < 200000 && !buf.subarray(0, 4000).includes(0))
    return [info, { type: "text", text: new TextDecoder().decode(buf).slice(0, 200000) }];
  return [info, { type: "text", text: `Бинарный файл (${ext}, ${buf.length} байт), содержимое не показано.` }];
}

// ---- MCP (Streamable HTTP, stateless JSON responses) ----
async function handleRpc(msg, env, origin) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const text = (o) => ok({ content: [{ type: "text", text: JSON.stringify(o, null, 2) }] });
  switch (method) {
    case "initialize":
      return ok({ protocolVersion: params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "telegram-bot", version: "1.0.0" } });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: [...TOOLS, ...STEAM_TOOLS] });
    case "tools/call": {
      const { name, arguments: a = {} } = params || {};
      try {
        if (!env.TELEGRAM_BOT_TOKEN) throw new Error("На сервере не задан секрет TELEGRAM_BOT_TOKEN.");
        if (!env.TG) throw new Error("Не привязан KV namespace с именем TG.");
        switch (name) {
          case "tg_read_messages": return text(await readMessages(env, a));
          case "tg_list_chats": return text(await listChats(env));
          case "tg_get_file": return ok({ content: await getFile(env, a.file_id) });
          case "tg_send_message": {
            const body = { chat_id: a.chat_id, text: String(a.text).slice(0, 4096) };
            if (a.reply_to_message_id) body.reply_parameters = { message_id: a.reply_to_message_id, allow_sending_without_reply: true };
            if (a.message_thread_id) body.message_thread_id = a.message_thread_id;
            const r = await tg(env, "sendMessage", body);
            return text({ sent: true, chat_id: String(r.chat.id), message_id: r.message_id });
          }
          case "tg_status": {
            const [me, wh, keys, lr] = await Promise.all([tg(env, "getMe"), tg(env, "getWebhookInfo"), listUpdates(env), lastRead(env)]);
            return text({
              bot: { id: me.id, username: me.username, can_read_all_group_messages: me.can_read_all_group_messages },
              webhook: { url: wh.url ? wh.url.replace(/\/\/[^/]+/, "//<host>") : "", expected: !!wh.url && wh.url === `${origin}/tg/webhook`, pending: wh.pending_update_count, last_error: wh.last_error_message, last_error_date: wh.last_error_date && new Date(wh.last_error_date * 1000).toISOString() },
              stored: keys.length,
              unread: keys.filter((k) => Number(k.name.slice(2)) > lr).length,
              allowed_chats: env.ALLOWED_CHAT_IDS || "все",
            });
          }
          case "tg_setup_webhook": {
            if (!env.TG_WEBHOOK_SECRET) throw new Error("Сначала задайте секрет TG_WEBHOOK_SECRET.");
            await tg(env, "setWebhook", {
              url: `${origin}/tg/webhook`,
              secret_token: env.TG_WEBHOOK_SECRET,
              allowed_updates: ["message", "edited_message", "channel_post", "edited_channel_post", "callback_query"],
              drop_pending_updates: !!a.drop_pending,
            });
            return text({ ok: true, webhook: `${origin}/tg/webhook` });
          }
        }
        if (name.startsWith("steam_")) { const r = await steamTool(env, name, a); if (r !== undefined) return text(r); }
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool ${name}` } };
      } catch (e) {
        return ok({ isError: true, content: [{ type: "text", text: String(e.message || e).replaceAll(env.TELEGRAM_BOT_TOKEN || "\u0000", "<token>") }] });
      }
    }
    default:
      if (id === undefined) return null; // notification
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function safeEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cron(env).catch((e) => console.log("cron error: " + (e.stack || e))));
    ctx.waitUntil(steamCron(env, event).catch((e) => console.log("steam cron error: " + (e.stack || e))));
  },
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === "/tg/webhook" && req.method === "POST") return handleWebhook(req, env);

    const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    if (!m || !safeEq(m[1], env.ACCESS_TOKEN || "")) return new Response("Not found", { status: 404 });

    if (req.method === "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let payload;
    try { payload = await req.json(); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 }); }
    const batch = Array.isArray(payload);
    const out = (await Promise.all((batch ? payload : [payload]).map((p) => handleRpc(p, env, url.origin)))).filter(Boolean);
    if (!out.length) return new Response(null, { status: 202 });
    return Response.json(batch ? out : out[0]);
  },
};
