'use strict';
/*
 * Room management for online play: codes, tokens, lobby, seats, spectators,
 * reconnects and hand-off to computer players. No networking in here; the
 * server passes in notify() and emit() so this stays easy to test.
 */
const crypto = require('crypto');
const Lakdi = require('../client/lakdi-engine.js');

const { RULES } = Lakdi;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const BOT_NAMES = [
  'Asha', 'Ravi', 'Meera', 'Kabir', 'Zoya', 'Arjun', 'Tara', 'Vikram', 'Neha',
  'Dev', 'Isha', 'Rohan', 'Leela', 'Sameer', 'Anya', 'Farhan', 'Gauri', 'Nikhil',
];
const LEVELS = ['easy', 'medium', 'hard'];
const DEFAULT_SETTINGS = Object.freeze({ maxPlayers: 6, endThreshold: 200, turnSeconds: 30, allowSpectators: true });

const LOBBY_DROP_MS = 60_000; // a player who disconnects in the lobby is removed after this
const HOST_HANDOFF_MS = 20_000; // during a game, the host role moves on if the host stays away this long
const ROOM_IDLE_MS = 15 * 60_000; // a room with nobody connected is deleted after this
const ROOM_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_ROOMS = 2000;

class RoomError extends Error {}
const fail = (msg) => {
  throw new RoomError(msg);
};

function cleanName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20);
}
const newToken = () => crypto.randomBytes(18).toString('base64url');
const newId = () => crypto.randomBytes(6).toString('hex');

class RoomManager {
  constructor({ notify, emit, gameOptions, timers } = {}) {
    this.rooms = new Map();
    this.tokens = new Map(); // token -> { code, memberId }
    this.notify = notify || (() => {});
    this.emit = emit || (() => {});
    this.gameOptions = gameOptions || {};
    this.timers = timers || { set: setTimeout, clear: clearTimeout };
  }

  get(code) {
    return this.rooms.get(String(code || '').trim().toUpperCase()) || null;
  }

  /* ---------------- membership ---------------- */

  createRoom(rawName, settings) {
    if (this.rooms.size >= MAX_ROOMS) fail('The server is full right now. Try again in a few minutes.');
    const name = cleanName(rawName);
    if (!name) fail('Enter your name first.');
    let code;
    do {
      code = Array.from(crypto.randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
    } while (this.rooms.has(code));
    const now = Date.now();
    const room = {
      code,
      hostId: null,
      settings: { ...DEFAULT_SETTINGS },
      members: new Map(),
      seats: [],
      game: null,
      createdAt: now,
      lastHumanAt: now,
    };
    if (settings && typeof settings === 'object') {
      try {
        this._applySettings(room, settings);
      } catch (e) {
        /* ignore bad initial settings, defaults stay */
      }
    }
    const member = this._addMember(room, { name });
    room.hostId = member.id;
    this.rooms.set(code, room);
    return { room, member };
  }

  joinRoom(rawCode, rawName, opts = {}) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) fail('Enter a room code.');
    const room = this.rooms.get(code);
    if (!room) fail(`Room ${code} was not found. Check the code and try again.`);
    const name = cleanName(rawName);
    if (!name) fail('Enter your name first.');
    const same = [...room.members.values()].find((m) => !m.isBot && m.name.toLowerCase() === name.toLowerCase());
    if (same) {
      if (this.isConnected(same)) fail(`"${same.name}" is already in this room. Pick a different name.`);
      return { room, member: same, reclaimed: true }; // take back your own dropped seat
    }
    const inGame = !!room.game;
    const full = room.seats.length >= room.settings.maxPlayers;
    const spectator = !!opts.spectate || inGame || full;
    if (spectator && !room.settings.allowSpectators) {
      if (inGame) fail('This game has already started and the host is not allowing spectators.');
      if (full) fail(`This room is full (${room.settings.maxPlayers} players).`);
      fail('The host is not allowing spectators in this room.');
    }
    const member = this._addMember(room, { name, spectator });
    this.emit(room, 'player_joined', { id: member.id, name: member.name, spectator });
    return { room, member, reclaimed: false };
  }

  resume(token) {
    const t = this.tokens.get(String(token || ''));
    const room = t && this.rooms.get(t.code);
    const member = room && room.members.get(t.memberId);
    if (!member || member.isBot) fail('That game session has ended.');
    return { room, member };
  }

  _addMember(room, { name, isBot = false, level = null, spectator = false }) {
    const m = {
      id: newId(),
      name,
      isBot,
      level,
      isSpectator: !!spectator,
      token: isBot ? null : newToken(),
      sockets: new Set(),
      dropTimer: null,
    };
    room.members.set(m.id, m);
    if (!m.isSpectator) room.seats.push(m.id);
    if (m.token) this.tokens.set(m.token, { code: room.code, memberId: m.id });
    return m;
  }

  _removeMember(room, m) {
    this._clearDrop(m);
    room.members.delete(m.id);
    room.seats = room.seats.filter((id) => id !== m.id);
    if (m.token) this.tokens.delete(m.token);
    if (room.hostId === m.id) this._pickHost(room);
  }

  isConnected(m) {
    return m.isBot || m.sockets.size > 0;
  }

  _humans(room) {
    return [...room.members.values()].filter((m) => !m.isBot);
  }

  _pickHost(room) {
    const humans = this._humans(room);
    const pick =
      humans.find((m) => !m.isSpectator && m.sockets.size) ||
      humans.find((m) => m.sockets.size) ||
      humans.find((m) => !m.isSpectator) ||
      humans[0];
    room.hostId = pick ? pick.id : null;
  }

  _clearDrop(m) {
    if (m.dropTimer) this.timers.clear(m.dropTimer);
    m.dropTimer = null;
  }

  /** A socket for this member connected (create, join or resume). */
  attach(room, member, socketId) {
    this._clearDrop(member);
    member.sockets.add(socketId);
    room.lastHumanAt = Date.now();
    if (room.game && !member.isSpectator) {
      room.game.setAway(member.id, false);
      if (room.game.paused) room.game.resume();
    }
    if (!room.hostId || !room.members.has(room.hostId)) this._pickHost(room);
    this.notify(room);
  }

  /** A socket went away. The member keeps their seat for a while. */
  detach(room, member, socketId) {
    member.sockets.delete(socketId);
    if (member.isBot || member.sockets.size || !room.members.has(member.id)) return this.notify(room);
    room.lastHumanAt = Date.now();
    if (room.game && !member.isSpectator) room.game.setAway(member.id, true);
    this.armDrop(room, member);
    if (room.game && !this._humans(room).some((m) => !m.isSpectator && m.sockets.size)) room.game.pause();
    this.notify(room);
  }

  /** Remove a player from the lobby (or hand over hosting) if they don't come back. */
  armDrop(room, member) {
    this._clearDrop(member);
    const ms = room.game ? HOST_HANDOFF_MS : LOBBY_DROP_MS;
    member.dropTimer = this.timers.set(() => {
      member.dropTimer = null;
      if (!this.rooms.has(room.code) || !room.members.has(member.id) || member.sockets.size || member.isBot) return;
      if (!room.game) {
        this._removeMember(room, member);
        this.emit(room, 'player_left', { id: member.id, name: member.name, reason: 'disconnected' });
        if (!this._humans(room).length) return this.deleteRoom(room.code);
      } else if (room.hostId === member.id) {
        this._pickHost(room);
      }
      this.notify(room);
    }, ms);
  }

  /** Leave on purpose. Mid-game, a computer player takes over the seat. */
  leave(room, member) {
    const name = member.name;
    if (member.isSpectator || !room.game) {
      this._removeMember(room, member);
    } else {
      room.game.replaceWithBot(member.id);
      this._clearDrop(member);
      if (member.token) this.tokens.delete(member.token);
      member.token = null;
      member.isBot = true;
      member.level = 'medium';
      member.sockets.clear();
      if (room.hostId === member.id) this._pickHost(room);
    }
    this.emit(room, 'player_left', { id: member.id, name, reason: 'left' });
    if (!this._humans(room).length) return this.deleteRoom(room.code);
    if (room.game && !this._humans(room).some((m) => !m.isSpectator && m.sockets.size)) room.game.pause();
    this.notify(room);
  }

  /* ---------------- host controls (lobby) ---------------- */

  _requireHost(room, member) {
    if (room.hostId !== member.id) fail('Only the host can do that.');
  }
  _requireLobby(room) {
    if (room.game) fail('That can only be changed in the lobby.');
  }

  _applySettings(room, s) {
    const next = { ...room.settings };
    if (s.maxPlayers !== undefined) {
      const n = Number(s.maxPlayers);
      if (!Number.isInteger(n) || n < RULES.MIN_PLAYERS || n > RULES.MAX_PLAYERS)
        fail('Max players must be between 2 and 18.');
      if (n < room.seats.length) fail(`There are already ${room.seats.length} players seated.`);
      next.maxPlayers = n;
    }
    if (s.endThreshold !== undefined) {
      const n = Number(s.endThreshold);
      if (!RULES.END_THRESHOLDS.includes(n)) fail('The game can be played to 200 or 300 points.');
      next.endThreshold = n;
    }
    if (s.turnSeconds !== undefined) {
      const n = Number(s.turnSeconds);
      if (!RULES.TURN_SECONDS.includes(n)) fail('The turn timer can be 30 or 45 seconds.');
      next.turnSeconds = n;
    }
    if (s.allowSpectators !== undefined) next.allowSpectators = !!s.allowSpectators;
    room.settings = next;
  }

  updateSettings(room, member, s) {
    this._requireHost(room, member);
    this._requireLobby(room);
    this._applySettings(room, s || {});
    this.notify(room);
  }

  addBot(room, member, level) {
    this._requireHost(room, member);
    this._requireLobby(room);
    if (room.seats.length >= room.settings.maxPlayers)
      fail(`The room is full (${room.settings.maxPlayers} players). Raise the player limit first.`);
    const lvl = LEVELS.includes(level) ? level : 'medium';
    const used = new Set([...room.members.values()].map((m) => m.name.toLowerCase()));
    const name = BOT_NAMES.find((n) => !used.has(n.toLowerCase())) || `Computer ${room.seats.length + 1}`;
    const bot = this._addMember(room, { name, isBot: true, level: lvl });
    this.notify(room);
    return bot;
  }

  removePlayer(room, member, targetId) {
    this._requireHost(room, member);
    this._requireLobby(room);
    const target = room.members.get(String(targetId || ''));
    if (!target) fail('That player is no longer in the room.');
    if (target.id === member.id) fail('Use Leave to leave the room.');
    const sockets = [...target.sockets];
    this._removeMember(room, target);
    if (!target.isBot) this.emit(room, 'player_left', { id: target.id, name: target.name, reason: 'removed' });
    this.notify(room);
    return { member: target, sockets };
  }

  takeSeat(room, member) {
    this._requireLobby(room);
    if (!member.isSpectator) fail('You already have a seat.');
    if (room.seats.length >= room.settings.maxPlayers) fail('All seats are taken.');
    member.isSpectator = false;
    room.seats.push(member.id);
    this.notify(room);
  }

  watch(room, member) {
    this._requireLobby(room);
    if (member.isSpectator) return;
    if (!room.settings.allowSpectators) fail('Spectators are turned off in this room.');
    member.isSpectator = true;
    room.seats = room.seats.filter((id) => id !== member.id);
    this.notify(room);
  }

  startGame(room, member) {
    this._requireHost(room, member);
    this._requireLobby(room);
    if (room.seats.length < RULES.MIN_PLAYERS) fail('You need at least 2 players. Invite a friend or add a computer player.');
    const players = room.seats.map((id) => {
      const m = room.members.get(id);
      return { id: m.id, name: m.name, isBot: m.isBot, level: m.level || 'medium', away: !this.isConnected(m) };
    });
    room.game = new Lakdi.Game({
      ...this.gameOptions,
      players,
      endThreshold: room.settings.endThreshold,
      turnSeconds: room.settings.turnSeconds,
      onChange: () => this.notify(room),
      onShowdown: (info) => this.emit(room, 'showdown_result', info),
    });
    this.emit(room, 'start_game', { code: room.code });
    room.game.startRound();
    this.notify(room);
  }

  backToLobby(room, member) {
    this._requireHost(room, member);
    if (!room.game) return;
    room.game.dispose();
    room.game = null;
    for (const m of room.members.values()) {
      if (!m.isBot && !m.sockets.size) this.armDrop(room, m);
    }
    this.notify(room);
  }

  /* ---------------- game actions ---------------- */

  gameAction(room, member, action, data) {
    if (!room.game) fail('The game has not started yet.');
    if (member.isSpectator) fail('Spectators cannot play. Wait for the next game.');
    const g = room.game;
    const d = data || {};
    let res;
    if (action === 'discard') res = g.discard(member.id, d.cardIds);
    else if (action === 'draw') res = g.draw(member.id, d.source);
    else if (action === 'call_lakdi') res = g.callLakdi(member.id);
    else if (action === 'end_turn') res = g.endTurn(member.id);
    else if (action === 'ready_next') res = g.markReady(member.id);
    else if (action === 'respond_cut') res = g.respondCut(member.id, d.cut === true);
    else fail('Unknown action.');
    if (!res.ok) fail(res.error);
  }

  /* ---------------- snapshots ---------------- */

  snapshot(room, member) {
    const pub = (m) => ({
      id: m.id,
      name: m.name,
      isBot: m.isBot,
      level: m.isBot ? m.level : null,
      connected: this.isConnected(m),
      isHost: m.id === room.hostId,
    });
    return {
      mode: 'online',
      code: room.code,
      phase: room.game ? 'game' : 'lobby',
      you: {
        id: member.id,
        name: member.name,
        isHost: room.hostId === member.id,
        isSpectator: member.isSpectator,
      },
      hostId: room.hostId,
      settings: { ...room.settings },
      seats: room.seats.map((id) => pub(room.members.get(id))),
      spectators: [...room.members.values()].filter((m) => m.isSpectator).map(pub),
      game: room.game ? room.game.view(member.isSpectator ? null : member.id) : null,
    };
  }

  /* ---------------- cleanup ---------------- */

  deleteRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    if (room.game) room.game.dispose();
    for (const m of room.members.values()) {
      this._clearDrop(m);
      if (m.token) this.tokens.delete(m.token);
    }
    this.rooms.delete(code);
  }

  sweep(now = Date.now()) {
    for (const room of [...this.rooms.values()]) {
      const anyone = this._humans(room).some((m) => m.sockets.size);
      if ((!anyone && now - room.lastHumanAt > ROOM_IDLE_MS) || now - room.createdAt > ROOM_MAX_AGE_MS) {
        this.deleteRoom(room.code);
      }
    }
  }
}

module.exports = { RoomManager, RoomError, cleanName, DEFAULT_SETTINGS };
