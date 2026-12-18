require("dotenv").config();

const express = require("express");
const axios = require("axios");
const {
  Client,
  GatewayIntentBits
} = require("discord.js");

/*
==========================
CONFIG
==========================
*/

const OWNER_ID = process.env.OWNER_ID || "1101862076839886971";
const CONTROL_TIMEOUT = Number(process.env.CONTROL_TIMEOUT) || 60000;
const BOOTLOADER_KEY = process.env.BOOTLOADER_KEY || "";

// Extra/future bots: BOTS_JSON={"newbot":"https://newbot.onrender.com"}
function parseExtraBots() {
  const out = {};
  if (!process.env.BOTS_JSON) return out;

  try {
    const parsed = JSON.parse(process.env.BOTS_JSON);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [name, url] of Object.entries(parsed)) {
        if (typeof url === "string" && /^https?:\/\//.test(url)) {
          out[name] = url;
        }
      }
    }
  } catch (err) {
    console.error("⚠️ BOTS_JSON is not valid JSON:", err.message);
  }

  return out;
}

// Render service URLs — override with MOBBY_URL / SKYCORD_URL if a service is renamed.
const SERVICES = {
  mobby: process.env.MOBBY_URL || "https://mobby.onrender.com",
  skycord: process.env.SKYCORD_URL || "https://skycord.onrender.com",
  ...parseExtraBots()
};

// Accept either env name so Render config doesn't have to guess.
const BOT_TOKEN = process.env.TOKEN || process.env.MOBBYBOOTLOADER_TOKEN;

if (!BOOTLOADER_KEY) {
  console.warn("⚠️ BOOTLOADER_KEY is not set — bots will reject every control call (401).");
}

if (!BOT_TOKEN) {
  console.error("❌ Missing Discord token (set TOKEN or MOBBYBOOTLOADER_TOKEN).");
}

/*
==========================
DISCORD BOT
==========================
*/

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

/*
==========================
EXPRESS (Render health + heartbeat)
==========================
*/

const app = express();
app.use(express.json());

const heartbeats = new Map(); // botId -> last heartbeat

app.get("/", (req, res) => {
  res.json({
    status: "Bootloader online",
    services: Object.keys(SERVICES)
  });
});

// Bots report in here (heartbeat)
app.post("/heartbeat", (req, res) => {
  const auth = req.headers.authorization;

  if (!BOOTLOADER_KEY || auth !== `Bearer ${BOOTLOADER_KEY}`) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const { id, ...data } = req.body || {};
  if (!id || typeof id !== "string") {
    return res.status(400).json({ ok: false, error: "Missing id" });
  }

  heartbeats.set(id, { id, ...data, lastSeen: Date.now() });
  return res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`HTTP running on ${PORT}`);
});

/*
==========================
HELPER: SEND COMMAND
==========================
*/

async function sendToAll(command, enabled, extra = {}) {
  return Promise.all(
    Object.entries(SERVICES).map(async ([name, url]) => {
      const endpoint = `${url.replace(/\/+$/, "")}/control`;

      try {
        const res = await axios.post(
          endpoint,
          { command, enabled, ...extra },
          {
            timeout: CONTROL_TIMEOUT,
            headers: {
              authorization: `Bearer ${BOOTLOADER_KEY}`
            },
            validateStatus: () => true
          }
        );

        const ok = res.status >= 200 && res.status < 300;

        if (ok) {
          console.log(`✔ ${name} → ${command}`);
          return { name, ok, status: res.status, data: res.data };
        }

        console.log(`✖ ${name} → ${command} failed (HTTP ${res.status})`, res.data);
        return { name, ok: false, status: res.status, data: res.data };
      } catch (err) {
        console.log(`✖ ${name} → ${command} failed`, err.message);
        return { name, ok: false, error: err.message };
      }
    })
  );
}

function summarize(results) {
  const failed = results.filter(r => !r.ok);
  if (failed.length === 0) return "";
  return "\n⚠️ Failed: " + failed.map(r => `${r.name} (${r.status || r.error})`).join(", ");
}

/*
==========================
COMMAND HANDLER
==========================
*/

client.on("messageCreate", async (message) => {
  if (message.author.bot) return;
  if (!message.content.startsWith("mb.")) return;

  if (message.author.id !== OWNER_ID) return;

  const args = message.content.slice(3).trim().split(/ +/);
  const cmd = args.shift()?.toLowerCase();

  switch (cmd) {

    case "help":
      return message.reply(
`**Mobby Bootloader**
mb.help
mb.status
mb.bots
mb.prefix <prefix>
mb.startservices
mb.stopservices
mb.mt on/off`
      );

    case "bots":
      return message.reply(
        Object.entries(SERVICES)
          .map(([name, url]) => `• **${name}** — ${url}`)
          .join("\n") || "No bots configured."
      );

    case "status": {
      const results = await sendToAll("status", true);

      const lines = results.map(r => {
        if (!r.ok) return `❌ **${r.name}** — ${r.status || r.error}`;

        const s = r.data?.state || {};
        const flag = s.servicesStopped
          ? "🔴 DND"
          : s.maintenance
            ? "🚧 Maintenance"
            : "🟢 Online";
        const prefix = s.prefix ? ` • prefix \`${s.prefix}\`` : "";
        const end = s.maintenance && s.maintenanceEndsAt
          ? ` • ends <t:${Math.floor(s.maintenanceEndsAt / 1000)}:R>`
          : "";

        return `${flag} **${r.name}**${prefix}${end}`;
      });

      // Bots reporting heartbeats that aren't in the control list
      for (const [id, hb] of heartbeats) {
        if (SERVICES[id]) continue;
        lines.push(`📡 **${hb.name || id}** — ${hb.status || "unknown"} (heartbeat)`);
      }

      return message.reply(lines.join("\n") || "No bots online.");
    }

    case "prefix": {
      const prefix = args[0];
      if (!prefix || prefix.length > 5) {
        return message.reply("Usage: `mb.prefix <prefix>` (1-5 characters)");
      }

      const results = await sendToAll("setprefix", false, { value: prefix });
      return message.reply(`🔤 Prefix set to \`${prefix}\`` + summarize(results));
    }

    /*
    ==========================
    START ALL
    ==========================
    */
    case "startservices": {
      const results = await sendToAll("startservices", false);
      return message.reply("🟢 All bots ONLINE" + summarize(results));
    }

    /*
    ==========================
    STOP ALL (DND)
    ==========================
    */
    case "stopservices": {
      const results = await sendToAll("stopservices", true);
      return message.reply("🔴 All bots DND" + summarize(results));
    }

    /*
    ==========================
    MAINTENANCE MODE
    ==========================
    */
    case "mt": {
      const mode = args[0]?.toLowerCase();

      if (mode === "on") {
        const results = await sendToAll("maintenance", true);
        return message.reply("🚧 Maintenance ON" + summarize(results));
      }

      if (mode === "off") {
        const results = await sendToAll("maintenance", false);
        return message.reply("🟢 Maintenance OFF" + summarize(results));
      }

      return message.reply("Usage: mb.mt on/off");
    }

    default:
      return message.reply("Unknown command. Try mb.help");
  }
});

/*
==========================
READY (FIXED)
==========================
*/

client.once("ready", () => {
  console.log(`Bootloader logged in as ${client.user.tag}`);
});

/*
==========================
LOGIN
==========================
*/

client.login(BOT_TOKEN);
