'use strict';
/*
 * Lakdi server: serves the game page and runs online rooms over Socket.IO.
 *   npm install && npm start   ->   http://localhost:3000
 */
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { RoomManager, RoomError } = require('./rooms');

function createServer(options = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  // Allow the page to be hosted somewhere else (e.g. a static host) and still reach this server.
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: '*' },
    pingInterval: 20000,
    pingTimeout: 20000,
    maxHttpBufferSize: 32 * 1024,
  });

  /* Coalesce updates: every change in a tick produces one personalised room_state per member. */
  const dirty = new Set();
  let flushQueued = false;
  function flush() {
    flushQueued = false;
    for (const code of dirty) {
      const room = rooms.get(code);
      if (!room) continue;
      for (const m of room.members.values()) {
        if (!m.sockets.size) continue;
        const snap = rooms.snapshot(room, m);
        for (const sid of m.sockets) io.to(sid).emit('room_state', snap);
      }
    }
    dirty.clear();
  }

  const rooms = new RoomManager({
    gameOptions: options.gameOptions,
    notify(room) {
      dirty.add(room.code);
      if (!flushQueued) {
        flushQueued = true;
        setImmediate(flush);
      }
    },
    emit(room, event, data) {
      io.to('room:' + room.code).emit(event, data);
    },
  });

  /* ---------------- HTTP ---------------- */

  const httpError = (res, e) => {
    if (e instanceof RoomError) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  };

  app.get('/health', (req, res) => res.type('text/plain').send('OK'));

  // Create a room. Connect over Socket.IO afterwards and send `resume` with the token.
  app.post('/rooms', (req, res) => {
    try {
      const { room, member } = rooms.createRoom(req.body && req.body.name, req.body && req.body.settings);
      rooms.armDrop(room, member);
      res.status(201).json({ roomCode: room.code, hostToken: member.token, playerId: member.id });
    } catch (e) {
      httpError(res, e);
    }
  });

  app.post('/rooms/:code/join', (req, res) => {
    try {
      const body = req.body || {};
      const { room, member } = rooms.joinRoom(req.params.code, body.name, { spectate: body.spectate });
      if (!member.sockets.size) rooms.armDrop(room, member);
      res.json({ roomCode: room.code, playerToken: member.token, playerId: member.id, spectator: member.isSpectator });
    } catch (e) {
      httpError(res, e);
    }
  });

  app.use(express.static(path.join(__dirname, '..', 'client'), { extensions: ['html'] }));

  /* ---------------- Socket.IO ---------------- */

  io.on('connection', (socket) => {
    socket.data = {};

    const current = () => {
      const room = socket.data.code && rooms.get(socket.data.code);
      const member = room && room.members.get(socket.data.memberId);
      if (!room || !member) throw new RoomError('You are not in a room. Join or create one first.');
      return { room, member };
    };

    const unbind = () => {
      const room = socket.data.code && rooms.get(socket.data.code);
      const member = room && room.members.get(socket.data.memberId);
      if (room) socket.leave('room:' + room.code);
      socket.data = {};
      if (room && member) rooms.detach(room, member, socket.id);
    };

    const bind = (room, member) => {
      if (socket.data.code) unbind();
      socket.data = { code: room.code, memberId: member.id };
      socket.join('room:' + room.code);
      rooms.attach(room, member, socket.id);
    };

    const welcome = (room, member) => ({
      code: room.code,
      token: member.token,
      playerId: member.id,
      spectator: member.isSpectator,
    });

    // Every client request gets an acknowledgement: { ok: true, ... } or { ok: false, error }.
    const on = (event, handler) => {
      socket.on(event, (data, ack) => {
        if (typeof data === 'function') {
          ack = data;
          data = {};
        }
        let out;
        try {
          out = { ok: true, ...(handler(data && typeof data === 'object' ? data : {}) || {}) };
        } catch (e) {
          if (!(e instanceof RoomError)) console.error(`[${event}]`, e);
          out = { ok: false, error: e instanceof RoomError ? e.message : 'Something went wrong on the server.' };
          if (typeof ack !== 'function') socket.emit('error', { event, message: out.error });
        }
        if (typeof ack === 'function') ack(out);
      });
    };

    on('create_room', (d) => {
      const { room, member } = rooms.createRoom(d.name, d.settings);
      bind(room, member);
      return welcome(room, member);
    });

    on('join_room', (d) => {
      const { room, member, reclaimed } = rooms.joinRoom(d.code, d.name, { spectate: d.spectate });
      bind(room, member);
      return { ...welcome(room, member), reclaimed };
    });

    on('resume', (d) => {
      const { room, member } = rooms.resume(d.token);
      bind(room, member);
      return welcome(room, member);
    });

    on('leave_room', () => {
      const { room, member } = current();
      const others = [...member.sockets].filter((sid) => sid !== socket.id);
      socket.leave('room:' + room.code);
      socket.data = {};
      member.sockets.delete(socket.id);
      rooms.leave(room, member);
      for (const sid of others) {
        const s = io.sockets.sockets.get(sid);
        if (s) {
          s.leave('room:' + room.code);
          s.data = {};
          s.emit('removed', { message: 'You left this room in another tab.' });
        }
      }
    });

    on('update_settings', (d) => {
      const { room, member } = current();
      rooms.updateSettings(room, member, d);
    });

    on('add_bot', (d) => {
      const { room, member } = current();
      const bot = rooms.addBot(room, member, d.level);
      return { playerId: bot.id };
    });

    on('remove_player', (d) => {
      const { room, member } = current();
      const { sockets } = rooms.removePlayer(room, member, d.playerId);
      for (const sid of sockets) {
        const s = io.sockets.sockets.get(sid);
        if (s) {
          s.leave('room:' + room.code);
          s.data = {};
          s.emit('removed', { message: 'The host removed you from the room.' });
        }
      }
    });

    on('take_seat', () => {
      const { room, member } = current();
      rooms.takeSeat(room, member);
    });

    on('watch', () => {
      const { room, member } = current();
      rooms.watch(room, member);
    });

    on('start_game', () => {
      const { room, member } = current();
      rooms.startGame(room, member);
    });

    on('back_to_lobby', () => {
      const { room, member } = current();
      rooms.backToLobby(room, member);
    });

    for (const action of ['discard', 'draw', 'call_lakdi', 'respond_cut', 'end_turn', 'ready_next']) {
      on(action, (d) => {
        const { room, member } = current();
        rooms.gameAction(room, member, action, d);
      });
    }

    socket.on('disconnect', unbind);
  });

  const sweeper = setInterval(() => rooms.sweep(), 60_000);
  sweeper.unref();
  server.on('close', () => clearInterval(sweeper));

  return { app, server, io, rooms };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createServer();
  server.listen(port, () => console.log(`Lakdi is running on http://localhost:${port}`));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { createServer };
