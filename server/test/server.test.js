'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: ioc } = require('socket.io-client');
const L = require('../../client/lakdi-engine.js');
const { createServer } = require('../server.js');

let srv;
let url;
const clients = [];

test.before(async () => {
  srv = createServer({ gameOptions: { botDelay: { think: 15, act: 15, decide: 15 } } });
  await new Promise((r) => srv.server.listen(0, r));
  url = `http://127.0.0.1:${srv.server.address().port}`;
});
test.after(async () => {
  for (const c of clients) c.close();
  srv.io.close();
  await new Promise((r) => srv.server.close(r));
});

function connect() {
  const s = ioc(url, { transports: ['websocket'], reconnection: false, forceNew: true });
  s.states = [];
  s.events = [];
  s.on('room_state', (st) => s.states.push(st));
  for (const ev of ['player_joined', 'player_left', 'showdown_result', 'start_game', 'removed'])
    s.on(ev, (d) => s.events.push({ ev, d }));
  clients.push(s);
  return new Promise((resolve, reject) => {
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}
const req = (s, event, data = {}) => new Promise((resolve) => s.emit(event, data, resolve));
const last = (s) => s.states[s.states.length - 1];
function waitFor(s, pred, ms = 4000, what = 'condition') {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    (function poll() {
      const st = last(s);
      if (st && pred(st)) return resolve(st);
      if (Date.now() - t0 > ms) return reject(new Error('timeout waiting for ' + what));
      setTimeout(poll, 10);
    })();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitEvent(s, ev, ms = 2000) {
  const t0 = Date.now();
  while (!s.events.some((e) => e.ev === ev)) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for event ' + ev);
    await sleep(10);
  }
}

test('health check and HTTP room endpoints', async () => {
  const h = await fetch(url + '/health');
  assert.equal(await h.text(), 'OK');
  const r = await fetch(url + '/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Http Host' }),
  });
  assert.equal(r.status, 201);
  const created = await r.json();
  assert.match(created.roomCode, /^[A-Z2-9]{6}$/);
  assert.ok(created.hostToken.length > 20);
  const j = await fetch(`${url}/rooms/${created.roomCode.toLowerCase()}/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Http Guest' }),
  });
  const joined = await j.json();
  assert.ok(joined.playerToken);
  const bad = await fetch(`${url}/rooms/NOPE99/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'X' }),
  });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /not found/);
  // A socket can pick up the HTTP-created seat with its token.
  const s = await connect();
  const res = await req(s, 'resume', { token: created.hostToken });
  assert.equal(res.ok, true);
  const st = await waitFor(s, (x) => x.seats.length === 2, 2000, 'lobby state');
  assert.equal(st.you.isHost, true);
  const page = await fetch(url + '/');
  assert.match(await page.text(), /<title>Lakdi/);
  const eng = await fetch(url + '/lakdi-engine.js');
  assert.equal(eng.status, 200);
  const sio = await fetch(url + '/socket.io/socket.io.js');
  assert.equal(sio.status, 200);
});

test('create, join by code, and a full online round between two browsers', async () => {
  const a = await connect();
  const b = await connect();
  const created = await req(a, 'create_room', { name: 'Hemanth' });
  assert.equal(created.ok, true);
  const code = created.code;

  assert.match((await req(b, 'join_room', { code: 'ZZZZZZ', name: 'Priya' })).error, /not found/);
  assert.match((await req(b, 'join_room', { code, name: '  ' })).error, /name/);
  const dup = await connect();
  assert.match((await req(dup, 'join_room', { code, name: 'hemanth' })).error, /already in this room/);

  const joined = await req(b, 'join_room', { code: code.toLowerCase(), name: 'Priya' });
  assert.equal(joined.ok, true);
  await waitFor(a, (s) => s.seats.length === 2, 2000, 'two seats');
  await waitEvent(a, 'player_joined');
  assert.ok(a.events.some((e) => e.ev === 'player_joined' && e.d.name === 'Priya'));
  const bLobby = await waitFor(b, (s) => s.seats.length === 2);
  assert.equal(bLobby.you.isHost, false);
  assert.equal(bLobby.phase, 'lobby');

  assert.match((await req(b, 'start_game')).error, /Only the host/);
  assert.match((await req(a, 'update_settings', { endThreshold: 250 })).error, /200 or 300/);
  assert.equal((await req(a, 'update_settings', { endThreshold: 300, turnSeconds: 45 })).ok, true);
  await waitFor(b, (s) => s.settings.endThreshold === 300 && s.settings.turnSeconds === 45);

  assert.equal((await req(a, 'start_game')).ok, true);
  const sa = await waitFor(a, (s) => s.phase === 'game' && s.game && s.game.phase === 'playing', 2000, 'game');
  const sb = await waitFor(b, (s) => s.phase === 'game' && s.game && s.game.phase === 'playing');
  assert.equal(sa.game.hand.length, 3);
  assert.equal(sb.game.hand.length, 3);
  assert.equal(sa.game.endThreshold, 300);
  // Hands are private.
  const aIds = sa.game.hand.map((c) => c.id);
  assert.ok(!aIds.some((id) => JSON.stringify(sb).includes(`"${id}"`) && sb.game.discardTop?.id !== id));

  const byId = { [created.playerId]: a, [joined.playerId]: b };
  // Wrong player acting is rejected.
  const turnId = sa.game.turn.playerId;
  const other = turnId === created.playerId ? b : a;
  assert.match((await req(other, 'discard', { cardIds: [last(other).game.hand[0].id] })).error, /not your turn/);

  // Play turns until someone can call Lakdi, then call it.
  let showdown = null;
  for (let i = 0; i < 12 && !showdown; i++) {
    const st = last(a);
    const pid = st.game.turn.playerId;
    const s = byId[pid];
    const me = last(s).game;
    if (me.turn.canCallLakdi && i >= 2) {
      assert.equal((await req(s, 'call_lakdi')).ok, true);
      const otherSock = s === a ? b : a;
      const cutView = await waitFor(otherSock, (x) => x.game.phase === 'cutting', 2000, 'cut window');
      assert.equal(cutView.game.cutting.callerHand.length, me.hand.length, 'caller hand is shown to the others');
      assert.match((await req(s, 'respond_cut', { cut: true })).error, /You called Lakdi/);
      const shouldCut = cutView.game.handTotal <= cutView.game.cutting.callerTotal;
      assert.equal((await req(otherSock, 'respond_cut', { cut: shouldCut })).ok, true);
      showdown = await waitFor(a, (x) => x.game.phase === 'showdown' || x.game.phase === 'gameover', 2000, 'showdown');
      assert.equal(showdown.game.showdown.cut, shouldCut);
      break;
    }
    const before = last(a).game.log.length ? last(a).game.log[last(a).game.log.length - 1].seq : 0;
    const hi = me.hand.reduce((m, c) => (L.cardValue(c.rank) > L.cardValue(m.rank) ? c : m), me.hand[0]);
    assert.equal((await req(s, 'discard', { cardIds: [hi.id] })).ok, true);
    assert.match((await req(s, 'discard', { cardIds: [last(s).game.hand[0].id] })).error, /already discarded/);
    assert.equal((await req(s, 'draw', { source: 'stock' })).ok, true);
    const after = await waitFor(s, (x) => x.game.log.at(-1).seq > before + 1, 2000, 'draw logged');
    if (after.game.turn && after.game.turn.playerId === pid && after.game.turn.step === 'after_draw') {
      assert.equal((await req(s, 'end_turn')).ok, true);
    }
    await waitFor(a, (x) => x.game.turn && x.game.turn.playerId !== pid, 2000, 'turn passes');
  }
  assert.ok(showdown, 'someone called Lakdi');
  assert.ok(showdown.game.showdown.rows.every((r) => r.hand.length >= 1), 'all hands revealed at showdown');
  await waitEvent(a, 'showdown_result');
  await waitEvent(b, 'showdown_result');
  const scoresAfter = showdown.game.players.map((p) => p.score);
  assert.ok(scoresAfter.some((x) => x > 0));

  await req(a, 'ready_next');
  await sleep(50);
  assert.equal(last(a).game.phase, 'showdown', 'waits for the other player');
  await req(b, 'ready_next');
  const r2 = await waitFor(a, (x) => x.game.round === 2 && x.game.phase === 'playing', 2000, 'round 2');
  assert.deepEqual(r2.game.players.map((p) => p.score), scoresAfter);

  /* ----- disconnect and rejoin with the token ----- */
  b.close();
  await waitFor(a, (x) => x.seats.find((p) => p.id === joined.playerId).connected === false, 2000, 'b offline');
  assert.equal(last(a).game.paused, false, 'still one human connected, no pause');
  const b2 = await connect();
  const resumed = await req(b2, 'resume', { token: joined.token });
  assert.equal(resumed.ok, true);
  const back = await waitFor(b2, (x) => x.phase === 'game', 2000, 'b back in game');
  assert.equal(back.game.hand.length > 0, true);
  await waitFor(a, (x) => x.seats.find((p) => p.id === joined.playerId).connected === true, 2000, 'b online');
  assert.match((await req(b2, 'resume', { token: 'not-a-token' })).error, /ended/);

  /* ----- someone joining mid-game watches ----- */
  const c = await connect();
  const spec = await req(c, 'join_room', { code, name: 'Watcher' });
  assert.equal(spec.ok, true);
  assert.equal(spec.spectator, true);
  const cs = await waitFor(c, (x) => x.phase === 'game', 2000, 'spectator view');
  assert.equal(cs.you.isSpectator, true);
  assert.equal(cs.game.hand, null);
  assert.match((await req(c, 'draw', { source: 'stock' })).error, /Spectators/);

  /* ----- leaving mid-game hands the seat to a computer player ----- */
  const turnNow = last(a).game.turn.playerId;
  const leaveRes = await req(b2, 'leave_room');
  assert.equal(leaveRes.ok, true);
  await waitFor(a, (x) => x.seats.find((p) => p.id === joined.playerId).isBot === true, 2000, 'seat is a bot');
  // The computer plays Priya's turns.
  if (turnNow === created.playerId) {
    const me = last(a).game;
    await req(a, 'discard', { cardIds: [me.hand[0].id] });
    await req(a, 'draw', { source: 'stock' });
    if (last(a).game.turn && last(a).game.turn.step === 'after_draw') await req(a, 'end_turn');
  }
  await waitFor(a, (x) => x.game.turn && x.game.turn.playerId === created.playerId, 3000, 'bot finished its turn');
  assert.ok(last(a).game.log.some((l) => l.playerId === joined.playerId && /drew|took/.test(l.text)));

  /* ----- host ends the game and returns to the lobby ----- */
  assert.equal((await req(a, 'back_to_lobby')).ok, true);
  await waitFor(a, (x) => x.phase === 'lobby', 2000, 'lobby');
  assert.equal(last(a).seats.length, 2);
});

test('lobby: computer players, limits, removing players, spectators', async () => {
  const a = await connect();
  const { code } = await req(a, 'create_room', { name: 'Host' });
  assert.equal((await req(a, 'add_bot', { level: 'hard' })).ok, true);
  let st = await waitFor(a, (x) => x.seats.length === 2);
  const bot = st.seats.find((p) => p.isBot);
  assert.equal(bot.level, 'hard');
  assert.match((await req(a, 'update_settings', { maxPlayers: 1 })).error, /between 2 and 18/);
  assert.equal((await req(a, 'update_settings', { maxPlayers: 2 })).ok, true);
  assert.match((await req(a, 'add_bot', {})).error, /full/);

  const b = await connect();
  const jb = await req(b, 'join_room', { code, name: 'Late' });
  assert.equal(jb.spectator, true, 'room full -> joins as spectator');
  assert.match((await req(b, 'take_seat')).error, /taken/);
  assert.equal((await req(a, 'remove_player', { playerId: bot.id })).ok, true);
  assert.equal((await req(b, 'take_seat')).ok, true);
  st = await waitFor(a, (x) => x.seats.length === 2 && x.seats.some((p) => p.name === 'Late'));

  assert.equal((await req(a, 'remove_player', { playerId: jb.playerId })).ok, true);
  await waitEvent(b, 'removed');

  assert.equal((await req(a, 'update_settings', { allowSpectators: false })).ok, true);
  const c = await connect();
  assert.equal((await req(c, 'join_room', { code, name: 'Third' })).ok, true);
  const d = await connect();
  assert.match((await req(d, 'join_room', { code, name: 'Fourth' })).error, /full/);

  // Solo host plus computers can play an online room.
  const solo = await connect();
  await req(solo, 'create_room', { name: 'Solo' });
  assert.match((await req(solo, 'start_game')).error, /at least 2/);
  await req(solo, 'add_bot', { level: 'easy' });
  await req(solo, 'add_bot', { level: 'medium' });
  assert.equal((await req(solo, 'start_game')).ok, true);
  const g = await waitFor(solo, (x) => x.phase === 'game' && x.game.phase === 'playing', 2000);
  assert.equal(g.game.players.length, 3);
});

test('everyone dropping pauses the game; coming back resumes it', async () => {
  const a = await connect();
  const created = await req(a, 'create_room', { name: 'Pauser' });
  await req(a, 'add_bot', { level: 'easy' });
  await req(a, 'start_game');
  await waitFor(a, (x) => x.phase === 'game');
  a.close();
  await sleep(80);
  const room = srv.rooms.get(created.code);
  assert.equal(room.game.paused, true);
  const a2 = await connect();
  await req(a2, 'resume', { token: created.token });
  const st = await waitFor(a2, (x) => x.phase === 'game' && x.game.paused === false, 2000, 'resumed');
  assert.equal(st.game.paused, false);
});
