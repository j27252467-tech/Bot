"use strict";

const mineflayer = require("mineflayer");
const { Movements, pathfinder, goals } = require("mineflayer-pathfinder");
const { GoalBlock } = goals;
const express = require("express");
const http = require("http");
const https = require("https");

// Optional logger fallback so this runs even if logger.js is minimal or missing
let addLog;
let getLogs;
try {
  const logger = require("./logger");
  addLog = typeof logger.addLog === "function" ? logger.addLog : console.log;
  getLogs = typeof logger.getLogs === "function" ? logger.getLogs : () => logBuffer;
} catch (_) {
  addLog = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    logBuffer.push(line);
    if (logBuffer.length > 300) logBuffer.shift();
  };
  getLogs = () => logBuffer;
}

const logBuffer = [];
const config = require("./settings.json");

// ============================================================
// EXPRESS SERVER (Railway / Render / UptimeRobot healthcheck)
// ============================================================
const app = express();
app.use(express.json());
const PORT = Number(process.env.PORT) || 5000;

let bot = null;
let botRunning = true;
let isReconnecting = false;
let reconnectTimer = null;
let connectTimeoutTimer = null;
let activeIntervals = [];
let lastDiscordSend = 0;

const state = {
  connected: false,
  spawnedAt: null,
  startTime: Date.now(),
  reconnectAttempts: 0,
  lastKick: null,
  wasThrottled: false,
};

function clearAllIntervals() {
  activeIntervals.forEach((id) => clearInterval(id));
  activeIntervals = [];
}

function addInterval(fn, ms) {
  const id = setInterval(fn, ms);
  activeIntervals.push(id);
  return id;
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (connectTimeoutTimer) {
    clearTimeout(connectTimeoutTimer);
    connectTimeoutTimer = null;
  }
}

app.get("/", (req, res) => {
  res.json({
    name: config.name || "Minecraft AFK Bot",
    status: state.connected ? "connected" : "disconnected",
    uptimeSeconds: Math.floor((Date.now() - state.startTime) / 1000),
    connectedSeconds: state.spawnedAt
      ? Math.floor((Date.now() - state.spawnedAt) / 1000)
      : 0,
    reconnectAttempts: state.reconnectAttempts,
    lastKick: state.lastKick,
    coords: bot && bot.entity ? bot.entity.position : null,
    heapMB: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2)),
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: state.connected ? "connected" : "disconnected",
    uptime: Math.floor((Date.now() - state.startTime) / 1000),
    coords: bot && bot.entity ? bot.entity.position : null,
    reconnectAttempts: state.reconnectAttempts,
  });
});

app.get("/ping", (req, res) => res.send("pong"));

app.get("/logs", (req, res) => {
  res.type("text/plain").send(getLogs().join("\n"));
});

app.post("/start", (req, res) => {
  if (botRunning) return res.json({ success: false, msg: "Already running" });
  botRunning = true;
  createBot();
  res.json({ success: true });
});

app.post("/stop", (req, res) => {
  botRunning = false;
  isReconnecting = false;
  clearTimers();
  clearAllIntervals();
  destroyBot();
  state.connected = false;
  res.json({ success: true });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  addLog(`[Server] Listening on 0.0.0.0:${server.address().port}`);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    const nextPort = Number(PORT) + 1;
    addLog(`[Server] Port ${PORT} busy, trying ${nextPort}`);
    server.listen(nextPort, "0.0.0.0");
  } else {
    addLog(`[Server] Error: ${err.message}`);
  }
});

// ============================================================
// DISCORD WEBHOOK (Optional)
// ============================================================
function sendDiscord(content, color = 0x3b82f6) {
  if (
    !config.discord ||
    !config.discord.enabled ||
    !config.discord.webhookUrl ||
    config.discord.webhookUrl.includes("YOUR_DISCORD")
  ) {
    return;
  }

  const now = Date.now();
  if (now - lastDiscordSend < 5000) return;
  lastDiscordSend = now;

  try {
    const u = new URL(config.discord.webhookUrl);
    const transport = u.protocol === "http:" ? http : https;
    const payload = JSON.stringify({
      username: config.name || "AFK Bot",
      embeds: [{ description: content, color, timestamp: new Date().toISOString() }],
    });

    const req = transport.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "http:" ? 80 : 443),
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload, "utf8"),
        },
      },
      () => {},
    );
    req.on("error", (e) => addLog(`[Discord] Error: ${e.message}`));
    req.write(payload);
    req.end();
  } catch (e) {
    addLog(`[Discord] Invalid webhook URL: ${e.message}`);
  }
}

// ============================================================
// BOT LIFECYCLE & PAPER 26.3 / 1.21.11 TICK_END SYNC
// ============================================================
function destroyBot() {
  if (!bot) return;
  try {
    bot.removeAllListeners();
    bot.end();
  } catch (_) {}
  bot = null;
}

function getReconnectDelay() {
  if (state.wasThrottled) {
    state.wasThrottled = false;
    return 65000 + Math.floor(Math.random() * 15000);
  }
  const base = (config.utils && config.utils["auto-reconnect-delay"]) || 5000;
  const max = (config.utils && config.utils["max-reconnect-delay"]) || 60000;
  const exp = Math.min(base * Math.pow(2, state.reconnectAttempts), max);
  return exp + Math.floor(Math.random() * 2000);
}

function scheduleReconnect() {
  clearTimers();
  if (!botRunning || isReconnecting) return;

  isReconnecting = true;
  state.reconnectAttempts++;
  const delay = getReconnectDelay();
  addLog(
    `[Bot] Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt #${state.reconnectAttempts})`,
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    isReconnecting = false;
    createBot();
  }, delay);
}

function sendTickEnd(client) {
  if (!client || typeof client.write !== "function") return;
  try {
    client.write("tick_end", {});
  } catch (_) {}
}

function createBot() {
  if (!botRunning || isReconnecting) return;

  clearAllIntervals();
  destroyBot();

  const host = config.server.ip;
  const port = Number(config.server.port) || 25565;
  const configuredVersion =
    config.server.version && String(config.server.version).trim() !== ""
      ? String(config.server.version).trim()
      : false;

  addLog(`[Bot] Connecting to ${host}:${port} (version: ${configuredVersion || "auto"})`);

  try {
    bot = mineflayer.createBot({
      host,
      port,
      username: config["bot-account"].username,
      password: config["bot-account"].password || undefined,
      auth: config["bot-account"].type || "offline",
      version: configuredVersion,
      hideErrors: false,
      checkTimeoutInterval: 600000,
    });
  } catch (err) {
    addLog(`[Bot] createBot failed: ${err.message}`);
    scheduleReconnect();
    return;
  }

  // Intercept every movement/look/flying packet and immediately pair it with tick_end.
  // Paper 26.3 disconnects with "Invalid move player packet received" if a second position
  // packet arrives in the same tick without client_tick_end (tick_end) resetting the flag.
  let loggedPackets = 0;
  if (bot._client && typeof bot._client.write === "function") {
    const rawWrite = bot._client.write.bind(bot._client);
    bot._client.write = (name, params) => {
      rawWrite(name, params);

      const isMovePacket =
        name === "position" ||
        name === "position_look" ||
        name === "look" ||
        name === "flying" ||
        name === "vehicle_move" ||
        name.includes("position") ||
        name.includes("look") ||
        name.includes("flying") ||
        name.includes("move");

      if (isMovePacket) {
        if (loggedPackets < 15) {
          loggedPackets++;
          addLog(`[Packet] #${loggedPackets} ${name} -> tick_end`);
        }
        try {
          rawWrite("tick_end", {});
        } catch (_) {}
      }
    };
  }

  bot.loadPlugin(pathfinder);

  clearTimers();
  connectTimeoutTimer = setTimeout(() => {
    if (!state.connected) {
      addLog("[Bot] Spawn timeout (120s) - resetting connection");
      destroyBot();
      scheduleReconnect();
    }
  }, 120000);

  let spawned = false;

  bot.once("spawn", () => {
    if (spawned) return;
    spawned = true;

    clearTimers();
    state.connected = true;
    state.spawnedAt = Date.now();
    state.reconnectAttempts = 0;
    isReconnecting = false;

    addLog(`[Bot] Spawned on ${host}:${port} as ${bot.username} (protocol ${bot.version})`);
    sendTickEnd(bot._client);

    if (config.discord?.events?.connect) {
      sendDiscord(`Connected to \`${host}:${port}\` as **${bot.username}**`, 0x22c55e);
    }

    // Keep tick_end synchronized on every client physics tick
    bot.on("physicsTick", () => {
      if (bot && state.connected) {
        sendTickEnd(bot._client);
      }
    });

    // Wait 4 seconds after spawn before starting optional anti-AFK / movement modules
    // so initial chunk/teleport synchronization settles first.
    setTimeout(() => {
      if (!bot || !state.connected) return;
      startModules(bot);
    }, 4000);
  });

  bot.on("kicked", (reason) => {
    const text = typeof reason === "object" ? JSON.stringify(reason) : String(reason);
    state.lastKick = text;
    state.connected = false;
    clearAllIntervals();
    addLog(`[Bot] Kicked: ${text}`);

    const lower = text.toLowerCase();
    if (lower.includes("throttl") || lower.includes("too fast") || lower.includes("wait")) {
      state.wasThrottled = true;
    }

    if (config.discord?.events?.disconnect) {
      sendDiscord(`Kicked: \`${text}\``, 0xef4444);
    }
  });

  bot.on("end", (reason) => {
    const aliveSec = state.spawnedAt
      ? ((Date.now() - state.spawnedAt) / 1000).toFixed(1)
      : "0.0";
    addLog(`[Bot] Disconnected after ${aliveSec}s (${reason || "socketClosed"})`);
    state.connected = false;
    state.spawnedAt = null;
    spawned = false;
    clearAllIntervals();
    scheduleReconnect();
  });

  bot.on("error", (err) => {
    addLog(`[Bot] Socket/Protocol Error: ${err.message}`);
  });
}

// ============================================================
// SAFE ANTI-AFK & OPTIONAL MODULES (Starts 4s after spawn)
// ============================================================
function startModules(bot) {
  addLog("[Modules] Starting post-spawn modules...");

  // 1. Auto-Auth (/register or /login)
  if (config.utils?.["auto-auth"]?.enabled) {
    const pw = config.utils["auto-auth"].password;
    let authed = false;

    bot.on("messagestr", (msg) => {
      if (authed || !bot || !state.connected) return;
      const lower = msg.toLowerCase();
      if (lower.includes("/register")) {
        authed = true;
        bot.chat(`/register ${pw} ${pw}`);
        addLog("[Auth] Sent /register");
      } else if (lower.includes("/login")) {
        authed = true;
        bot.chat(`/login ${pw}`);
        addLog("[Auth] Sent /login");
      }
    });
  }

  // 2. Low-risk Anti-AFK (arm swing + hotbar slot switch, no forced walking)
  if (config.utils?.["anti-afk"]?.enabled) {
    addInterval(() => {
      if (!bot || !state.connected) return;
      try {
        bot.swingArm();
      } catch (_) {}
    }, 25000);

    addInterval(() => {
      if (!bot || !state.connected) return;
      try {
        bot.setQuickBarSlot(Math.floor(Math.random() * 9));
      } catch (_) {}
    }, 45000);
  }

  // 3. Optional Movement (only runs if explicitly enabled in settings.json)
  if (config.movement?.enabled) {
    if (config.movement["look-around"]?.enabled) {
      const interval = config.movement["look-around"].interval || 30000;
      addInterval(() => {
        if (!bot || !state.connected) return;
        try {
          const yaw = (Math.random() - 0.5) * Math.PI * 2;
          const pitch = (Math.random() - 0.5) * 0.6;
          bot.look(yaw, pitch, false);
        } catch (_) {}
      }, interval);
    }

    if (config.movement["random-jump"]?.enabled) {
      const interval = config.movement["random-jump"].interval || 45000;
      addInterval(() => {
        if (!bot || !state.connected || typeof bot.setControlState !== "function") return;
        try {
          bot.setControlState("jump", true);
          setTimeout(() => {
            if (bot && typeof bot.setControlState === "function") {
              bot.setControlState("jump", false);
            }
          }, 250);
        } catch (_) {}
      }, interval);
    }

    if (config.movement["circle-walk"]?.enabled) {
      const mcData = require("minecraft-data")(bot.version);
      const moves = new Movements(bot, mcData);
      moves.allowFreeMotion = false;
      moves.canDig = false;
      const radius = config.movement["circle-walk"].radius || 2;
      const speed = config.movement["circle-walk"].speed || 5000;
      let angle = 0;

      addInterval(() => {
        if (!bot || !state.connected || !bot.entity) return;
        try {
          const x = Math.floor(bot.entity.position.x + Math.cos(angle) * radius);
          const y = Math.floor(bot.entity.position.y);
          const z = Math.floor(bot.entity.position.z + Math.sin(angle) * radius);
          bot.pathfinder.setMovements(moves);
          bot.pathfinder.setGoal(new GoalBlock(x, y, z));
          angle += Math.PI / 4;
        } catch (_) {}
      }, speed);
    }
  }

  // 4. Optional Chat Messages
  if (config.utils?.["chat-messages"]?.enabled) {
    const msgs = config.utils["chat-messages"].messages || [];
    if (msgs.length > 0 && config.utils["chat-messages"].repeat) {
      let idx = 0;
      const delay = (config.utils["chat-messages"]["repeat-delay"] || 120) * 1000;
      addInterval(() => {
        if (bot && state.connected) {
          bot.chat(msgs[idx]);
          idx = (idx + 1) % msgs.length;
        }
      }, delay);
    }
  }

  addLog("[Modules] Post-spawn modules active.");
}

// ============================================================
// PROCESS SAFETY & GRACEFUL SHUTDOWN
// ============================================================
setInterval(() => {
  const mb = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2);
  addLog(`[Memory] Heap: ${mb} MB`);
}, 300000);

process.on("uncaughtException", (err) => {
  addLog(`[FATAL] Uncaught Exception: ${err.message}`);
  clearAllIntervals();
  state.connected = false;
  isReconnecting = false;
  if (botRunning) scheduleReconnect();
});

process.on("unhandledRejection", (reason) => {
  addLog(`[FATAL] Unhandled Rejection: ${reason}`);
});

function shutdown(signal) {
  addLog(`[System] ${signal} received - shutting down`);
  botRunning = false;
  clearTimers();
  clearAllIntervals();
  destroyBot();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

addLog("=== Clean Mineflayer AFK Bot (Paper 26.3 / 1.21.11) Starting ===");
createBot();
