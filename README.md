# Lakdi

A fast three-card game where the lowest hand wins. Play online with friends using a six-letter room code, or practise against the computer.

- **Online:** https://lakdi.onrender.com (the server also serves the game page)
- **GitHub Pages:** https://manty98.github.io/Lakdi/ (connects to the Render server for online games)

Playing against the computer runs entirely in the browser, so it works even when the server is asleep or offline.

## Rules

- 1 standard deck per 6 players (2–6 players: 1 deck, 7–12: 2 decks, 13–18: 3 decks). Everyone is dealt 3 cards and one card starts the discard pile.
- Card values: A = 1, 2–10 = face value, J = 11, Q = 12, K = 13.
- **Your turn:** first discard one card, or two or three cards of the same rank (no sequences). Then draw exactly one card, from the closed deck or the previous discard (the top of the discard pile). The cards you just threw can't be drawn back.
- **On the table:** three lanes, Your discard, Previous discard (with the cards underneath shown small) and Closed deck. Tap a lane to act on it.
- **Lakdi:** call it at the start of your turn (before discarding) or right after drawing; after drawing you have 10 seconds to call it or end your turn. Not allowed on your first turn of a round.
- **Cut window:** when Lakdi is called, everyone else sees the caller's hand and has 10 seconds to press Cut or Pass. The window closes early once everyone has answered. Computer players and disconnected players answer for themselves.
- **Nobody cuts:** the caller scores 0 and everyone else adds their hand total.
- **Cut:** anyone with an equal or lower total can cut. The first of them after the caller (in turn order) scores 0, the caller gets a flat 50 points, and everyone else adds their total.
- **Wrong cut:** cutting with a higher total than the caller costs a flat 50 points. Not cutting when you could have just means you add your hand total.
- **Reshuffle:** when the stock runs out, the discard pile except its top card is shuffled into a new stock.
- **Timer:** 30 or 45 seconds per turn. On timeout the highest card is discarded and a card is drawn from the stock.
- The game ends when someone reaches 200 or 300 points. Lowest score wins.

## Run it locally

```bash
cd server
npm install
npm start            # http://localhost:3000
npm test             # rule tests, 1,500 simulated games, live socket tests
```

Open http://localhost:3000 in two browser windows (or a normal and a private window) to try a room with yourself.

## Deploy

**Render (game server + page):** Web Service with Root Directory `server`, Build Command `npm install`, Start Command `npm start`. Render sets `PORT`. Check it with `/health`.

**GitHub Pages (optional):** serve the repository root. `index.html` redirects to `client/`, and pages on `*.github.io` connect to `https://lakdi.onrender.com` for online games. To use a different server, change `LAKDI_DEFAULT_SERVER` near the bottom of `client/index.html`, or open the page with `?server=https://your-server`.

Free Render instances sleep when idle. The first visit can take up to a minute while the server wakes; the page shows this and connects automatically.

## Project layout

```
client/
  index.html        game page (home, lobby, table, results)
  lakdi-engine.js   rules, scoring, computer players; shared by browser and server
server/
  server.js         Express + Socket.IO, serves ../client
  rooms.js          room codes, tokens, lobby, reconnects, spectators
  test/             engine tests, simulations, socket integration tests
index.html          redirect to client/ for GitHub Pages
```

The server is authoritative: every move is validated by `lakdi-engine.js` on the server, and each player only ever receives their own hand.

## Online API

HTTP

| Request | Response |
| --- | --- |
| `POST /rooms` `{ name }` | `{ roomCode, hostToken, playerId }` |
| `POST /rooms/:code/join` `{ name, spectate? }` | `{ roomCode, playerToken, playerId, spectator }` |
| `GET /health` | `OK` |

Socket.IO events from the client (each replies with `{ ok: true }` or `{ ok: false, error }`):
`create_room {name}`, `join_room {code, name, spectate?}`, `resume {token}`, `leave_room`, `update_settings {maxPlayers, endThreshold, turnSeconds, allowSpectators}`, `add_bot {level}`, `remove_player {playerId}`, `take_seat`, `watch`, `start_game`, `discard {cardIds}`, `draw {source: "stock" | "discard"}`, `call_lakdi`, `respond_cut {cut: true | false}`, `end_turn`, `ready_next`, `back_to_lobby`.

From the server: `room_state` (a snapshot personalised for each player), `player_joined`, `player_left`, `start_game`, `showdown_result`, `removed`, `error`.

Reconnecting: the page keeps its token for the browser tab and sends `resume` after a refresh or a dropped connection. Joining again with the same name also gets a dropped player their seat back. A player who leaves mid-game is replaced by a computer player; if everyone at the table disconnects, the game pauses.
