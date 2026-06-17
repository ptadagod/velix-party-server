// Velix watch-party relay server.
// Handles: rooms (join codes), member list, ready-check, synchronized start,
// playback sync (play/pause/seek), and text chat. Relays small JSON messages
// only — it never touches video. Deploy to Railway/Render/Fly (Node 18+).

import http from "http";
import { Server } from "socket.io";

const PORT = process.env.PORT || 3000;

// In-memory room store. Rooms vanish when empty (fine for watch parties).
// rooms[code] = {
//   hostId, mediaType, mediaId, title, season, episode,
//   members: Map<socketId, { name, ready }>,
//   started: bool
// }
const rooms = new Map();

// Simple HTTP server so the host platform's health check passes.
const httpServer = http.createServer((req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Velix party server OK");
  } else {
    res.writeHead(404);
    res.end();
  }
});

const io = new Server(httpServer, {
  cors: { origin: "*" }, // app + optional phone web client connect from anywhere
});

function genCode() {
  // 5-char A–Z/2–9 code (no ambiguous 0/O/1/I). e.g. "VLX7K"
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c = "";
  for (let i = 0; i < 5; i++) c += chars[Math.floor(Math.random() * chars.length)];
  return c;
}

function roomState(code) {
  const r = rooms.get(code);
  if (!r) return null;
  return {
    code,
    hostId: r.hostId,
    mediaType: r.mediaType,
    mediaId: r.mediaId,
    title: r.title,
    season: r.season,
    episode: r.episode,
    embedUrls: r.embedUrls || [],
    started: r.started,
    members: [...r.members.entries()].map(([id, m]) => ({
      id,
      name: m.name,
      avatar: m.avatar,
      ready: m.ready,
      isHost: id === r.hostId,
    })),
  };
}

function broadcastRoom(code) {
  const state = roomState(code);
  if (state) io.to(code).emit("room_update", state);
}

function allReady(r) {
  if (r.members.size === 0) return false;
  for (const m of r.members.values()) if (!m.ready) return false;
  return true;
}

io.on("connection", (socket) => {
  let joinedCode = null;

  // Host creates a room for a specific title.
  socket.on("create_room", (payload, cb) => {
    const { name, avatar, mediaType, mediaId, title, season, episode, embedUrls } = payload || {};
    let code = genCode();
    while (rooms.has(code)) code = genCode();

    rooms.set(code, {
      hostId: socket.id,
      mediaType: mediaType ?? "movie",
      mediaId: mediaId ?? 0,
      title: title ?? "",
      season: season ?? 1,
      episode: episode ?? 1,
      embedUrls: Array.isArray(embedUrls) ? embedUrls : [],
      members: new Map([[socket.id, { name: name || "Host", avatar: avatar || "", ready: false }]]),
      started: false,
    });

    socket.join(code);
    joinedCode = code;
    if (typeof cb === "function") cb({ ok: true, code });
    broadcastRoom(code);
  });

  // A friend joins an existing room by code.
  socket.on("join_room", (payload, cb) => {
    const { code, name, avatar } = payload || {};
    const r = rooms.get((code || "").toUpperCase());
    if (!r) {
      if (typeof cb === "function") cb({ ok: false, error: "Room not found" });
      return;
    }
    if (r.started) {
      if (typeof cb === "function") cb({ ok: false, error: "Party already started" });
      return;
    }
    const upper = (code || "").toUpperCase();
    r.members.set(socket.id, { name: name || "Guest", avatar: avatar || "", ready: false });
    socket.join(upper);
    joinedCode = upper;
    if (typeof cb === "function") cb({ ok: true, state: roomState(upper) });
    broadcastRoom(upper);
  });

  // A member toggles their ready state (only meaningful before start).
  // Clients should only send ready:true once their stream is actually loaded.
  socket.on("set_ready", ({ ready } = {}) => {
    if (!joinedCode) return;
    const r = rooms.get(joinedCode);
    if (!r || r.started) return;
    const m = r.members.get(socket.id);
    if (!m) return;
    m.ready = !!ready;
    broadcastRoom(joinedCode);

    // When everyone is ready, fire a synchronized countdown start.
    if (allReady(r)) {
      r.started = true;
      // startAt = a shared wall-clock moment 3s out. Clients schedule play()
      // for this timestamp (using their server-time offset) so all start together.
      const startAt = Date.now() + 3000;
      io.to(joinedCode).emit("start_countdown", { startAt, seconds: 3 });
    }
  });

  // Host playback controls — relayed to everyone for live sync.
  socket.on("sync", (event) => {
    if (!joinedCode) return;
    const r = rooms.get(joinedCode);
    if (!r) return;
    if (socket.id !== r.hostId) return; // only host drives sync
    // event = { action: "play"|"pause"|"seek", position: seconds, at: Date.now() }
    socket.to(joinedCode).emit("sync", event);
  });

  // Periodic host position ping for drift correction.
  socket.on("host_position", (event) => {
    if (!joinedCode) return;
    const r = rooms.get(joinedCode);
    if (!r || socket.id !== r.hostId) return;
    socket.to(joinedCode).emit("host_position", event);
  });

  // Text chat — fan out to the whole room.
  socket.on("chat", ({ text } = {}) => {
    if (!joinedCode || !text) return;
    const r = rooms.get(joinedCode);
    if (!r) return;
    const m = r.members.get(socket.id);
    io.to(joinedCode).emit("chat", {
      name: m?.name || "?",
      avatar: m?.avatar || "",
      text: String(text).slice(0, 500),
      at: Date.now(),
    });
  });

  // Typing indicator — broadcast to others in the room (not back to sender).
  socket.on("typing", ({ typing } = {}) => {
    if (!joinedCode) return;
    const r = rooms.get(joinedCode);
    if (!r) return;
    const m = r.members.get(socket.id);
    socket.to(joinedCode).emit("typing", {
      id: socket.id,
      name: m?.name || "?",
      avatar: m?.avatar || "",
      typing: !!typing,
    });
  });

  // Time-sync helper: client sends its clock, we echo server time so the client
  // can compute the offset (for aligning the countdown + drift correction).
  socket.on("time_sync", (clientTime, cb) => {
    if (typeof cb === "function") cb({ serverTime: Date.now(), clientTime });
  });

  socket.on("leave_room", () => handleLeave());
  socket.on("disconnect", () => handleLeave());

  function handleLeave() {
    if (!joinedCode) return;
    const r = rooms.get(joinedCode);
    if (!r) return;
    r.members.delete(socket.id);

    if (r.members.size === 0) {
      rooms.delete(joinedCode); // empty room — clean up
    } else {
      // If the host left, promote the next member so the party can continue.
      if (socket.id === r.hostId) {
        r.hostId = r.members.keys().next().value;
        io.to(joinedCode).emit("host_changed", { hostId: r.hostId });
      }
      broadcastRoom(joinedCode);
    }
    joinedCode = null;
  }
});

httpServer.listen(PORT, () => {
  console.log(`Velix party server listening on ${PORT}`);
});
