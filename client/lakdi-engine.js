/*
 * Lakdi game engine.
 * One file, shared by the browser (play vs computer) and the Node server (online rooms),
 * so the rules are enforced the same way everywhere.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Lakdi = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const SUITS = ['S', 'H', 'D', 'C'];
  const SUIT_SYMBOL = { S: '♠', H: '♥', D: '♦', C: '♣' };

  const RULES = Object.freeze({
    CARDS_PER_HAND: 3,
    PLAYERS_PER_DECK: 6,
    MAX_DISCARD: 3,
    CUT_PENALTY: 50,
    MIN_PLAYERS: 2,
    MAX_PLAYERS: 18,
    END_THRESHOLDS: [200, 300],
    TURN_SECONDS: [30, 45],
    AFTER_DRAW_SECONDS: 5, // window to call Lakdi right after drawing
    AWAY_SECONDS: 6, // turn length for a disconnected player before auto-play
    NEXT_ROUND_SECONDS: 20, // online: next round starts after this even if not everyone pressed Continue
  });

  /* ---------------- Cards ---------------- */

  function cardValue(rank) {
    if (rank === 'A') return 1;
    if (rank === 'J') return 11;
    if (rank === 'Q') return 12;
    if (rank === 'K') return 13;
    return parseInt(rank, 10);
  }
  function handTotal(cards) {
    let s = 0;
    for (const c of cards) s += cardValue(c.rank);
    return s;
  }
  function cardLabel(c) {
    return c ? c.rank + SUIT_SYMBOL[c.suit] : '';
  }
  function isRed(c) {
    return !!c && (c.suit === 'H' || c.suit === 'D');
  }
  function decksFor(playerCount) {
    return Math.max(1, Math.ceil(playerCount / RULES.PLAYERS_PER_DECK));
  }
  function shuffle(arr, rng) {
    const r = rng || Math.random;
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const t = arr[i];
      arr[i] = arr[j];
      arr[j] = t;
    }
    return arr;
  }
  function buildDeck(numDecks, rng) {
    const cards = [];
    for (let d = 0; d < numDecks; d++) {
      for (const s of SUITS) for (const r of RANKS) cards.push({ id: d + '-' + r + s, rank: r, suit: s });
    }
    return shuffle(cards, rng);
  }

  /** Returns an error message, or null when the discard is legal. */
  function validateDiscard(hand, ids) {
    if (!Array.isArray(ids) || ids.length < 1) return 'Pick at least one card to discard.';
    if (ids.length > RULES.MAX_DISCARD) return 'You can discard at most 3 cards.';
    if (new Set(ids).size !== ids.length) return 'Each card can only be discarded once.';
    const cards = ids.map((id) => hand.find((c) => c.id === id));
    if (cards.some((c) => !c)) return 'That card is not in your hand.';
    if (!cards.every((c) => c.rank === cards[0].rank))
      return 'Two or three cards can only be discarded together if they are the same rank.';
    return null;
  }

  /* ---------------- Computer players ---------------- */

  const EXPECTED_STOCK = 7; // average value of an unknown card

  const Bot = {
    discardOptions(hand) {
      const groups = {};
      for (const c of hand) (groups[c.rank] = groups[c.rank] || []).push(c);
      const opts = [];
      for (const g of Object.values(groups)) {
        for (let k = 1; k <= Math.min(RULES.MAX_DISCARD, g.length); k++) opts.push(g.slice(0, k));
      }
      return opts;
    },

    // What a card drawn now is "worth" to a hand (lower is better).
    drawEstimate(rest, top, level) {
      if (!top) return { source: 'stock', value: EXPECTED_STOCK };
      const v = cardValue(top.rank);
      const pairs = rest.some((c) => c.rank === top.rank);
      const eff = pairs && level === 'hard' ? v * 0.25 : v;
      return eff < EXPECTED_STOCK - 0.5 ? { source: 'discard', value: eff } : { source: 'stock', value: EXPECTED_STOCK };
    },

    chooseDiscard(hand, ctx) {
      const level = ctx.level || 'medium';
      const rng = ctx.rng || Math.random;
      const opts = Bot.discardOptions(hand);
      const removed = (o) => handTotal(o) + o.length * 0.01;
      if (level === 'easy') {
        if (rng() < 0.55) {
          let best = opts[0];
          for (const o of opts) if (removed(o) > removed(best)) best = o;
          return best.map((c) => c.id);
        }
        return [hand[Math.floor(rng() * hand.length)].id];
      }
      let best = null;
      let bestScore = Infinity;
      for (const opt of opts) {
        const ids = new Set(opt.map((c) => c.id));
        const rest = hand.filter((c) => !ids.has(c.id));
        let score = handTotal(rest) - opt.length * 0.01;
        if (level === 'hard') score += Bot.drawEstimate(rest, ctx.discardTop, level).value;
        if (score < bestScore) {
          bestScore = score;
          best = opt;
        }
      }
      return best.map((c) => c.id);
    },

    chooseDraw(hand, ctx) {
      const top = ctx.discardTop;
      if (!top) return 'stock';
      const v = cardValue(top.rank);
      const level = ctx.level || 'medium';
      if (level === 'easy') return v <= 4 ? 'discard' : 'stock';
      if (level === 'medium') return v <= 5 || (v <= 8 && hand.some((c) => c.rank === top.rank)) ? 'discard' : 'stock';
      return Bot.drawEstimate(hand, top, level).source;
    },

    shouldCallLakdi(hand, ctx) {
      const total = handTotal(hand);
      const level = ctx.level || 'medium';
      const rng = ctx.rng || Math.random;
      const opponents = ctx.opponents || [];
      let t;
      if (level === 'easy') t = rng() < 0.25 ? 9 : 6;
      else if (level === 'medium') t = 5;
      else {
        t = 5;
        const minCount = opponents.length ? Math.min(...opponents.map((o) => o.handCount)) : 3;
        if (minCount <= 1) t -= 2;
        else if (minCount === 2) t -= 1;
        if (opponents.length >= 4) t -= 1;
      }
      // Real players get bolder the longer a round drags on.
      const cycles = Math.floor((ctx.turnsThisRound || 0) / Math.max(1, ctx.numPlayers || 2));
      t += Math.min(5, Math.max(0, cycles - 2));
      return total <= Math.max(1, t);
    },
  };

  /* ---------------- Timers (injectable for tests) ---------------- */

  function defaultScheduler(fn, ms) {
    const h = setTimeout(fn, Math.max(0, ms));
    return () => clearTimeout(h);
  }

  const OK = Object.freeze({ ok: true });
  const fail = (error) => ({ ok: false, error });

  /* ---------------- Game ---------------- */

  class Game {
    /**
     * opts.players: [{ id, name, isBot?, level?, away? }]
     * opts.endThreshold, opts.turnSeconds (0 = no timer), opts.nextRoundSeconds (0 = wait for everyone)
     * opts.onChange(game), opts.onShowdown(info)
     * opts.scheduler(fn, ms) -> cancel, opts.now() -> ms, opts.rng() -> [0,1)
     */
    constructor(opts) {
      const o = Object.assign(
        {
          endThreshold: 200,
          turnSeconds: 30,
          afterDrawSeconds: RULES.AFTER_DRAW_SECONDS,
          awaySeconds: RULES.AWAY_SECONDS,
          nextRoundSeconds: RULES.NEXT_ROUND_SECONDS,
          botDelay: { think: 1100, act: 800, decide: 600 },
          rng: Math.random,
          now: () => Date.now(),
          scheduler: defaultScheduler,
          onChange: null,
          onShowdown: null,
        },
        opts || {}
      );
      const list = o.players || [];
      if (list.length < RULES.MIN_PLAYERS || list.length > RULES.MAX_PLAYERS)
        throw new Error('Lakdi needs between 2 and 18 players.');
      this.o = o;
      this.rng = o.rng;
      this.players = list.map((p) => ({
        id: String(p.id),
        name: String(p.name),
        isBot: !!p.isBot,
        level: p.level || 'medium',
        score: 0,
        hand: [],
        turnsCompleted: 0,
        away: !!p.away,
        lastDrawnId: null,
      }));
      this.round = 0;
      this.phase = 'idle'; // idle | playing | showdown | gameover
      this.decks = decksFor(this.players.length);
      this.stock = [];
      this.pile = [];
      this.pending = []; // cards thrown this turn, not yet on the pile (they cannot be drawn back)
      this.thrownBy = new Map(); // card id -> player id, for the cards on the discard pile
      this.turnIdx = 0;
      this.step = null; // discard | draw | after_draw
      this.turnsThisRound = 0;
      this.log = [];
      this.logSeq = 0;
      this.showdownInfo = null;
      this.ready = new Set();
      this.winnerIds = [];
      this.deadline = null;
      this.deadlineTotal = null;
      this.nextRoundAt = null;
      this.seq = 0;
      this.paused = false;
      this.disposed = false;
      this._cancelTurn = null;
      this._cancelBot = null;
      this._cancelNext = null;
    }

    get current() {
      return this.players[this.turnIdx];
    }
    byId(id) {
      return this.players.find((p) => p.id === id) || null;
    }

    /* ---------- round flow ---------- */

    startRound() {
      if (this.disposed || this.phase === 'gameover' || this.phase === 'playing') return;
      this._clearTimers();
      this.round += 1;
      const n = this.players.length;
      this.decks = decksFor(n);
      this.stock = buildDeck(this.decks, this.rng);
      this.pile = [];
      this.pending = [];
      this.thrownBy = new Map();
      for (const p of this.players) {
        p.hand = [];
        p.turnsCompleted = 0;
        p.lastDrawnId = null;
      }
      for (let k = 0; k < RULES.CARDS_PER_HAND; k++) for (const p of this.players) p.hand.push(this.stock.pop());
      this.pile.push(this.stock.pop());
      this.showdownInfo = null;
      this.ready = new Set();
      this.nextRoundAt = null;
      this.turnsThisRound = 0;
      this.phase = 'playing';
      this.turnIdx = (this.round - 1) % n;
      this._log(`Round ${this.round}. ${this.current.name} plays first.`);
      this._beginTurn();
    }

    _beginTurn() {
      this.seq += 1;
      this.step = 'discard';
      this.pending = [];
      this._armTurnTimer();
      this._changed();
      if (this.current.isBot && !this.paused) this._scheduleBot(this.o.botDelay.think);
    }

    _endTurn() {
      const p = this.current;
      p.turnsCompleted += 1;
      this.turnsThisRound += 1;
      this._ensureStock();
      this.turnIdx = (this.turnIdx + 1) % this.players.length;
      this._beginTurn();
    }

    _placePending(p) {
      for (const c of this.pending) this.thrownBy.set(c.id, p.id);
      this.pile.push(...this.pending);
      this.pending = [];
    }

    _eligible(p) {
      return p.turnsCompleted >= 1; // no Lakdi on a player's first turn of the round
    }

    _canDrawStock() {
      return this.stock.length > 0 || this.pile.length > 1;
    }

    _ensureStock() {
      if (this.stock.length > 0 || this.pile.length <= 1) return;
      const top = this.pile.pop();
      this.stock = shuffle(this.pile, this.rng);
      this.pile = [top];
      this._log('The stock ran out. The discard pile (except its top card) was shuffled into a new stock.');
    }

    /* ---------- player actions (validated) ---------- */

    _checkTurn(pid, step) {
      if (this.disposed) return 'This game has ended.';
      if (this.phase !== 'playing') return 'The round is not in progress.';
      if (this.paused) return 'The game is paused until a player reconnects.';
      if (!this.byId(pid)) return 'You are not seated in this game.';
      if (this.current.id !== pid) return "It's not your turn.";
      if (step && this.step !== step) {
        if (this.step === 'discard') return 'Discard first, then draw.';
        if (this.step === 'draw') return 'You already discarded. Now draw one card.';
        return 'You already drew. Call Lakdi or end your turn.';
      }
      return null;
    }

    discard(pid, cardIds) {
      const e = this._checkTurn(pid, 'discard');
      if (e) return fail(e);
      const p = this.current;
      const v = validateDiscard(p.hand, cardIds);
      if (v) return fail(v);
      this._doDiscard(p, cardIds, '');
      return OK;
    }

    draw(pid, source) {
      const e = this._checkTurn(pid, 'draw');
      if (e) return fail(e);
      if (source !== 'stock' && source !== 'discard') return fail('Draw from the stock or the discard pile.');
      if (source === 'stock' && !this._canDrawStock())
        return fail('The stock is empty. Take the top card of the discard pile.');
      if (source === 'discard' && this.pile.length === 0) return fail('The discard pile is empty.');
      this._doDraw(this.current, source, false, '');
      return OK;
    }

    callLakdi(pid) {
      const e = this._checkTurn(pid, null);
      if (e) return fail(e);
      const p = this.current;
      if (!this._eligible(p)) return fail('Lakdi can be called from your second turn of the round.');
      if (this.step === 'draw') return fail('Call Lakdi before you discard, or right after you draw.');
      this._showdown(p);
      return OK;
    }

    endTurn(pid) {
      const e = this._checkTurn(pid, null);
      if (e) return fail(e);
      if (this.step !== 'after_draw') return fail('Finish your turn first: discard, then draw.');
      this._endTurn();
      return OK;
    }

    markReady(pid) {
      if (this.phase !== 'showdown') return fail('There is no round result waiting.');
      if (!this.byId(pid)) return fail('You are not seated in this game.');
      this.ready.add(pid);
      if (this._allReady()) this.startRound();
      else this._changed();
      return OK;
    }

    /* ---------- internal moves ---------- */

    _doDiscard(p, ids, note) {
      const set = new Set(ids);
      const thrown = ids.map((id) => p.hand.find((c) => c.id === id));
      p.hand = p.hand.filter((c) => !set.has(c.id));
      this.pending = thrown;
      this.step = 'draw';
      this._log(`${p.name} discarded ${thrown.map(cardLabel).join(' ')}${note}`, p.id);
      if (!this._canDrawStock() && this.pile.length === 0) {
        this._placePending(p);
        this.pending = [];
        this._log('There are no cards left to draw.');
        this._endTurn();
        return;
      }
      this._changed();
      if (p.isBot && !this.paused) this._scheduleBot(this.o.botDelay.act);
    }

    _doDraw(p, source, autoEnd, note) {
      let card;
      if (source === 'stock') {
        this._ensureStock();
        card = this.stock.pop();
      } else {
        card = this.pile.pop();
      }
      p.hand.push(card);
      p.lastDrawnId = card.id;
      this._placePending(p);
      this._log(
        source === 'stock' ? `${p.name} drew from the stock${note}` : `${p.name} took ${cardLabel(card)} from the pile${note}`,
        p.id
      );
      this._ensureStock();
      if (!autoEnd && this._eligible(p)) {
        this.step = 'after_draw';
        this._armTurnTimer();
        this._changed();
        if (p.isBot && !this.paused) this._scheduleBot(this.o.botDelay.decide);
      } else {
        this._endTurn();
      }
    }

    _autoPlay(p, note) {
      if (this.phase !== 'playing' || this.current !== p) return;
      if (this.step === 'discard' && p.hand.length) {
        let hi = p.hand[0];
        for (const c of p.hand) if (cardValue(c.rank) > cardValue(hi.rank)) hi = c;
        this._doDiscard(p, [hi.id], note);
      }
      if (this.phase === 'playing' && this.current === p && this.step === 'draw') {
        this._doDraw(p, this._canDrawStock() ? 'stock' : 'discard', true, note);
        return;
      }
      if (this.phase === 'playing' && this.current === p && this.step === 'after_draw') this._endTurn();
    }

    _onTimeout() {
      if (this.phase !== 'playing' || this.paused) return;
      const p = this.current;
      if (this.step === 'after_draw') this._endTurn();
      else this._autoPlay(p, p.away ? ' (away)' : ' (timed out)');
    }

    _botAct() {
      const p = this.current;
      if (!p.isBot || this.phase !== 'playing') return;
      const ctx = {
        level: p.level,
        rng: this.rng,
        discardTop: this.pile[this.pile.length - 1] || null,
        opponents: this.players.filter((q) => q !== p).map((q) => ({ handCount: q.hand.length })),
        turnsThisRound: this.turnsThisRound,
        numPlayers: this.players.length,
      };
      try {
        if (this.step === 'discard') {
          if (this._eligible(p) && Bot.shouldCallLakdi(p.hand, ctx)) return this._showdown(p);
          this._doDiscard(p, Bot.chooseDiscard(p.hand, ctx), '');
        } else if (this.step === 'draw') {
          let src = Bot.chooseDraw(p.hand, ctx);
          if (src === 'discard' && this.pile.length === 0) src = 'stock';
          if (src === 'stock' && !this._canDrawStock()) src = 'discard';
          this._doDraw(p, src, false, '');
        } else if (this.step === 'after_draw') {
          if (Bot.shouldCallLakdi(p.hand, ctx)) this._showdown(p);
          else this._endTurn();
        }
      } catch (err) {
        this._autoPlay(p, '');
      }
    }

    _showdown(caller) {
      this._clearTimers();
      this.seq += 1;
      this.step = null;
      const cutPenalty = RULES.CUT_PENALTY;
      const totals = {};
      for (const p of this.players) totals[p.id] = handTotal(p.hand);
      const callerTotal = totals[caller.id];
      // Players after the caller, in turn order. The first one whose total is equal or lower cuts.
      const n = this.players.length;
      const ci = this.players.indexOf(caller);
      const order = [];
      for (let k = 1; k < n; k++) order.push(this.players[(ci + k) % n]);
      const cutter = order.find((p) => totals[p.id] <= callerTotal) || null;
      const cut = !!cutter;
      const cutterIds = cut ? [cutter.id] : [];
      const minOther = cut ? totals[cutter.id] : null;
      const rows = this.players.map((p) => {
        let points;
        let role;
        if (p === caller) {
          role = cut ? 'caller-cut' : 'caller-win';
          points = cut ? cutPenalty : 0; // flat penalty, hand total is not added
        } else if (cutterIds.includes(p.id)) {
          role = 'cutter';
          points = 0;
        } else {
          role = 'player';
          points = totals[p.id];
        }
        const before = p.score;
        p.score += points;
        return {
          id: p.id,
          name: p.name,
          isBot: p.isBot,
          hand: p.hand.slice(),
          total: totals[p.id],
          points,
          penalty: role === 'caller-cut' ? cutPenalty : 0,
          scoreBefore: before,
          scoreAfter: p.score,
          role,
        };
      });
      const gameOver = this.players.some((p) => p.score >= this.o.endThreshold);
      const names = (ids) => ids.map((id) => this.byId(id).name).join(' and ');
      this._log(
        cut
          ? `${caller.name} called Lakdi with ${callerTotal}, but ${names(cutterIds)} cut with ${minOther}. ${caller.name} takes ${cutPenalty}.`
          : `${caller.name} called Lakdi with ${callerTotal} and had the lowest hand.`,
        caller.id
      );
      this.showdownInfo = {
        round: this.round,
        callerId: caller.id,
        callerName: caller.name,
        callerTotal,
        cut,
        cutterIds,
        cutTotal: cut ? minOther : null,
        rows,
        gameOver,
        endThreshold: this.o.endThreshold,
        winnerIds: [],
      };
      if (gameOver) {
        const min = Math.min(...this.players.map((p) => p.score));
        this.winnerIds = this.players.filter((p) => p.score === min).map((p) => p.id);
        this.showdownInfo.winnerIds = this.winnerIds.slice();
        this.phase = 'gameover';
        this._log(`Game over. ${names(this.winnerIds)} wins with ${min} points.`);
      } else {
        this.phase = 'showdown';
        this.ready = new Set();
        this._armNextRound();
      }
      this._changed();
      if (this.o.onShowdown) this.o.onShowdown(this.showdownInfo);
    }

    /* ---------- presence (used by the server) ---------- */

    _humansPresent() {
      return this.players.filter((p) => !p.isBot && !p.away);
    }
    _allReady() {
      return this._humansPresent().every((p) => this.ready.has(p.id));
    }

    setAway(pid, away) {
      const p = this.byId(pid);
      if (!p || p.away === !!away) return;
      p.away = !!away;
      if (this.phase === 'playing' && this.current === p && this.step !== 'after_draw') this._armTurnTimer();
      if (this.phase === 'showdown' && this._humansPresent().length && this._allReady()) return this.startRound();
      this._changed();
    }

    replaceWithBot(pid, name) {
      const p = this.byId(pid);
      if (!p || p.isBot) return;
      p.isBot = true;
      p.away = false;
      p.level = 'medium';
      if (name) p.name = name;
      if (this.phase === 'playing' && this.current === p) {
        this._armTurnTimer();
        if (!this.paused) this._scheduleBot(this.o.botDelay.think);
      }
      if (this.phase === 'showdown' && this._humansPresent().length && this._allReady()) return this.startRound();
      this._changed();
    }

    pause() {
      if (this.paused || this.disposed) return;
      this.paused = true;
      this.seq += 1;
      this._clearTimers();
      this._changed();
    }

    resume() {
      if (!this.paused || this.disposed) return;
      this.paused = false;
      if (this.phase === 'playing') {
        this._armTurnTimer();
        if (this.current.isBot) this._scheduleBot(this.o.botDelay.think);
      } else if (this.phase === 'showdown') {
        this._armNextRound();
      }
      this._changed();
    }

    dispose() {
      this.disposed = true;
      this._clearTimers();
    }

    /* ---------- timers ---------- */

    _armTurnTimer() {
      if (this._cancelTurn) this._cancelTurn();
      this._cancelTurn = null;
      this.deadline = null;
      this.deadlineTotal = null;
      if (this.paused || this.phase !== 'playing') return;
      const p = this.current;
      if (p.isBot) return;
      let secs;
      if (this.step === 'after_draw') secs = this.o.afterDrawSeconds;
      else if (p.away) secs = this.o.awaySeconds;
      else secs = this.o.turnSeconds;
      if (!secs) return;
      const ms = secs * 1000;
      const seq = this.seq;
      this.deadline = this.o.now() + ms;
      this.deadlineTotal = ms;
      this._cancelTurn = this.o.scheduler(() => {
        this._cancelTurn = null;
        if (seq === this.seq) this._onTimeout();
      }, ms);
    }

    _armNextRound() {
      if (this._cancelNext) this._cancelNext();
      this._cancelNext = null;
      this.nextRoundAt = null;
      const secs = this.o.nextRoundSeconds;
      if (!secs || this.paused || this.phase !== 'showdown') return;
      this.nextRoundAt = this.o.now() + secs * 1000;
      const seq = this.seq;
      this._cancelNext = this.o.scheduler(() => {
        this._cancelNext = null;
        if (seq === this.seq && this.phase === 'showdown' && !this.paused) this.startRound();
      }, secs * 1000);
    }

    _scheduleBot(ms) {
      if (this._cancelBot) this._cancelBot();
      const seq = this.seq;
      const step = this.step;
      this._cancelBot = this.o.scheduler(() => {
        this._cancelBot = null;
        if (seq !== this.seq || step !== this.step || this.paused) return;
        this._botAct();
      }, ms);
    }

    _clearTimers() {
      for (const k of ['_cancelTurn', '_cancelBot', '_cancelNext']) {
        if (this[k]) this[k]();
        this[k] = null;
      }
      this.deadline = null;
      this.deadlineTotal = null;
      this.nextRoundAt = null;
    }

    /* ---------- output ---------- */

    _log(text, playerId) {
      this.logSeq += 1;
      this.log.push({ seq: this.logSeq, text, playerId: playerId || null });
      if (this.log.length > 40) this.log.splice(0, this.log.length - 40);
    }

    _changed() {
      if (this.o.onChange && !this.disposed) this.o.onChange(this);
    }

    /** Public snapshot. Only the viewer's own hand is included (null viewer = spectator). */
    view(viewerId) {
      const now = this.o.now();
      const me = viewerId ? this.byId(viewerId) : null;
      const cur = this.phase === 'playing' ? this.current : null;
      return {
        round: this.round,
        phase: this.phase,
        paused: this.paused,
        endThreshold: this.o.endThreshold,
        turnSeconds: this.o.turnSeconds,
        decks: this.decks,
        stockCount: this.stock.length,
        discardCount: this.pile.length,
        discardTop: this.pile.length ? this.pile[this.pile.length - 1] : null,
        discardTopBy: this.pile.length ? this.thrownBy.get(this.pile[this.pile.length - 1].id) || null : null,
        // cards under the top one, newest first, with who threw them (face-up information)
        pileBelow: this.pile
          .slice(Math.max(0, this.pile.length - 13), -1)
          .reverse()
          .map((c) => ({ id: c.id, rank: c.rank, suit: c.suit, by: this.thrownBy.get(c.id) || null })),
        canDrawStock: this._canDrawStock(),
        pending: this.pending.slice(),
        players: this.players.map((p) => ({
          id: p.id,
          name: p.name,
          isBot: p.isBot,
          level: p.level,
          score: p.score,
          handCount: p.hand.length,
          turnsCompleted: p.turnsCompleted,
          away: p.away,
        })),
        turn: cur
          ? {
              playerId: cur.id,
              step: this.step,
              remainingMs: this.deadline ? Math.max(0, this.deadline - now) : null,
              totalMs: this.deadline ? this.deadlineTotal : null,
              canCallLakdi: this._eligible(cur) && (this.step === 'discard' || this.step === 'after_draw'),
              firstTurn: !this._eligible(cur),
            }
          : null,
        hand: me ? me.hand.slice() : null,
        handTotal: me ? handTotal(me.hand) : null,
        lastDrawnId: me ? me.lastDrawnId : null,
        log: this.log.slice(-12),
        showdown: this.showdownInfo,
        ready: Array.from(this.ready),
        nextRoundMs: this.nextRoundAt ? Math.max(0, this.nextRoundAt - now) : null,
        winnerIds: this.winnerIds.slice(),
      };
    }

    /** Total cards in play; used by tests to check nothing is lost or duplicated. */
    _cardCount() {
      let n = this.stock.length + this.pile.length + this.pending.length;
      for (const p of this.players) n += p.hand.length;
      return n;
    }
  }

  return {
    RULES,
    RANKS,
    SUITS,
    SUIT_SYMBOL,
    cardValue,
    handTotal,
    cardLabel,
    isRed,
    decksFor,
    shuffle,
    buildDeck,
    validateDiscard,
    Bot,
    Game,
  };
});
