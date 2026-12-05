/**
 * Movie/Series Submission Bot — Cloudflare Workers + KV
 *
 * Env vars / secrets:
 *   BOT_TOKEN       (secret)  Telegram bot token
 *   WEBHOOK_SECRET  (secret)  any random string
 *   ADMIN_IDS       (var)     comma separated, e.g. "1892771262"
 *   CHANNEL_ID      (var)     "-1002097504396"
 *   KV binding:     DB
 */

const VIDEO_EXT = new Set([
  "mkv", "mp4", "avi", "webm", "mov", "m4v", "mpg", "mpeg", "wmv", "flv", "3gp", "divx",
]);

// Junk release tags (tested on the filename with separators turned into spaces)
const JUNK_RE =
  /\b(cam|camrip|cam rip|hdcam|hqcam|hd cam|hq cam|ts|hdts|hd ts|telesync|tele sync|telecine|hdtc|hd tc|tc|scr|screener|dvdscr|dvd scr|predvd|pre dvd|workprint|r5|sample|trailer|teaser|promo|clip)\b/i;

const MIN_SIZE = 30 * 1024 * 1024; // < 30 MB = sample / fake
const DAILY_LIMIT = 30; // submissions per user per day
const MAX_STRIKES = 10; // rejected files before auto-ban

// ───────────────────────── helpers ─────────────────────────
const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const today = () => new Date().toISOString().slice(0, 10);

function fmtSize(b = 0) {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (b >= 1024 && i < 3) { b /= 1024; i++; }
  return `${b.toFixed(i ? 2 : 0)} ${u[i]}`;
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

const send = (env, chat_id, text, extra = {}) =>
  tg(env, "sendMessage", { chat_id, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });

const isAdmin = (env, id) =>
  String(env.ADMIN_IDS || "").split(",").map((s) => s.trim()).includes(String(id));

async function getJSON(env, key, def) {
  const v = await env.DB.get(key, "json");
  return v ?? def;
}
const putJSON = (env, key, val) => env.DB.put(key, JSON.stringify(val));

async function bump(env, field) {
  const s = await getJSON(env, "stats", { accepted: 0, rejected: 0, bans: 0 });
  s[field] = (s[field] || 0) + 1;
  await putJSON(env, "stats", s);
}

async function getUser(env, from) {
  const u = await getJSON(env, `user:${from.id}`, {
    id: from.id, accepted: 0, rejected: 0, day: today(), today: 0, first: Date.now(),
  });
  u.name = [from.first_name, from.last_name].filter(Boolean).join(" ");
  u.username = from.username || "";
  if (u.day !== today()) { u.day = today(); u.today = 0; }
  return u;
}

const userLink = (u) =>
  `<a href="tg://user?id=${u.id}">${esc(u.name || "User")}</a>` +
  (u.username ? ` (@${esc(u.username)})` : "") + ` • <code>${u.id}</code>`;

// ───────────────────────── file analysis ─────────────────────────
function extractFile(msg) {
  if (msg.video) return { ...msg.video, kind: "video" };
  if (msg.document) return { ...msg.document, kind: "document" };
  return null;
}

function parseInfo(rawName) {
  const clean = rawName.replace(/\.[^.]+$/, "").replace(/[._\-\[\]()+]+/g, " ");
  const ep = clean.match(/\bS(\d{1,2})\s?E(\d{1,3})\b/i);
  const season = !ep && clean.match(/\bS(\d{1,2})\b|\bSeason\s?(\d{1,2})\b/i);
  const quality = (clean.match(/\b(2160p|1440p|1080p|720p|576p|480p|360p|4k)\b/i) || [])[1];
  const year = (clean.match(/\b(19|20)\d{2}\b/) || [])[0];
  const src = (clean.match(/\b(web ?dl|webrip|bluray|brrip|bdrip|hdrip|hdtv|dvdrip|amzn|nf|hotstar)\b/i) || [])[1];
  const type = ep || season ? "Series" : "Movie";
  const tag = ep ? `S${ep[1].padStart(2, "0")}E${ep[2].padStart(2, "0")}` : "";
  return { clean, type, tag, quality, year, src };
}

function validate(msg, f) {
  const name = f.file_name || "";
  const caption = msg.caption || "";
  const mime = (f.mime_type || "").toLowerCase();

  if (f.kind === "document") {
    const ext = (name.split(".").pop() || "").toLowerCase();
    if (!name.includes(".") || !VIDEO_EXT.has(ext))
      return `Unsupported file type${ext && name.includes(".") ? ` (.${ext})` : ""}. Only video files: ${[...VIDEO_EXT].join(", ")}.`;
  } else if (!mime.startsWith("video/")) {
    return "That doesn't look like a video file.";
  }

  const haystack = `${name} ${caption}`.replace(/\.[^.]+$/, "").replace(/[._\-\[\]()+]+/g, " ");
  const m = haystack.match(JUNK_RE);
  if (m) return `Low-quality / junk release detected ("${m[1].toUpperCase()}"). CAM, TS, SCR, samples and trailers are not accepted.`;

  if ((f.file_size || 0) < MIN_SIZE)
    return `File is too small (${fmtSize(f.file_size)}). Minimum is ${fmtSize(MIN_SIZE)} — looks like a sample/fake.`;

  if (f.kind === "video" && f.duration && f.duration < 300)
    return "Video is shorter than 5 minutes — looks like a clip/trailer.";

  return null;
}

// ───────────────────────── submissions ─────────────────────────
async function handleSubmission(env, msg) {
  const from = msg.from;
  const ban = await getJSON(env, `ban:${from.id}`, null);
  if (ban) return send(env, msg.chat.id, `🚫 You are banned from submitting.\nReason: <i>${esc(ban.reason)}</i>`);

  const user = await getUser(env, from);
  const f = extractFile(msg);

  const reject = async (reason) => {
    user.rejected++;
    await bump(env, "rejected");
    let extra = `\n\nStrikes: ${user.rejected}/${MAX_STRIKES}`;
    if (user.rejected >= MAX_STRIKES) {
      await doBan(env, from.id, "Auto-ban: too many rejected submissions", "system", user);
      extra = "\n\n🚫 You have been auto-banned for repeated invalid submissions.";
    } else {
      await putJSON(env, `user:${from.id}`, user);
    }
    return send(env, msg.chat.id, `❌ <b>Rejected</b>\n${esc(reason)}${extra}`);
  };

  if (!f) return send(env, msg.chat.id, "Send me a movie/series <b>video file</b>.");

  const err = validate(msg, f);
  if (err) return reject(err);

  if (user.today >= DAILY_LIMIT)
    return send(env, msg.chat.id, `⏳ Daily limit reached (${DAILY_LIMIT}). Try again tomorrow.`);

  const dup = await env.DB.get(`file:${f.file_unique_id}`);
  if (dup) return send(env, msg.chat.id, "♻️ This file was already submitted. Duplicate skipped.");

  const rawName = f.file_name || msg.caption || "Video";
  const info = parseInfo(rawName);
  const caption =
    `🎬 <b>${info.type}${info.tag ? " " + info.tag : ""}</b>\n` +
    `📁 <code>${esc(rawName).slice(0, 200)}</code>\n` +
    `💾 ${fmtSize(f.file_size)}` +
    (info.quality ? ` • ${info.quality.toUpperCase()}` : "") +
    (info.src ? ` • ${esc(info.src.toUpperCase())}` : "") +
    (info.year ? ` • ${info.year}` : "") +
    (f.duration ? ` • ${Math.round(f.duration / 60)} min` : "") +
    `\n\n👤 <b>Submitted by:</b> ${userLink(user)}`;

  const res = await tg(env, "copyMessage", {
    chat_id: env.CHANNEL_ID,
    from_chat_id: msg.chat.id,
    message_id: msg.message_id,
    caption,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [[
        { text: "🚫 Ban user", callback_data: `ban:${from.id}` },
        { text: "🗑 Delete", callback_data: "del" },
      ]],
    },
  });

  if (!res.ok) {
    console.log("copyMessage failed", JSON.stringify(res));
    return send(env, msg.chat.id, "⚠️ Couldn't post your file right now. Try again later.");
  }

  user.accepted++;
  user.today++;
  user.last = Date.now();
  await putJSON(env, `user:${from.id}`, user);
  await env.DB.put(`file:${f.file_unique_id}`, String(from.id));
  await bump(env, "accepted");

  return send(env, msg.chat.id, `✅ <b>Submitted!</b> Thanks.\n📊 Today: ${user.today}/${DAILY_LIMIT}`);
}

// ───────────────────────── ban logic ─────────────────────────
async function doBan(env, id, reason, by, userObj) {
  await putJSON(env, `ban:${id}`, { reason, by, at: Date.now() });
  await bump(env, "bans");
  if (userObj) await putJSON(env, `user:${id}`, userObj);
  try {
    await send(env, id, `🚫 You have been banned.\nReason: <i>${esc(reason)}</i>`);
  } catch {}
}

// ───────────────────────── commands ─────────────────────────
async function handleCommand(env, msg) {
  const [cmdRaw, ...args] = msg.text.trim().split(/\s+/);
  const cmd = cmdRaw.split("@")[0].toLowerCase();
  const chat = msg.chat.id;
  const admin = isAdmin(env, msg.from.id);

  if (cmd === "/start" || cmd === "/help") {
    return send(env, chat,
      "🎬 <b>Movie / Series Submission Bot</b>\n\n" +
      "Send me a movie or series video file and I'll post it to the channel.\n\n" +
      "<b>Rules</b>\n" +
      `• Video files only (${[...VIDEO_EXT].join(", ")})\n` +
      "• No CAM / TS / SCR / sample / trailer files\n" +
      `• Min size ${fmtSize(MIN_SIZE)}, max ${DAILY_LIMIT} files/day\n` +
      "• Fake or spam files = ban\n" +
      "• Tip: keep the original release filename"
    );
  }

  if (cmd === "/mystats") {
    const u = await getUser(env, msg.from);
    return send(env, chat, `📊 Accepted: ${u.accepted}\n❌ Rejected: ${u.rejected}\n📅 Today: ${u.today}/${DAILY_LIMIT}`);
  }

  if (!admin) return;

  if (cmd === "/admin") {
    return send(env, chat,
      "<b>Admin commands</b>\n" +
      "/ban &lt;id&gt; [reason]\n/unban &lt;id&gt;\n/banlist\n/user &lt;id&gt;\n/stats\n/broadcast &lt;text&gt;");
  }

  if (cmd === "/ban") {
    const id = args[0];
    if (!/^\d+$/.test(id || "")) return send(env, chat, "Usage: /ban &lt;user_id&gt; [reason]");
    if (isAdmin(env, id)) return send(env, chat, "Can't ban an admin.");
    const reason = args.slice(1).join(" ") || "Violation of rules";
    await doBan(env, id, reason, msg.from.id);
    return send(env, chat, `🚫 Banned <code>${id}</code>\nReason: ${esc(reason)}`);
  }

  if (cmd === "/unban") {
    const id = args[0];
    if (!/^\d+$/.test(id || "")) return send(env, chat, "Usage: /unban &lt;user_id&gt;");
    await env.DB.delete(`ban:${id}`);
    const u = await getJSON(env, `user:${id}`, null);
    if (u) { u.rejected = 0; await putJSON(env, `user:${id}`, u); }
    try { await send(env, id, "✅ You have been unbanned."); } catch {}
    return send(env, chat, `✅ Unbanned <code>${id}</code>`);
  }

  if (cmd === "/banlist") {
    const list = await env.DB.list({ prefix: "ban:", limit: 50 });
    if (!list.keys.length) return send(env, chat, "No banned users.");
    const rows = [];
    for (const k of list.keys) {
      const b = await env.DB.get(k.name, "json");
      rows.push(`• <code>${k.name.slice(4)}</code> — ${esc(b?.reason || "")}`);
    }
    return send(env, chat, `🚫 <b>Banned (${rows.length})</b>\n${rows.join("\n")}`);
  }

  if (cmd === "/user") {
    const id = args[0];
    const u = await getJSON(env, `user:${id}`, null);
    if (!u) return send(env, chat, "User not found.");
    const b = await getJSON(env, `ban:${id}`, null);
    return send(env, chat,
      `👤 ${userLink(u)}\n✅ ${u.accepted} accepted • ❌ ${u.rejected} rejected\n` +
      `📅 Today: ${u.today}\n${b ? `🚫 Banned: ${esc(b.reason)}` : "Status: active"}`);
  }

  if (cmd === "/stats") {
    const s = await getJSON(env, "stats", { accepted: 0, rejected: 0, bans: 0 });
    return send(env, chat, `📈 <b>Stats</b>\n✅ Accepted: ${s.accepted}\n❌ Rejected: ${s.rejected}\n🚫 Bans: ${s.bans}`);
  }

  if (cmd === "/broadcast") {
    const text = args.join(" ");
    if (!text) return send(env, chat, "Usage: /broadcast &lt;text&gt;");
    let sent = 0, cursor;
    do {
      const l = await env.DB.list({ prefix: "user:", cursor, limit: 100 });
      for (const k of l.keys) {
        const r = await send(env, k.name.slice(5), text);
        if (r.ok) sent++;
      }
      cursor = l.list_complete ? undefined : l.cursor;
    } while (cursor);
    return send(env, chat, `📣 Sent to ${sent} users.`);
  }
}

// ───────────────────────── callbacks (channel buttons) ─────────────────────────
async function handleCallback(env, cq) {
  if (!isAdmin(env, cq.from.id))
    return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Admins only.", show_alert: true });

  const [action, id] = cq.data.split(":");
  const m = cq.message;

  if (action === "ban") {
    if (isAdmin(env, id))
      return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Can't ban an admin." });
    await doBan(env, id, "Banned by admin (bad/fake submission)", cq.from.id);
    await tg(env, "editMessageReplyMarkup", {
      chat_id: m.chat.id, message_id: m.message_id,
      reply_markup: { inline_keyboard: [[
        { text: "✅ Unban", callback_data: `unban:${id}` },
        { text: "🗑 Delete", callback_data: "del" },
      ]] },
    });
    return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: `Banned ${id}` });
  }

  if (action === "unban") {
    await env.DB.delete(`ban:${id}`);
    await tg(env, "editMessageReplyMarkup", {
      chat_id: m.chat.id, message_id: m.message_id,
      reply_markup: { inline_keyboard: [[
        { text: "🚫 Ban user", callback_data: `ban:${id}` },
        { text: "🗑 Delete", callback_data: "del" },
      ]] },
    });
    return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: `Unbanned ${id}` });
  }

  if (action === "del") {
    await tg(env, "deleteMessage", { chat_id: m.chat.id, message_id: m.message_id });
    return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Deleted" });
  }
}

// ───────────────────────── router ─────────────────────────
async function handleUpdate(env, update) {
  try {
    if (update.callback_query) return await handleCallback(env, update.callback_query);
    const msg = update.message;
    if (!msg || msg.chat.type !== "private" || !msg.from) return;

    if (msg.text && msg.text.startsWith("/")) return await handleCommand(env, msg);
    if (msg.video || msg.document) return await handleSubmission(env, msg);
    if (msg.photo || msg.audio || msg.voice || msg.sticker || msg.animation || msg.video_note)
      return await send(env, msg.chat.id, "❌ Only movie/series video files are accepted.");
  } catch (e) {
    console.log("error", e && e.stack ? e.stack : e);
  }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    // One-time webhook setup: https://<worker>/setup?key=<WEBHOOK_SECRET>
    if (url.pathname === "/setup") {
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      const r = await tg(env, "setWebhook", {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      return Response.json(r);
    }

    if (url.pathname === "/webhook" && req.method === "POST") {
      if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
        return new Response("forbidden", { status: 403 });
      const update = await req.json();
      ctx.waitUntil(handleUpdate(env, update));
      return new Response("ok");
    }

    return new Response("Submission bot running.");
  },
};
