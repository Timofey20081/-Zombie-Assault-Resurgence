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
