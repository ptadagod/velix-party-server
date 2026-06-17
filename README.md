# Velix Watch-Party Server

Tiny WebSocket relay for Velix watch parties. Handles rooms, ready-check,
synchronized start, playback sync, and chat. It relays small JSON messages
only — no video ever passes through it.

## Run locally

```bash
npm install
npm start
# listening on http://localhost:3000  (health check at /)
```

## Deploy to Railway

1. Push this folder to a GitHub repo (or use `railway up` with the CLI).
1. In Railway: New Project → Deploy from repo (or `railway init` then `railway up`).
1. Railway auto-detects Node, runs `npm install` + `npm start`.
1. Under the service’s **Settings → Networking → Generate Domain** to get a public URL.
1. Your WebSocket URL is that domain with `wss://`, e.g.
   `wss://velix-party-production.up.railway.app`
1. Put that URL in the Velix app (PartyConfig.SERVER_URL).

No env vars needed — it uses `process.env.PORT` (Railway sets this automatically)
and falls back to 3000 locally.

## Events (for the app side)

Client → server:

- `create_room` {name, mediaType, mediaId, title, season, episode} → cb {ok, code}
- `join_room` {code, name} → cb {ok, state} | {ok:false, error}
- `set_ready` {ready}
- `sync` {action:“play”|“pause”|“seek”, position, at}   (host only)
- `host_position` {position, at}                          (host only)
- `chat` {text}
- `time_sync` clientTime → cb {serverTime, clientTime}
- `leave_room`

Server → client:

- `room_update` {code, hostId, title, members:[{id,name,ready,isHost}], started, …}
- `start_countdown` {startAt, seconds}   ← fires when everyone is ready
- `sync` {action, position, at}
- `host_position` {position, at}
- `chat` {name, text, at}
- `host_changed` {hostId}

```

```