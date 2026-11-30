'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../../client/lakdi-engine.js');
const { mulberry32, makeClock, c } = require('./helpers');

function humans(n) {
  return Array.from({ length: n }, (_, i) => ({ id: 'p' + (i + 1), name: 'P' + (i + 1) }));
}
function newGame(players, extra = {}) {
  const clock = makeClock();
  const g = new L.Game({
    players,
    rng: mulberry32(7),
    now: clock.now,
    scheduler: clock.scheduler.bind(clock),
    botDelay: { think: 10, act: 10, decide: 10 },
    ...extra,
  });
  return { g, clock };
}

test('card values and totals', () => {
  assert.equal(L.cardValue('A'), 1);
  assert.equal(L.cardValue('10'), 10);
  assert.equal(L.cardValue('J'), 11);
  assert.equal(L.cardValue('Q'), 12);
  assert.equal(L.cardValue('K'), 13);
  assert.equal(L.handTotal([c('A', 'S'), c('K', 'H'), c('7', 'D')]), 21);
});

test('one deck per six players (or fraction)', () => {
  const expect = { 2: 1, 6: 1, 7: 2, 12: 2, 13: 3, 18: 3 };
  for (const [n, d] of Object.entries(expect)) {
    assert.equal(L.decksFor(Number(n)), d);
    const { g } = newGame(humans(Number(n)), { turnSeconds: 0 });
    g.startRound();
    assert.equal(g._cardCount(), 52 * d, `card count for ${n} players`);
    assert.equal(new Set([...g.stock, ...g.pile, ...g.players.flatMap((p) => p.hand)].map((x) => x.id)).size, 52 * d);
    for (const p of g.players) assert.equal(p.hand.length, 3);
    assert.equal(g.pile.length, 1);
  }
});

test('discard validation: 1 card or 2-3 of the same rank, no sequences', () => {
  const hand = [c('7', 'S'), c('7', 'H'), c('8', 'D')];
  assert.equal(L.validateDiscard(hand, ['0-7S']), null);
  assert.equal(L.validateDiscard(hand, ['0-7S', '0-7H']), null);
  assert.match(L.validateDiscard(hand, ['0-7S', '0-8D']), /same rank/);
  assert.match(L.validateDiscard(hand, []), /at least one/);
  assert.match(L.validateDiscard(hand, ['0-KS']), /not in your hand/);
  assert.match(L.validateDiscard(hand, ['0-7S', '0-7S']), /once/);
  const four = [c('9', 'S'), c('9', 'H'), c('9', 'D'), c('9', 'C')];
  assert.match(L.validateDiscard(four, four.map((x) => x.id)), /at most 3/);
});

test('turn order is enforced: discard first, then exactly one draw', () => {
  const { g } = newGame(humans(2), { turnSeconds: 0 });
  g.startRound();
  const [p1, p2] = g.players;
  assert.equal(g.current.id, 'p1');
  assert.equal(g.draw('p1', 'stock').ok, false, 'cannot draw before discarding');
  assert.equal(g.discard('p2', [p2.hand[0].id]).ok, false, 'not your turn');
  const topBefore = g.pile[g.pile.length - 1];
  const thrown = p1.hand[0];
  assert.ok(g.discard('p1', [thrown.id]).ok);
  assert.equal(p1.hand.length, 2);
  // The card just thrown is not drawable: pile top is still the previous card.
  assert.equal(g.view('p1').discardTop.id, topBefore.id);
  assert.equal(g.discard('p1', [p1.hand[0].id]).ok, false, 'only one discard per turn');
  assert.ok(g.draw('p1', 'discard').ok);
  assert.equal(p1.hand.length, 3);
  assert.ok(p1.hand.some((x) => x.id === topBefore.id), 'took the old top');
  assert.equal(g.view('p1').discardTop.id, thrown.id, 'thrown card is now on top');
  assert.equal(g.current.id, 'p2', 'first turn ends automatically after the draw');
  assert.equal(g.draw('p2', 'stock').ok, false);
});

test('pairs and triples shrink the hand; hand never grows above 3', () => {
  const { g } = newGame(humans(2), { turnSeconds: 0 });
  g.startRound();
  const p1 = g.players[0];
  p1.hand = [c('9', 'S'), c('9', 'H'), c('9', 'D', 1)];
  assert.ok(g.discard('p1', p1.hand.map((x) => x.id)).ok);
  assert.equal(p1.hand.length, 0);
  assert.ok(g.draw('p1', 'stock').ok);
  assert.equal(p1.hand.length, 1);
});

test('Lakdi: not on a player\'s first turn; allowed at turn start or right after drawing', () => {
  const { g } = newGame(humans(2), { turnSeconds: 0 });
  g.startRound();
  const [p1, p2] = g.players;
  assert.match(g.callLakdi('p1').error, /second turn/);
  g.discard('p1', [p1.hand[0].id]);
  assert.equal(g.callLakdi('p1').ok, false, 'not between discard and draw');
  g.draw('p1', 'stock');
  assert.equal(g.current.id, 'p2', 'no after-draw window on the first turn');
  assert.match(g.callLakdi('p2').error, /second turn/);
  g.discard('p2', [p2.hand[0].id]);
  g.draw('p2', 'stock');
  // p1's second turn: allowed at the start
  assert.equal(g.view('p1').turn.canCallLakdi, true);
  g.discard('p1', [p1.hand[0].id]);
  assert.equal(g.view('p1').turn.canCallLakdi, false);
  g.draw('p1', 'stock');
  assert.equal(g.step, 'after_draw');
  assert.equal(g.view('p1').turn.canCallLakdi, true, 'allowed right after drawing');
  assert.ok(g.endTurn('p1').ok);
  assert.equal(g.current.id, 'p2');
  assert.equal(g.endTurn('p2').ok, false);
});

// Everyone except the caller answers the Lakdi call: true = cut, false = pass.
function answer(g, answers) {
  for (const [pid, cut] of Object.entries(answers)) assert.ok(g.respondCut(pid, cut).ok, `${pid} answers`);
}

function toSecondTurn(g) {
  // Both players take one plain turn so Lakdi becomes legal for p1.
  for (const pid of ['p1', 'p2']) {
    const p = g.byId(pid);
    g.discard(pid, [p.hand[0].id]);
    g.draw(pid, 'stock');
  }
  assert.equal(g.current.id, 'p1');
}

test('showdown without a cut: caller scores 0, others add their totals', () => {
  const { g } = newGame(humans(3), { turnSeconds: 0 });
  g.startRound();
  for (const pid of ['p1', 'p2', 'p3']) {
    g.discard(pid, [g.byId(pid).hand[0].id]);
    g.draw(pid, 'stock');
  }
  g.byId('p1').hand = [c('A', 'S'), c('2', 'S')]; // 3
  g.byId('p2').hand = [c('5', 'S'), c('K', 'S'), c('Q', 'S')]; // 30
  g.byId('p3').hand = [c('4', 'H')]; // 4
  assert.ok(g.callLakdi('p1').ok);
  assert.equal(g.phase, 'cutting');
  answer(g, { p2: false, p3: false });
  assert.equal(g.phase, 'showdown');
  const sd = g.showdownInfo;
  assert.equal(sd.cut, false);
  assert.deepEqual(g.players.map((p) => p.score), [0, 30, 4]);
});

test('cut rule: equal or lower total cuts; caller gets a flat 50, cutter 0', () => {
  const { g } = newGame(humans(3), { turnSeconds: 0 });
  g.startRound();
  for (const pid of ['p1', 'p2', 'p3']) {
    g.discard(pid, [g.byId(pid).hand[0].id]);
    g.draw(pid, 'stock');
  }
  g.byId('p1').hand = [c('2', 'S'), c('3', 'S')]; // 5
  g.byId('p2').hand = [c('5', 'H')]; // 5 -> equal cuts
  g.byId('p3').hand = [c('9', 'H')]; // 9
  g.callLakdi('p1');
  answer(g, { p2: true, p3: false });
  const sd = g.showdownInfo;
  assert.equal(sd.cut, true);
  assert.deepEqual(sd.cutterIds, ['p2']);
  assert.deepEqual(g.players.map((p) => p.score), [50, 0, 9]);
  const caller = sd.rows.find((r) => r.id === 'p1');
  assert.equal(caller.penalty, 50);
  assert.equal(caller.role, 'caller-cut');
});

test('first valid cut only: the first player after the caller with an equal or lower total cuts', () => {
  const { g } = newGame(humans(4), { turnSeconds: 0 });
  g.startRound();
  for (const pid of ['p1', 'p2', 'p3', 'p4']) {
    g.discard(pid, [g.byId(pid).hand[0].id]);
    g.draw(pid, 'stock');
  }
  g.byId('p1').hand = [c('6', 'S')]; // caller: 6
  g.byId('p2').hand = [c('9', 'H')]; // 9, cannot cut
  g.byId('p3').hand = [c('5', 'D')]; // 5, first valid cut
  g.byId('p4').hand = [c('2', 'C')]; // 2, lower, but p3 cut first
  g.callLakdi('p1');
  answer(g, { p2: false, p4: true, p3: true });
  assert.deepEqual(g.showdownInfo.cutterIds, ['p3']);
  assert.equal(g.showdownInfo.cutTotal, 5);
  assert.deepEqual(g.players.map((p) => p.score), [50, 9, 0, 2]);
  assert.equal(g.showdownInfo.rows.find((r) => r.id === 'p4').role, 'late-cut');
});

test('Lakdi right after drawing goes to showdown', () => {
  const { g } = newGame(humans(2), { turnSeconds: 0 });
  g.startRound();
  toSecondTurn(g);
  g.discard('p1', [g.byId('p1').hand[0].id]);
  g.draw('p1', 'stock');
  g.byId('p1').hand = [c('A', 'S')];
  g.byId('p2').hand = [c('K', 'S')];
  assert.ok(g.callLakdi('p1').ok);
  answer(g, { p2: false });
  assert.deepEqual(g.players.map((p) => p.score), [0, 13]);
});

test('reshuffle: empty stock is rebuilt from the discard pile, keeping the top card', () => {
  const { g } = newGame(humans(2), { turnSeconds: 0 });
  g.startRound();
  const total = g._cardCount();
  g.pile.push(...g.stock.splice(0)); // move the whole stock to the pile
  const top = g.pile[g.pile.length - 1];
  const p1 = g.players[0];
  g.discard('p1', [p1.hand[0].id]);
  assert.ok(g.view('p1').canDrawStock);
  assert.ok(g.draw('p1', 'stock').ok);
  assert.equal(g._cardCount(), total);
  // The old top was kept; p1's discard then went on top of it.
  assert.equal(g.pile.length, 2);
  assert.equal(g.pile[0].id, top.id);
  assert.ok(g.stock.length > 40);
  assert.ok(g.log.some((l) => /shuffled into a new stock/.test(l.text)));
});

test('turn timer: auto-discards the highest card and draws from the stock', () => {
  const { g, clock } = newGame(humans(2), { turnSeconds: 30 });
  g.startRound();
  const p1 = g.players[0];
  p1.hand = [c('3', 'S'), c('K', 'H'), c('5', 'D')];
  assert.equal(Math.round(g.view('p1').turn.remainingMs / 1000), 30);
  clock.advance(29_000);
  assert.equal(g.current.id, 'p1');
  clock.advance(1_000);
  assert.equal(g.current.id, 'p2');
  assert.ok(!p1.hand.some((x) => x.rank === 'K'));
  assert.equal(p1.hand.length, 3);
  assert.ok(g.log.some((l) => /timed out/.test(l.text)));
});

test('after-draw window closes by itself', () => {
  const { g, clock } = newGame(humans(2), { turnSeconds: 30 });
  g.startRound();
  toSecondTurn(g);
  g.discard('p1', [g.byId('p1').hand[0].id]);
  g.draw('p1', 'stock');
  assert.equal(g.step, 'after_draw');
  clock.advance(L.RULES.AFTER_DRAW_SECONDS * 1000);
  assert.equal(g.current.id, 'p2');
  assert.equal(g.step, 'discard');
});

test('away players are auto-played quickly; pause stops the clock', () => {
  const { g, clock } = newGame(humans(2), { turnSeconds: 30 });
  g.startRound();
  g.setAway('p1', true);
  clock.advance(L.RULES.AWAY_SECONDS * 1000);
  assert.equal(g.current.id, 'p2');
  g.pause();
  clock.advance(120_000);
  assert.equal(g.current.id, 'p2');
  g.resume();
  clock.advance(30_000);
  assert.equal(g.current.id, 'p1');
});

test('next round waits for everyone to continue (or the timer)', () => {
  const { g, clock } = newGame(humans(2), { turnSeconds: 0, nextRoundSeconds: 20 });
  g.startRound();
  toSecondTurn(g);
  g.callLakdi('p1');
  answer(g, { p2: false });
  assert.equal(g.phase, 'showdown');
  g.markReady('p1');
  assert.equal(g.phase, 'showdown');
  g.markReady('p2');
  assert.equal(g.phase, 'playing');
  assert.equal(g.round, 2);
  assert.equal(g.current.id, 'p2', 'first player rotates each round');
  toSecondTurnFrom(g, ['p2', 'p1']);
  g.callLakdi('p2');
  clock.advance(L.RULES.CUT_WINDOW_SECONDS * 1000); // nobody answers: the window closes by itself
  assert.equal(g.phase, 'showdown');
  clock.advance(20_000);
  assert.equal(g.round, 3);
});

function toSecondTurnFrom(g, order) {
  for (const pid of order) {
    g.discard(pid, [g.byId(pid).hand[0].id]);
    g.draw(pid, 'stock');
  }
}

test('game ends when someone reaches the threshold; lowest score wins', () => {
  const { g } = newGame(humans(3), { turnSeconds: 0, endThreshold: 200 });
  g.startRound();
  g.players[0].score = 150;
  g.players[1].score = 190;
  g.players[2].score = 120;
  for (const pid of ['p1', 'p2', 'p3']) {
    g.discard(pid, [g.byId(pid).hand[0].id]);
    g.draw(pid, 'stock');
  }
  g.byId('p1').hand = [c('A', 'S')];
  g.byId('p2').hand = [c('K', 'S')];
  g.byId('p3').hand = [c('9', 'S')];
  g.callLakdi('p1');
  answer(g, { p2: false, p3: false });
  assert.equal(g.phase, 'gameover');
  assert.deepEqual(g.players.map((p) => p.score), [150, 203, 129]);
  assert.deepEqual(g.winnerIds, ['p3']);
  assert.equal(g.markReady('p1').ok, false);
});

test('the pile view lists the cards underneath the top, newest first, with who threw them', () => {
  const { g } = newGame(humans(3), { turnSeconds: 0 });
  g.startRound();
  const first = g.pile[0];
  const thrown = {};
  for (const pid of ['p1', 'p2', 'p3']) {
    const card = g.byId(pid).hand[0];
    thrown[pid] = card.id;
    g.discard(pid, [card.id]);
    g.draw(pid, 'stock');
  }
  const v = g.view('p1');
  assert.equal(v.discardTop.id, thrown.p3);
  assert.deepEqual(v.pileBelow.map((c) => c.id), [thrown.p2, thrown.p1, first.id]);
  assert.deepEqual(v.pileBelow.map((c) => c.by), ['p2', 'p1', null]);
  // taking the top card exposes the next one
  g.discard('p1', [g.byId('p1').hand[0].id]);
  g.draw('p1', 'discard');
  assert.equal(g.view('p1').pileBelow[0].id, thrown.p2);
});

test('view hides other players\' hands', () => {
  const { g } = newGame(humans(3), { turnSeconds: 0 });
  g.startRound();
  const v = g.view('p2');
  assert.equal(v.hand.length, 3);
  assert.ok(v.hand.every((x) => g.byId('p2').hand.some((h) => h.id === x.id)));
  assert.ok(v.players.every((p) => !('hand' in p)));
  assert.equal(g.view(null).hand, null);
  assert.equal(JSON.stringify(v).includes(g.byId('p1').hand[0].id) && g.byId('p1').hand[0].id !== v.discardTop?.id, false);
});

test('a player replaced by a computer keeps the game moving', () => {
  const { g, clock } = newGame(humans(2), { turnSeconds: 0 });
  g.startRound();
  g.replaceWithBot('p1');
  clock.advance(1000);
  assert.notEqual(g.current.id, 'p1');
});

function cutSetup(n = 3) {
  const made = newGame(humans(n), { turnSeconds: 0 });
  const { g } = made;
  g.startRound();
  for (const p of g.players) {
    g.discard(p.id, [p.hand[0].id]);
    g.draw(p.id, 'stock');
  }
  return made;
}

test('cut window: everyone sees the caller\'s hand, but not each other\'s', () => {
  const { g } = cutSetup(3);
  g.byId('p1').hand = [c('2', 'S'), c('3', 'H')];
  const p3card = g.byId('p3').hand[0].id;
  g.callLakdi('p1');
  const v = g.view('p2');
  assert.equal(v.phase, 'cutting');
  assert.deepEqual(v.cutting.callerHand.map((x) => x.id), ['0-2S', '0-3H']);
  assert.equal(v.cutting.callerTotal, 5);
  assert.equal(v.cutting.remainingMs, L.RULES.CUT_WINDOW_SECONDS * 1000);
  assert.equal(v.cutting.yourAnswer, null);
  assert.ok(!JSON.stringify(v).includes(p3card) || v.discardTop?.id === p3card || v.pileBelow.some((x) => x.id === p3card));
  assert.equal(g.discard('p2', [g.byId('p2').hand[0].id]).ok, false, 'no playing while cutting');
});

test('cut window: answering rules', () => {
  const { g } = cutSetup(3);
  assert.match(g.respondCut('p2', true).error, /Nobody has called/);
  g.callLakdi('p1');
  assert.match(g.respondCut('p1', true).error, /You called Lakdi/);
  assert.ok(g.respondCut('p2', false).ok);
  assert.match(g.respondCut('p2', true).error, /already answered/);
  assert.equal(g.view('p2').cutting.yourAnswer, 'pass');
  assert.equal(g.view('p3').cutting.answered, 1);
  assert.equal(g.phase, 'cutting');
  assert.ok(g.respondCut('p3', false).ok);
  assert.equal(g.phase, 'showdown', 'closes as soon as everyone has answered');
});

test('wrong cut costs 50; a cut you could have made but didn\'t leaves you with your total', () => {
  const { g } = cutSetup(4);
  g.byId('p1').hand = [c('4', 'S')]; // caller: 4
  g.byId('p2').hand = [c('9', 'H')]; // cuts wrongly
  g.byId('p3').hand = [c('3', 'D')]; // could cut, passes
  g.byId('p4').hand = [c('K', 'C')]; // passes
  g.callLakdi('p1');
  answer(g, { p2: true, p3: false, p4: false });
  const sd = g.showdownInfo;
  assert.equal(sd.cut, false);
  assert.deepEqual(sd.wrongCutIds, ['p2']);
  assert.deepEqual(g.players.map((p) => p.score), [0, 50, 3, 13]);
  const role = (id) => sd.rows.find((r) => r.id === id).role;
  assert.equal(role('p2'), 'wrong-cut');
  assert.equal(role('p3'), 'missed');
  assert.equal(sd.rows.find((r) => r.id === 'p2').penalty, 50);
});

test('cut window closes after the time limit; no answer counts as a pass', () => {
  const { g, clock } = cutSetup(3);
  g.byId('p1').hand = [c('6', 'S')];
  g.byId('p2').hand = [c('2', 'H')];
  g.byId('p3').hand = [c('8', 'H')];
  g.callLakdi('p1');
  g.respondCut('p3', false);
  clock.advance(L.RULES.CUT_WINDOW_SECONDS * 1000 - 1);
  assert.equal(g.phase, 'cutting');
  clock.advance(1);
  assert.equal(g.phase, 'showdown');
  assert.deepEqual(g.players.map((p) => p.score), [0, 2, 8]);
});

test('computer players and disconnected players answer for themselves', () => {
  const { g, clock } = newGame(
    [
      { id: 'p1', name: 'P1' },
      { id: 'b1', name: 'Bot', isBot: true, level: 'hard' },
      { id: 'p3', name: 'P3', away: true },
    ],
    { turnSeconds: 0 }
  );
  g.startRound();
  // play one cycle by hand (the bot plays itself)
  g.discard('p1', [g.byId('p1').hand[0].id]);
  g.draw('p1', 'stock');
  clock.advance(100);
  g.discard('p3', [g.byId('p3').hand[0].id]);
  g.draw('p3', 'stock');
  assert.equal(g.current.id, 'p1');
  g.byId('p1').hand = [c('7', 'S')];
  g.byId('b1').hand = [c('5', 'H')]; // hard bot will cut
  g.byId('p3').hand = [c('A', 'D')]; // away: cut answered for them
  g.callLakdi('p1');
  assert.equal(g.cutState.answers.get('p3'), 'cut');
  assert.equal(g.phase, 'cutting');
  clock.advance(L.RULES.CUT_WINDOW_SECONDS * 1000);
  assert.equal(g.phase, 'showdown');
  assert.equal(g.showdownInfo.rows.find((r) => r.id === 'b1').answer, 'cut');
  assert.deepEqual(g.showdownInfo.cutterIds, ['b1'], 'the bot sits right after the caller, so it cuts first');
  assert.deepEqual(g.players.map((p) => p.score), [50, 0, 1]);
});

test('pausing during the cut window gives everyone a fresh window on resume', () => {
  const { g, clock } = cutSetup(2);
  g.callLakdi('p1');
  g.pause();
  clock.advance(60_000);
  assert.equal(g.phase, 'cutting');
  g.resume();
  assert.equal(g.view('p2').cutting.remainingMs, L.RULES.CUT_WINDOW_SECONDS * 1000);
  clock.advance(L.RULES.CUT_WINDOW_SECONDS * 1000);
  assert.equal(g.phase, 'showdown');
});

test('simulation: thousands of computer-only games keep every invariant', () => {
  const levels = ['easy', 'medium', 'hard'];
  const stats = { games: 0, rounds: 0, turns: 0, cuts: 0, maxRoundTurns: 0 };
  for (let seed = 1; seed <= 1500; seed++) {
    const rng = mulberry32(seed);
    const n = 2 + (seed % 17); // 2..18 players
    const players = Array.from({ length: n }, (_, i) => ({
      id: 'b' + i,
      name: 'Bot' + i,
      isBot: true,
      level: levels[(i + seed) % 3],
    }));
    const clock = makeClock();
    const decks = L.decksFor(n);
    let lastRoundTurns = 0;
    const g = new L.Game({
      players,
      rng,
      now: clock.now,
      scheduler: clock.scheduler.bind(clock),
      endThreshold: seed % 2 ? 200 : 300,
      botDelay: { think: 1, act: 1, decide: 1 },
      onChange(game) {
        assert.equal(game._cardCount(), 52 * decks, `seed ${seed}: card count`);
        for (const p of game.players) assert.ok(p.hand.length <= 3, `seed ${seed}: hand size`);
        lastRoundTurns = game.turnsThisRound;
      },
      onShowdown(info) {
        stats.rounds++;
        stats.turns += lastRoundTurns;
        stats.maxRoundTurns = Math.max(stats.maxRoundTurns, lastRoundTurns);
        if (info.cut) stats.cuts++;
        const caller = info.rows.find((r) => r.id === info.callerId);
        if (info.cut) assert.equal(caller.points, 50);
        else assert.equal(caller.points, 0);
        for (const r of info.rows) {
          if (r.role === 'wrong-cut') assert.equal(r.points, 50);
          if (r.role === 'cutter') assert.ok(r.total <= info.callerTotal && r.points === 0);
        }
      },
    });
    g.startRound();
    let guard = 0;
    while (g.phase !== 'gameover' && clock.step()) {
      if (++guard > 2_000_000) throw new Error(`seed ${seed}: game did not finish`);
    }
    assert.equal(g.phase, 'gameover', `seed ${seed}`);
    const min = Math.min(...g.players.map((p) => p.score));
    assert.ok(g.winnerIds.every((id) => g.byId(id).score === min));
    stats.games++;
  }
  const avg = stats.turns / stats.rounds;
  console.log(
    `  ${stats.games} games, ${stats.rounds} rounds, avg ${avg.toFixed(1)} turns/round, ` +
      `max ${stats.maxRoundTurns}, cut rate ${((100 * stats.cuts) / stats.rounds).toFixed(1)}%`
  );
  assert.ok(avg < 80, 'rounds should not drag on');
});
