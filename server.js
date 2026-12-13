const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static('public'));

const rooms = {};
const other = (c) => (c === 'w' ? 'b' : 'w');

function newGame(room, minutes) {
  room.game = new Chess();
  room.minutes = minutes;
  room.ms = { w: minutes * 60000, b: minutes * 60000 };
  room.running = room.white && room.black ? 'w' : null;
  room.timeout = null;
  room.last = Date.now();
}

function state(room) {
  const g = room.game;
  let result = null;
  let winner = null;
  if (g.isCheckmate()) { result = 'Schachmatt'; winner = other(g.turn()); }
  else if (g.isDraw()) result = 'Remis';
  else if (room.timeout) { result = 'Zeit abgelaufen'; winner = other(room.timeout); }
  return {
    fen: g.fen(), turn: g.turn(), check: g.inCheck(),
    over: !!result, result, winner,
    white: !!room.white, black: !!room.black,
    ms: room.ms, running: room.running, minutes: room.minutes, skins: room.skins,
  };
}

function colorOf(room, socket) {
  return room.white === socket.id ? 'w' : room.black === socket.id ? 'b' : null;
}

io.on('connection', (socket) => {
  const emitRoomState = (roomId, room) => {
    io.to(roomId).emit('roomState', { state: state(room) });
  };

  socket.on('join', (data) => {
    const id = String((data && data.room) || '').slice(0, 20);
    const room = rooms[id] || (rooms[id] = { white: null, black: null, skins: { w: '', b: '' } });
    if (!room.game) newGame(room, 5);
    socket.join(id);
    socket.data.room = id;
    let color = 'spectator';
    if (!room.white) { room.white = socket.id; color = 'w'; }
    else if (!room.black) { room.black = socket.id; color = 'b'; }
    if (color === 'w' || color === 'b') room.skins[color] = String((data && data.skin) || '').slice(0, 20);
    if (room.white && room.black && !room.running && !room.timeout
        && room.game.history().length === 0) room.running = 'w';
    socket.emit('color', color);
    io.to(id).emit('state', state(room));
  });

  socket.on('joinRoom', (data) => {
    const id = String((data && data.room) || '').slice(0, 20).trim().toUpperCase();
    const previousId = socket.data.room;
    if (previousId && previousId !== id) {
      socket.leave(previousId);
      const previousRoom = rooms[previousId];
      if (previousRoom) {
        if (previousRoom.white === socket.id) previousRoom.white = null;
        if (previousRoom.black === socket.id) previousRoom.black = null;
        if (!previousRoom.white && !previousRoom.black) delete rooms[previousId];
        else emitRoomState(previousId, previousRoom);
      }
    }

    const room = rooms[id] || (rooms[id] = { white: null, black: null, skins: { w: '', b: '' } });
    if (!room.game) newGame(room, 5);

    socket.join(id);
    socket.data.room = id;

    let color = colorOf(room, socket) || 'spectator';
    if (color === 'spectator' && !room.white) { room.white = socket.id; color = 'w'; }
    else if (color === 'spectator' && !room.black) { room.black = socket.id; color = 'b'; }
    if (color === 'w' || color === 'b') {
      room.skins[color] = String((data && data.skin) || '').slice(0, 20);
    }

    if (room.white && room.black && !room.running && !room.timeout && room.game.history().length === 0) {
      room.running = 'w';
      room.last = Date.now();
    }
    const payload = { state: state(room) };
    socket.to(id).emit('roomState', payload);
    socket.emit('roomState', { ...payload, color });
  });

  socket.on('setSkin', (data) => {
    const id = socket.data.room;
    const room = rooms[id];
    if (!room) return;
    const color = colorOf(room, socket);
    if (color) room.skins[color] = String((data && data.skin) || '').slice(0, 20);
    emitRoomState(id, room);
  });

  socket.on('stopClock', () => {
    const id = socket.data.room;
    const room = rooms[id];
    if (!room) return;
    room.running = null;
    emitRoomState(id, room);
  });

  socket.on('move', ({ from, to }) => {
    const room = rooms[socket.data.room];
    if (!room || room.timeout) return;
    const color = colorOf(room, socket);
    if (!color || room.running !== color || room.game.turn() !== color) return;
    try { room.game.move({ from, to, promotion: 'q' }); } catch (e) { return; }
    if (room.game.isGameOver()) room.running = null;
    io.to(socket.data.room).emit('state', state(room));
    io.to(socket.data.room).emit('roomState', { state: state(room) });
  });

  socket.on('press', () => {
    const room = rooms[socket.data.room];
    if (!room || room.timeout) return;
    const color = colorOf(room, socket);
    if (!color || room.running !== color || room.game.turn() === color) return;
    room.running = other(color);
    io.to(socket.data.room).emit('state', state(room));
    io.to(socket.data.room).emit('roomState', { state: state(room) });
  });

  socket.on('reset', (minutes) => {
    const room = rooms[socket.data.room];
    if (!room) return;
    minutes = [1, 3, 5, 10].includes(Number(minutes)) ? Number(minutes) : 5;
    newGame(room, minutes);
    io.to(socket.data.room).emit('state', state(room));
    io.to(socket.data.room).emit('roomState', { state: state(room) });
  });

  socket.on('disconnect', () => {
    const id = socket.data.room;
    const room = rooms[id];
    if (!room) return;
    if (room.white === socket.id) room.white = null;
    if (room.black === socket.id) room.black = null;
    if (!room.white && !room.black) delete rooms[id];
    else {
      io.to(id).emit('state', state(room));
      io.to(id).emit('roomState', { state: state(room) });
    }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const id in rooms) {
    const room = rooms[id];
    const dt = now - room.last;
    room.last = now;
    if (!room.running || !room.white || !room.black) continue;
    room.ms[room.running] -= dt;
    if (room.ms[room.running] <= 0) {
      room.ms[room.running] = 0;
      room.timeout = room.running;
      room.running = null;
    }
    io.to(id).emit('state', state(room));
    io.to(id).emit('roomState', { state: state(room) });
  }
}, 500);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Läuft auf http://localhost:' + PORT));
