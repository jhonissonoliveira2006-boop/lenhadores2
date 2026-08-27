// server.js
// Servidor do "Jogo do Lenhador" multiplayer.
// - Serve os arquivos estáticos da pasta /public
// - Gerencia salas (rooms) com até 2 jogadores cada, via WebSocket
// - É o dono da lógica do jogo (autoritativo), pra ninguém trapacear e
//   pra manter os dois lados sincronizados certinho.

const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ---------- Constantes do jogo (mesmas do jogo local) ----------
const ROUNDS = [5, 7, 10];
const START_POWER = 15;
const MAX_POWER = 30;
const BASE_CHOP_DURATION = 180;
const DECAY_INTERVAL = 8;
const SEARCH_DURATION = 400;
const POINTS_TO_WIN = 2;
const SHARPEN_DURATION = 2000;
const TREE_FALL_DELAY = 450;
const ROUND_WIN_DISPLAY = 1800;
const COUNTDOWN_TOTAL = 2800; // 3 -> 2 -> 1 -> Já (700ms cada etapa)

// ---------- Salas em memória ----------
// rooms[roomId] = {
//   sockets: { 1: ws|null, 2: ws|null },
//   state: {...}
// }
const rooms = {};

function newGameState() {
  return {
    phase: 'waiting', // waiting -> hatSelect -> ready -> countdown -> playing -> gameOver
    currentRoundIndex: 0,
    scores: { 1: 0, 2: 0 },
    hat: null,
    players: {
      1: freshPlayer(),
      2: freshPlayer()
    }
  };
}

function freshPlayer() {
  return {
    roundTrees: 0,
    treeHP: 0,
    treeMaxHP: 100,
    power: START_POWER,
    chopsCount: 0,
    isBusy: false
  };
}

function getTarget(state) {
  return ROUNDS[state.currentRoundIndex] ?? ROUNDS[ROUNDS.length - 1];
}

function makeRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem letras/números ambíguos
  let id = '';
  for (let i = 0; i < 5; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return rooms[id] ? makeRoomId() : id;
}

function getOrCreateRoom(roomId) {
  if (!roomId || !rooms[roomId]) {
    const id = roomId && !rooms[roomId] ? roomId : makeRoomId();
    rooms[id] = { sockets: { 1: null, 2: null }, state: newGameState() };
    return { id, room: rooms[id] };
  }
  return { id: roomId, room: rooms[roomId] };
}

function connectedCount(room) {
  return (room.sockets[1] ? 1 : 0) + (room.sockets[2] ? 1 : 0);
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcast(room, msg) {
  send(room.sockets[1], msg);
  send(room.sockets[2], msg);
}

// ---------- Ações do jogo (autoritativas) ----------
function doChop(room, pId) {
  const state = room.state;
  const p = state.players[pId];
  if (state.phase !== 'playing' || p.isBusy) return;

  p.isBusy = true;
  const duration = BASE_CHOP_DURATION * (START_POWER / p.power);
  broadcast(room, { type: 'action_start', player: pId, action: 'chop', duration });

  setTimeout(() => {
    p.treeHP += p.power;
    p.chopsCount++;

    if (p.chopsCount % DECAY_INTERVAL === 0) {
      p.power = Math.max(1, p.power - 5);
    }

    let treeFell = false;
    if (p.treeHP >= p.treeMaxHP) {
      p.treeHP = 0;
      p.roundTrees++;
      treeFell = true;
    }

    broadcast(room, {
      type: 'chop_result',
      player: pId,
      power: p.power,
      treeHP: p.treeHP,
      treeMaxHP: p.treeMaxHP,
      roundTrees: p.roundTrees,
      target: getTarget(state),
      treeFell
    });

    if (treeFell) {
      handleTreeFall(room, pId);
    } else {
      setTimeout(() => {
        p.isBusy = false;
        broadcast(room, { type: 'busy', player: pId, busy: false });
      }, 200);
    }
  }, duration);
}

function doSharpen(room, pId) {
  const state = room.state;
  const p = state.players[pId];
  if (state.phase !== 'playing' || p.isBusy) return;

  p.isBusy = true;
  broadcast(room, { type: 'action_start', player: pId, action: 'sharpen', duration: SHARPEN_DURATION });

  setTimeout(() => {
    p.power = Math.min(MAX_POWER, p.power + 10);
    broadcast(room, { type: 'sharpen_result', player: pId, power: p.power });

    setTimeout(() => {
      p.isBusy = false;
      broadcast(room, { type: 'busy', player: pId, busy: false });
    }, 200);
  }, SHARPEN_DURATION);
}

function handleTreeFall(room, pId) {
  const state = room.state;
  const p = state.players[pId];

  setTimeout(() => {
    if (p.roundTrees >= getTarget(state)) {
      handleRoundWin(room, pId);
      return;
    }

    broadcast(room, { type: 'tree_search_start', player: pId, duration: SEARCH_DURATION });
    setTimeout(() => {
      p.isBusy = false;
      broadcast(room, { type: 'busy', player: pId, busy: false });
    }, SEARCH_DURATION);
  }, TREE_FALL_DELAY);
}

function handleRoundWin(room, winnerId) {
  const state = room.state;
  state.scores[winnerId]++;
  state.players[1].isBusy = true;
  state.players[2].isBusy = true;

  broadcast(room, { type: 'round_win', winner: winnerId, scores: state.scores });

  setTimeout(() => {
    if (state.scores[winnerId] >= POINTS_TO_WIN) {
      state.phase = 'gameOver';
      broadcast(room, { type: 'game_over', winner: winnerId });
    } else {
      state.currentRoundIndex++;
      [1, 2].forEach(id => {
        state.players[id].roundTrees = 0;
        state.players[id].treeHP = 0;
        state.players[id].isBusy = false;
      });
      broadcast(room, {
        type: 'next_round',
        roundIndex: state.currentRoundIndex,
        target: getTarget(state)
      });
    }
  }, ROUND_WIN_DISPLAY);
}

// ---------- Conexões WebSocket ----------
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requestedRoom = (url.searchParams.get('room') || '').toUpperCase().trim();

  const { id: roomId, room } = getOrCreateRoom(requestedRoom || null);

  let assigned = null;
  if (!room.sockets[1]) assigned = 1;
  else if (!room.sockets[2]) assigned = 2;

  if (!assigned) {
    send(ws, { type: 'room_full' });
    ws.close();
    return;
  }

  room.sockets[assigned] = ws;
  ws.roomId = roomId;
  ws.player = assigned;

  send(ws, {
    type: 'welcome',
    room: roomId,
    player: assigned,
    state: room.state,
    connected: connectedCount(room)
  });

  broadcast(room, { type: 'player_joined', player: assigned, connected: connectedCount(room) });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const state = room.state;
    const pId = ws.player;
    const isHost = pId === 1;

    switch (msg.type) {
      case 'go_to_hat_select':
        if (isHost && state.phase === 'waiting' && connectedCount(room) === 2) {
          state.phase = 'hatSelect';
          broadcast(room, { type: 'phase_change', phase: 'hatSelect' });
        }
        break;

      case 'select_hat':
        if (isHost && state.phase === 'hatSelect' && typeof msg.hat === 'string') {
          state.hat = msg.hat;
          state.phase = 'ready';
          broadcast(room, { type: 'hat_selected', hat: msg.hat });
          broadcast(room, { type: 'phase_change', phase: 'ready' });
        }
        break;

      case 'start_game':
        if (isHost && state.phase === 'ready') {
          state.phase = 'countdown';
          broadcast(room, { type: 'countdown_start' });
          setTimeout(() => {
            state.phase = 'playing';
            broadcast(room, { type: 'phase_change', phase: 'playing' });
          }, COUNTDOWN_TOTAL);
        }
        break;

      case 'chop':
        doChop(room, pId);
        break;

      case 'sharpen':
        doSharpen(room, pId);
        break;

      case 'reset_game':
        if (isHost && state.phase === 'gameOver') {
          room.state = newGameState();
          room.state.phase = connectedCount(room) === 2 ? 'hatSelect' : 'waiting';
          broadcast(room, { type: 'game_reset', state: room.state });
        }
        break;

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (room.sockets[assigned] === ws) {
      room.sockets[assigned] = null;
    }
    broadcast(room, { type: 'player_left', player: assigned, connected: connectedCount(room) });

    // Sala vazia -> limpa da memória depois de um tempo
    setTimeout(() => {
      if (connectedCount(room) === 0) {
        delete rooms[roomId];
      }
    }, 5 * 60 * 1000);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Jogo do Lenhador rodando na porta ${PORT}`);
});
