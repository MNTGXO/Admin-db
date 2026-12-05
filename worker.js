/**
 * Movie/Series Submission Bot — Cloudflare Workers + KV (lean version)
 *
 * Env vars / secrets:
 *   BOT_TOKEN       (secret)  Telegram bot token
 *   WEBHOOK_SECRET  (secret)  any random string
 *   ADMIN_IDS       (var)     comma separated, e.g. "1892771262"
 *   CHANNEL_ID      (var)     default channel, e.g. "-1002097504396"
 *   KV binding:     DB
 *   Queue binding:  QUEUE (producer + consumer, see wrangler.toml)
 *
 * KV keys (only these):
 *   ban:<userId>     = reason
 *   ch:<userId>      = channel id the user linked
 *   chan:<channelId> = owner user id (reverse lookup for channel posts)
 */

const VIDEO_EXT = new Set([
  "mkv", "mp4", "avi", "webm", "mov", "m4v", "mpg", "mpeg", "wmv", "flv", "3gp", "divx",
]);

const JUNK_RE =
  /\b(cam|camrip|cam rip|hdcam|hqcam|hd cam|hq cam|ts|hdts|hd ts|telesync|tele sync|telecine|hdtc|hd tc|tc|scr|screener|dvdscr|dvd scr|predvd|pre dvd|workprint|r5|sample|trailer|teaser|promo|clip)\b/i;

const MIN_SIZE = 30 * 1024 * 1024; // < 30 MB = sample / fake
const SEND_GAP_MS = 3000; // pace posts to the channel (~20/min = Telegram's limit per chat)

// ───────────────────────── helpers ─────────────────────────
const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function fmtSize(b = 0) {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (b >= 1024 && i < 3) { b /= 1024; i++; }
  return `${b.toFixed(i ? 2 : 0)} ${u[i]}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// retry=true: short flood waits (<=10s) are waited out once automatically
async function tg(env, method, body, retry = true) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((x) => x.json());
  const wait = r.parameters && r.parameters.retry_after;
  if (retry && r.error_code === 429 && wait <= 10) {
    await sleep(wait * 1000 + 500);
    return tg(env, method, body, false);
  }
  return r;
}

const send = (env, chat_id, text, extra = {}) =>
  tg(env, "sendMessage", { chat_id, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });

const isAdmin = (env, id) =>
  String(env.ADMIN_IDS || "").split(",").map((s) => s.trim()).includes(String(id));

const userLink = (u) =>
  `<a href="tg://user?id=${u.id}">${esc([u.first_name, u.last_name].filter(Boolean).join(" ") || "User")}</a>` +
  (u.username ? ` (@${esc(u.username)})` : "") + ` • <code>${u.id}</code>`;

// ───────────────────────── file analysis ─────────────────────────
function parseInfo(rawName) {
  const clean = rawName.replace(/\.[^.]+$/, "").replace(/[._\-\[\]()+]+/g, " ");
  const ep = clean.match(/\bS(\d{1,2})\s?E(\d{1,3})\b/i);
  const season = !ep && clean.match(/\bS(\d{1,2})\b|\bSeason\s?(\d{1,2})\b/i);
  return {
    type: ep || season ? "Series" : "Movie",
    tag: ep ? `S${ep[1].padStart(2, "0")}E${ep[2].padStart(2, "0")}` : "",
    quality: (clean.match(/\b(2160p|1440p|1080p|720p|576p|480p|360p|4k)\b/i) || [])[1],
    year: (clean.match(/\b(19|20)\d{2}\b/) || [])[0],
    src: (clean.match(/\b(web ?dl|webrip|bluray|brrip|bdrip|hdrip|hdtv|dvdrip|amzn|nf|hotstar)\b/i) || [])[1],
  };
}

function validate(msg, f) {
  const name = f.file_name || "";
  const mime = (f.mime_type || "").toLowerCase();

  if (f.kind === "document") {
    const ext = (name.split(".").pop() || "").toLowerCase();
    if (!name.includes(".") || !VIDEO_EXT.has(ext))
      return `Unsupported file type${name.includes(".") && ext ? ` (.${ext})` : ""}. Only video files are accepted.`;
  } else if (!mime.startsWith("video/")) {
    return "That doesn't look like a video file.";
  }

  const hay = `${name} ${msg.caption || ""}`.replace(/\.[^.]+$/, "").replace(/[._\-\[\]()+]+/g, " ");
  const m = hay.match(JUNK_RE);
  if (m) return `Junk release detected ("${m[1].toUpperCase()}"). CAM/TS/SCR/sample/trailer files are not accepted.`;

  if ((f.file_size || 0) < MIN_SIZE) return `File too small (${fmtSize(f.file_size)}). Looks like a sample/fake.`;
  if (f.kind === "video" && f.duration && f.duration < 300) return "Video is shorter than 5 minutes.";
  return null;
}

// ───────────────────────── submission ─────────────────────────
// Works for both: a user's private message, and a post in a user's linked channel.
async function submit(env, msg) {
  const fromChannel = msg.chat.type === "channel";
  let ownerId;
  let source = "";

  if (fromChannel) {
    if (String(msg.chat.id) === String(env.CHANNEL_ID)) return;
    ownerId = await env.DB.get(`chan:${msg.chat.id}`);
    if (!ownerId) return; // channel not linked -> ignore
    source =
      `\n📢 <b>Channel:</b> ${esc(msg.chat.title || "")}` +
      (msg.chat.username ? ` (@${esc(msg.chat.username)})` : "");
  } else {
    ownerId = String(msg.from.id);
  }

  // channel posts: skip silently; private chat: tell the user why
  const reply = (text) => (fromChannel ? null : send(env, msg.chat.id, text));

  const ban = await env.DB.get(`ban:${ownerId}`);
  if (ban) return reply(`🚫 You are banned.\nReason: <i>${esc(ban)}</i>`);

  const f = msg.video ? { ...msg.video, kind: "video" } : { ...msg.document, kind: "document" };
  const err = validate(msg, f);
  if (err) return reply(`❌ ${esc(err)}`);

  const rawName = f.file_name || msg.caption || "Video";
  const i = parseInfo(rawName);
  const who = fromChannel
    ? `<a href="tg://user?id=${ownerId}">Owner</a> • <code>${ownerId}</code>`
    : userLink(msg.from);

  const caption =
    `🎬 <b>${i.type}${i.tag ? " " + i.tag : ""}</b>\n` +
    `📁 <code>${esc(rawName).slice(0, 200)}</code>\n` +
    `💾 ${fmtSize(f.file_size)}` +
    (i.quality ? ` • ${i.quality.toUpperCase()}` : "") +
    (i.src ? ` • ${esc(i.src.toUpperCase())}` : "") +
    (i.year ? ` • ${i.year}` : "") +
    (f.duration ? ` • ${Math.round(f.duration / 60)} min` : "") +
    source +
    `\n\n👤 <b>Submitted by:</b> ${who}`;

  // Hand off to the queue: it paces sends and retries on rate limits, so nothing is lost.
  await env.QUEUE.send({
    req: {
      chat_id: env.CHANNEL_ID,
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      caption,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[
          { text: "🚫 Ban user", callback_data: `ban:${ownerId}` },
          { text: "🗑 Delete", callback_data: "del" },
        ]],
      },
    },
    notify: fromChannel ? null : msg.chat.id, // only PM submitters hear about failures
    admin: !fromChannel && isAdmin(env, msg.from.id),
  });
}

// ───────────────────────── user channel link ─────────────────────────
async function setChannel(env, msg, arg) {
  const chat = msg.chat.id;
  if (!arg)
    return send(env, chat,
      "Usage: /setchannel @channelusername  or  /setchannel -100123…\n" +
      "First add this bot as an <b>admin</b> in your channel. Then any movie/series file you post there is sent to the main channel automatically.");

  const info = await tg(env, "getChat", { chat_id: arg });
  if (!info.ok) return send(env, chat, "❌ Channel not found. Add the bot as admin there first, then try again.");
  if (info.result.type !== "channel") return send(env, chat, "❌ That's not a channel.");

  const cid = String(info.result.id);
  const botId = env.BOT_TOKEN.split(":")[0];
  const [me, you] = await Promise.all([
    tg(env, "getChatMember", { chat_id: cid, user_id: botId }),
    tg(env, "getChatMember", { chat_id: cid, user_id: msg.from.id }),
  ]);
  if (!me.ok || me.result.status !== "administrator")
    return send(env, chat, "❌ Add the bot as an <b>admin</b> in that channel first.");
  if (!you.ok || !["creator", "administrator"].includes(you.result.status))
    return send(env, chat, "❌ You must be an admin of that channel.");

  const uid = String(msg.from.id);
  const owner = await env.DB.get(`chan:${cid}`);
  if (owner && owner !== uid) return send(env, chat, "❌ This channel is already linked to another user.");

  const old = await env.DB.get(`ch:${uid}`);
  if (old && old !== cid) await env.DB.delete(`chan:${old}`);
  await Promise.all([env.DB.put(`ch:${uid}`, cid), env.DB.put(`chan:${cid}`, uid)]);

  return send(env, chat, `✅ Linked <b>${esc(info.result.title || arg)}</b>.\nFiles you post there will be sent to the main channel.`);
}

// ───────────────────────── bans ─────────────────────────
async function doBan(env, id, reason) {
  await env.DB.put(`ban:${id}`, reason);
  await send(env, id, `🚫 You have been banned.\nReason: <i>${esc(reason)}</i>`);
}

// ───────────────────────── commands ─────────────────────────
async function handleCommand(env, msg) {
  const [raw, ...args] = msg.text.trim().split(/\s+/);
  const cmd = raw.split("@")[0].toLowerCase();
  const chat = msg.chat.id;

  if (cmd === "/start" || cmd === "/help")
    return send(env, chat,
      "🎬 <b>Movie / Series Submission Bot</b>\n\n" +
      "Send me a movie or series video file here and I'll post it to the channel.\n\n" +
      "<b>Rules</b>\n" +
      `• Video files only (${[...VIDEO_EXT].join(", ")})\n` +
      "• No CAM / TS / SCR / sample / trailer files\n" +
      `• Min size ${fmtSize(MIN_SIZE)}\n` +
      "• Fake or spam files = ban\n\n" +
      "<b>Or use your own channel</b>\n" +
      "Add this bot as admin in your channel, then:\n" +
      "/setchannel @channel — link it (files you post there are sent automatically)\n" +
      "/mychannel — show linked channel\n" +
      "/removechannel — unlink");

  if (cmd === "/setchannel") return setChannel(env, msg, args[0]);

  if (cmd === "/mychannel") {
    const id = await env.DB.get(`ch:${msg.from.id}`);
    return send(env, chat, id ? `📢 Linked channel: <code>${id}</code>` : "No channel linked.");
  }

  if (cmd === "/removechannel") {
    const cid = await env.DB.get(`ch:${msg.from.id}`);
    if (cid) await Promise.all([env.DB.delete(`ch:${msg.from.id}`), env.DB.delete(`chan:${cid}`)]);
    return send(env, chat, "✅ Channel unlinked.");
  }

  if (!isAdmin(env, msg.from.id)) return;

  if (cmd === "/admin")
    return send(env, chat, "<b>Admin commands</b>\n/ban &lt;id&gt; [reason]\n/unban &lt;id&gt;\n/banlist");

  if (cmd === "/ban") {
    const id = args[0];
    if (!/^\d+$/.test(id || "")) return send(env, chat, "Usage: /ban &lt;user_id&gt; [reason]");
    if (isAdmin(env, id)) return send(env, chat, "Can't ban an admin.");
    const reason = args.slice(1).join(" ") || "Violation of rules";
    await doBan(env, id, reason);
    return send(env, chat, `🚫 Banned <code>${id}</code>`);
  }

  if (cmd === "/unban") {
    const id = args[0];
    if (!/^\d+$/.test(id || "")) return send(env, chat, "Usage: /unban &lt;user_id&gt;");
    await env.DB.delete(`ban:${id}`);
    return send(env, chat, `✅ Unbanned <code>${id}</code>`);
  }

  if (cmd === "/banlist") {
    const list = await env.DB.list({ prefix: "ban:", limit: 50 });
    if (!list.keys.length) return send(env, chat, "No banned users.");
    const rows = await Promise.all(
      list.keys.map(async (k) => `• <code>${k.name.slice(4)}</code> — ${esc((await env.DB.get(k.name)) || "")}`)
    );
    return send(env, chat, `🚫 <b>Banned (${rows.length})</b>\n${rows.join("\n")}`);
  }
}

// ───────────────────────── channel button callbacks ─────────────────────────
async function handleCallback(env, cq) {
  const answer = (text, alert = false) =>
    tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text, show_alert: alert });

  if (!isAdmin(env, cq.from.id)) return answer("Admins only.", true);

  const [action, id] = cq.data.split(":");
  const m = cq.message;
  const markup = (banned) => ({
    inline_keyboard: [[
      banned
        ? { text: "✅ Unban", callback_data: `unban:${id}` }
        : { text: "🚫 Ban user", callback_data: `ban:${id}` },
      { text: "🗑 Delete", callback_data: "del" },
    ]],
  });

  if (action === "ban") {
    if (isAdmin(env, id)) return answer("Can't ban an admin.");
    await doBan(env, id, "Banned by admin (bad/fake submission)");
    await tg(env, "editMessageReplyMarkup", { chat_id: m.chat.id, message_id: m.message_id, reply_markup: markup(true) });
    return answer(`Banned ${id}`);
  }
  if (action === "unban") {
    await env.DB.delete(`ban:${id}`);
    await tg(env, "editMessageReplyMarkup", { chat_id: m.chat.id, message_id: m.message_id, reply_markup: markup(false) });
    return answer(`Unbanned ${id}`);
  }
  if (action === "del") {
    await tg(env, "deleteMessage", { chat_id: m.chat.id, message_id: m.message_id });
    return answer("Deleted");
  }
}

// ───────────────────────── queue consumer ─────────────────────────
async function processQueue(batch, env) {
  let wait = 0; // set when Telegram rate-limits us; the rest of the batch is retried later
  for (const m of batch.messages) {
    if (wait) { m.retry({ delaySeconds: wait }); continue; }

    const { req, notify, admin } = m.body;
    let res;
    try {
      res = await tg(env, "copyMessage", req, false);
    } catch {
      res = { ok: false, error_code: 500 };
    }

    if (res.ok) { m.ack(); await sleep(SEND_GAP_MS); continue; }

    if (res.error_code === 429) {
      wait = ((res.parameters && res.parameters.retry_after) || 5) + 1;
      m.retry({ delaySeconds: wait });
      continue;
    }
    if (res.error_code >= 500) { m.retry({ delaySeconds: 10 }); continue; }

    // permanent error (e.g. bot not admin in the channel): drop it, tell the PM submitter
    console.log("copyMessage failed", JSON.stringify(res));
    m.ack();
    if (notify)
      await send(env, notify,
        `⚠️ ${admin ? `Post failed: ${esc(res.description)}` : "Couldn't post your file. Try again later."}`);
  }
}

// ───────────────────────── router ─────────────────────────
async function handleUpdate(env, update) {
  try {
    if (update.callback_query) return await handleCallback(env, update.callback_query);
    if (update.channel_post) {
      const p = update.channel_post;
      if (p.video || p.document) return await submit(env, p);
      return;
    }
    const msg = update.message;
    if (!msg || msg.chat.type !== "private" || !msg.from) return;

    if (msg.text && msg.text.startsWith("/")) return await handleCommand(env, msg);
    if (msg.video || msg.document) return await submit(env, msg);
    if (!msg.text) return await send(env, msg.chat.id, "❌ Only movie/series video files are accepted.");
  } catch (e) {
    console.log("error", e && e.stack ? e.stack : e);
  }
}

export default {
  async queue(batch, env) {
    await processQueue(batch, env);
  },

  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    if (url.pathname === "/setup") {
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      return Response.json(
        await tg(env, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "callback_query", "channel_post"],
          drop_pending_updates: true,
        })
      );
    }

    if (url.pathname === "/webhook" && req.method === "POST") {
      if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
        return new Response("forbidden", { status: 403 });
      ctx.waitUntil(handleUpdate(env, await req.json()));
      return new Response("ok");
    }

    return new Response("Submission bot running.");
  },
};
