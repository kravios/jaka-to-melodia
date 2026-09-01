const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

let songsData = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/songs.json'), 'utf8'));

// Ensure audio directory exists (needed on fresh Render deploys)
fs.mkdirSync(path.join(__dirname, 'public/audio'), { recursive: true });

// ── REST API ──────────────────────────────────────────────────────────────────

app.get('/api/audio-files', (req, res) => {
  const audioDir = path.join(__dirname, 'public/audio');
  try {
    const files = fs.readdirSync(audioDir).filter(f => /\.mp3$/i.test(f));
    res.json(files);
  } catch { res.json([]); }
});

app.get('/api/songs', (req, res) => {
  res.json(songsData);
});

app.post('/api/songs', (req, res) => {
  try {
    const data = req.body;
    if (!data.categories || !Array.isArray(data.categories)) {
      return res.status(400).json({ error: 'Nieprawidłowa struktura danych' });
    }
    data.categories.forEach(cat => {
      if (!cat.id) {
        cat.id = cat.name.toLowerCase()
          .normalize('NFD').replace(/[̀-ͯ]/g, '')
          .replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '') || 'cat_' + Date.now();
      }
      cat.songs.forEach((song, idx) => {
        if (!song.audioFile) song.audioFile = `${cat.id}_${idx + 1}.mp3`;
      });
    });
    fs.writeFileSync(path.join(__dirname, 'data/songs.json'), JSON.stringify(data, null, 2));
    songsData = data;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const audioStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'public/audio')),
  filename: (req, file, cb) => cb(null, path.basename(req.params.filename))
});
const upload = multer({ storage: audioStorage });

app.post('/api/upload-audio/:filename', upload.single('audio'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Brak pliku' });
  res.json({ ok: true, file: req.file.filename });
});

app.delete('/api/audio/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  const filePath = path.join(__dirname, 'public/audio', filename);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Game state ────────────────────────────────────────────────────────────────

let gameState = {
  phase: 'lobby',
  players: {},
  displays: new Set(),
  round: 0,
  currentCategory: null,
  currentSong: null,
  buzzedPlayer: null,
  buzzLocked: false,
  wrongAnswerers: [],
  timer: null,
  points: 100,
  pointsDirection: 'up',
  round3: { bids: {}, lowestBid: 8, lowestBidder: null, active: false, qualifiers: [], currentTurn: null, firstBidDone: false },
  final: { player: null, categoryId: null, songIndex: 0, timeLeft: 60, correctCount: 0, timer: null },
  usedSongs: {}
};

function audioCmd(cmd, extra = {}) {
  io.emit('audioCmd', { cmd, ...extra });
}

function broadcastState() {
  io.emit('gameState', {
    phase: gameState.phase,
    players: Object.entries(gameState.players)
      .filter(([, p]) => !p.isHost)
      .map(([id, p]) => ({ id, name: p.name, score: p.score }))
      .sort((a, b) => b.score - a.score),
    round: gameState.round,
    currentCategory: gameState.currentCategory,
    buzzedPlayer: gameState.buzzedPlayer
      ? { id: gameState.buzzedPlayer, name: gameState.players[gameState.buzzedPlayer]?.name }
      : null,
    buzzLocked: gameState.buzzLocked,
    wrongAnswerers: gameState.wrongAnswerers,
    points: gameState.points,
    round3: {
      bids: gameState.round3.bids,
      lowestBid: gameState.round3.lowestBid,
      lowestBidder: gameState.round3.lowestBidder,
      active: gameState.round3.active,
      qualifiers: gameState.round3.qualifiers,
      currentTurn: gameState.round3.currentTurn,
      firstBidDone: gameState.round3.firstBidDone
    },
    final: {
      player: gameState.final.player
        ? { id: gameState.final.player, name: gameState.players[gameState.final.player]?.name }
        : null,
      timeLeft: gameState.final.timeLeft,
      correctCount: gameState.final.correctCount,
      categoryId: gameState.final.categoryId
    }
  });
}

function sendHostState() {
  const hostEntry = Object.entries(gameState.players).find(([, p]) => p.isHost);
  if (!hostEntry) return;
  const hostSock = io.sockets.sockets.get(hostEntry[0]);
  if (!hostSock) return;
  hostSock.emit('hostState', {
    currentSong: gameState.currentSong,
    categories: songsData.categories.map(c => ({
      id: c.id, name: c.name,
      remaining: c.songs.length - ((gameState.usedSongs[c.id] || []).length)
    })),
    phase: gameState.phase,
    round3bids: gameState.round3.bids
  });
}

function sendDisplayState(socketId) {
  const sock = io.sockets.sockets.get(socketId);
  if (!sock) return;
  sock.emit('joinedAsDisplay', {
    categories: songsData.categories.map(c => ({ id: c.id, name: c.name }))
  });
  if (gameState.currentSong?.audioFile) {
    sock.emit('audioCmd', { cmd: 'load', file: gameState.currentSong.audioFile });
  }
}

function startPointsTimer() {
  clearInterval(gameState.timer);
  gameState.timer = setInterval(() => {
    gameState.points = gameState.pointsDirection === 'up'
      ? Math.min(200, gameState.points + 10)
      : Math.max(100, gameState.points - 10);
    io.emit('pointsUpdate', gameState.points);
    if (gameState.points === 200 || gameState.points === 100) clearInterval(gameState.timer);
  }, 1000);
}

function stopPointsTimer() {
  clearInterval(gameState.timer);
  gameState.timer = null;
}

function resetBuzz() {
  gameState.buzzedPlayer = null;
  gameState.buzzLocked = false;
  io.emit('buzzReset');
}

function getNextSong(categoryId) {
  const cat = songsData.categories.find(c => c.id === categoryId);
  if (!cat) return null;
  if (!gameState.usedSongs[categoryId]) gameState.usedSongs[categoryId] = [];
  const used = gameState.usedSongs[categoryId];
  const available = cat.songs.map((s, i) => i).filter(i => !used.includes(i));
  if (available.length === 0) return null;
  const idx = available[Math.floor(Math.random() * available.length)];
  gameState.usedSongs[categoryId].push(idx);
  return { ...cat.songs[idx], categoryId };
}

function beginRound3(q1Id, q2Id) {
  gameState.phase = 'round3';
  gameState.round = 3;
  gameState.usedSongs = {};
  gameState.currentSong = null;
  gameState.currentCategory = null;
  gameState.wrongAnswerers = [];
  gameState.round3 = {
    bids: {}, lowestBid: 8, lowestBidder: null, active: false,
    qualifiers: [q1Id, q2Id], currentTurn: q1Id, firstBidDone: false
  };
  audioCmd('pause');
  broadcastState();
  sendHostState();
}

// ── Socket.IO ─────────────────────────────────────────────────────────────────

io.on('connection', (socket) => {

  socket.on('joinHost', () => {
    // Remove any stale host entries (old socket ids)
    for (const [id, p] of Object.entries(gameState.players)) {
      if (p.isHost && id !== socket.id) delete gameState.players[id];
    }
    gameState.players[socket.id] = { name: 'Host', score: 0, isHost: true };
    socket.emit('joinedAsHost', { categories: songsData.categories });
    sendHostState();
    broadcastState();
  });

  socket.on('joinDisplay', () => {
    gameState.displays.add(socket.id);
    sendDisplayState(socket.id);
    broadcastState();
  });

  socket.on('joinPlayer', (name) => {
    const cleanName = String(name).trim().slice(0, 20) || 'Gracz';
    gameState.players[socket.id] = { name: cleanName, score: 0, isHost: false };
    socket.emit('joinedAsPlayer', { name: cleanName });
    io.emit('playerJoined', { id: socket.id, name: cleanName });
    broadcastState();
  });

  // ── Host controls ───────────────────────────────────────────────────────────

  function isHost() { return !!gameState.players[socket.id]?.isHost; }

  socket.on('goToLobby', () => {
    if (!isHost()) return;
    clearInterval(gameState.timer);
    if (gameState.final.timer) clearInterval(gameState.final.timer);
    stopPointsTimer();
    audioCmd('reset');
    resetBuzz();
    gameState.phase = 'lobby';
    gameState.round = 0;
    gameState.currentSong = null;
    gameState.currentCategory = null;
    gameState.wrongAnswerers = [];
    gameState.usedSongs = {};
    gameState.round3 = { bids: {}, lowestBid: 8, lowestBidder: null, active: false, qualifiers: [], currentTurn: null, firstBidDone: false };
    gameState.final = { player: null, categoryId: null, songIndex: 0, timeLeft: 60, correctCount: 0, timer: null };
    // scores preserved
    broadcastState();
    sendHostState();
  });

  socket.on('startRound', (roundNum) => {
    if (!isHost()) return;
    gameState.phase = `round${roundNum}`;
    gameState.round = roundNum;
    gameState.pointsDirection = roundNum === 1 ? 'up' : 'down';
    gameState.points = roundNum === 1 ? 100 : 200;
    gameState.usedSongs = {};
    gameState.currentSong = null;
    gameState.currentCategory = null;
    gameState.wrongAnswerers = [];
    resetBuzz();
    stopPointsTimer();
    audioCmd('pause');
    broadcastState();
    sendHostState();
  });

  socket.on('cancelSong', () => {
    if (!isHost()) return;
    if (gameState.currentSong && gameState.currentCategory) {
      const cat = songsData.categories.find(c => c.id === gameState.currentCategory);
      const used = gameState.usedSongs[gameState.currentCategory];
      if (cat && used) {
        const idx = cat.songs.findIndex(s => s.title === gameState.currentSong.title);
        const pos = used.indexOf(idx);
        if (pos !== -1) used.splice(pos, 1);
      }
    }
    stopPointsTimer();
    audioCmd('reset');
    resetBuzz();
    gameState.wrongAnswerers = [];
    gameState.currentSong = null;
    gameState.currentCategory = null;
    broadcastState();
    sendHostState();
  });

  socket.on('selectCategory', ({ categoryId }) => {
    if (!isHost()) return;
    const song = getNextSong(categoryId);
    if (!song) { socket.emit('error', 'Brak piosenek w tej kategorii'); return; }
    gameState.currentCategory = categoryId;
    gameState.currentSong = song;
    gameState.points = gameState.round === 1 ? 100 : 200;
    gameState.wrongAnswerers = [];
    resetBuzz();
    stopPointsTimer();
    audioCmd('pause');
    if (song.audioFile) audioCmd('load', { file: song.audioFile });
    io.emit('categorySelected', {
      categoryId,
      categoryName: songsData.categories.find(c => c.id === categoryId)?.name
    });
    broadcastState();
    sendHostState();
  });

  socket.on('startMusic', () => {
    if (!isHost()) return;
    gameState.buzzLocked = false;
    gameState.buzzedPlayer = null;
    startPointsTimer();
    audioCmd('play');
    io.emit('musicStarted');
    broadcastState();
  });

  socket.on('stopMusic', () => {
    if (!isHost()) return;
    stopPointsTimer();
    audioCmd('pause');
    io.emit('musicStopped');
  });

  socket.on('buzz', () => {
    if (gameState.buzzLocked) return;
    if (!gameState.players[socket.id] || gameState.players[socket.id].isHost) return;
    if (gameState.wrongAnswerers.includes(socket.id)) return;
    if (['round1', 'round2'].includes(gameState.phase)) {
      gameState.buzzedPlayer = socket.id;
      gameState.buzzLocked = true;
      stopPointsTimer();
      audioCmd('pause');
      io.emit('playerBuzzed', { id: socket.id, name: gameState.players[socket.id].name });
      broadcastState();
      sendHostState();
    }
  });

  socket.on('correctAnswer', () => {
    if (!isHost()) return;
    const song = gameState.currentSong;
    if (gameState.buzzedPlayer && gameState.players[gameState.buzzedPlayer]) {
      gameState.players[gameState.buzzedPlayer].score += gameState.points;
      io.emit('answerResult', {
        correct: true,
        playerId: gameState.buzzedPlayer,
        playerName: gameState.players[gameState.buzzedPlayer].name,
        points: gameState.points
      });
    }
    if (song) io.emit('songReveal', { title: song.title, artist: song.artist, correct: true });
    resetBuzz();
    stopPointsTimer();
    audioCmd('reset');
    gameState.currentSong = null;
    gameState.currentCategory = null;
    gameState.wrongAnswerers = [];
    broadcastState();
    sendHostState();
  });

  socket.on('wrongAnswer', () => {
    if (!isHost()) return;
    const wrongId = gameState.buzzedPlayer;
    io.emit('answerResult', {
      correct: false,
      playerId: wrongId,
      playerName: gameState.players[wrongId]?.name
    });
    if (wrongId) gameState.wrongAnswerers.push(wrongId);
    gameState.buzzedPlayer = null;
    gameState.buzzLocked = false;

    // Check if all active players have answered wrong
    const activePlayers = Object.entries(gameState.players)
      .filter(([, p]) => !p.isHost)
      .map(([id]) => id);
    const allWrong = activePlayers.length > 0 &&
      activePlayers.every(id => gameState.wrongAnswerers.includes(id));

    if (allWrong) {
      const song = gameState.currentSong;
      if (song) io.emit('songReveal', { title: song.title, artist: song.artist, correct: false });
      stopPointsTimer();
      audioCmd('reset');
      gameState.currentSong = null;
      gameState.currentCategory = null;
      gameState.wrongAnswerers = [];
      broadcastState();
      sendHostState();
    } else {
      io.emit('buzzReset');
      broadcastState();
    }
  });

  // ── Round 3 ─────────────────────────────────────────────────────────────────

  socket.on('startRound3', () => {
    if (!isHost()) return;
    const ranked = Object.entries(gameState.players)
      .filter(([, p]) => !p.isHost)
      .map(([id, p]) => ({ id, name: p.name, score: p.score }))
      .sort((a, b) => b.score - a.score);
    if (ranked.length < 2) {
      socket.emit('gameError', 'Potrzeba co najmniej 2 graczy do rundy 3');
      return;
    }
    const secondScore = ranked[1].score;
    const eligible = ranked.filter(p => p.score >= secondScore);
    if (eligible.length === 2) {
      beginRound3(eligible[0].id, eligible[1].id);
    } else {
      socket.emit('tiebreakNeeded', {
        eligible: eligible.map(p => ({ id: p.id, name: p.name, score: p.score }))
      });
    }
  });

  socket.on('resolveRound3Tiebreak', ({ q1Id, q2Id }) => {
    if (!isHost()) return;
    beginRound3(q1Id, q2Id);
  });

  socket.on('startBidding', ({ categoryId }) => {
    if (!isHost()) return;
    const song = getNextSong(categoryId);
    if (!song) { socket.emit('error', 'Brak piosenek'); return; }
    gameState.currentSong = song;
    gameState.currentCategory = categoryId;
    const { qualifiers } = gameState.round3;
    gameState.round3 = {
      bids: {}, lowestBid: 8, lowestBidder: null, active: true,
      qualifiers, currentTurn: qualifiers[0], firstBidDone: false
    };
    audioCmd('pause');
    if (song.audioFile) audioCmd('load', { file: song.audioFile });
    io.emit('biddingStarted', {
      categoryId,
      categoryName: songsData.categories.find(c => c.id === categoryId)?.name
    });
    broadcastState();
    sendHostState();
  });

  socket.on('placeBid', (seconds) => {
    if (gameState.phase !== 'round3' || !gameState.round3.active) return;
    if (!gameState.round3.qualifiers.includes(socket.id)) return;
    if (gameState.round3.currentTurn !== socket.id) return;
    const bid = parseInt(seconds);
    if (bid < 1 || bid > 7) return;
    if (bid >= gameState.round3.lowestBid) return;
    gameState.round3.bids[socket.id] = bid;
    gameState.round3.lowestBid = bid;
    gameState.round3.lowestBidder = socket.id;
    gameState.round3.firstBidDone = true;
    const [q1, q2] = gameState.round3.qualifiers;
    gameState.round3.currentTurn = socket.id === q1 ? q2 : q1;
    io.emit('bidPlaced', { playerId: socket.id, playerName: gameState.players[socket.id]?.name, seconds: bid });
    broadcastState();
    sendHostState();
  });

  socket.on('passBid', () => {
    if (gameState.phase !== 'round3' || !gameState.round3.active) return;
    if (!gameState.round3.qualifiers.includes(socket.id)) return;
    if (gameState.round3.currentTurn !== socket.id) return;
    if (!gameState.round3.firstBidDone) return; // player 1 must bid first
    gameState.round3.active = false;
    const winner = gameState.round3.lowestBidder;
    io.emit('biddingClosed', {
      winner: winner ? { id: winner, name: gameState.players[winner]?.name } : null,
      seconds: gameState.round3.lowestBid
    });
    broadcastState();
    sendHostState();
  });

  socket.on('closeBidding', () => {
    if (!isHost()) return;
    gameState.round3.active = false;
    const winner = gameState.round3.lowestBidder;
    io.emit('biddingClosed', {
      winner: winner ? { id: winner, name: gameState.players[winner]?.name } : null,
      seconds: gameState.round3.lowestBid
    });
    broadcastState();
  });

  socket.on('playAudioSeconds', (seconds) => {
    if (!isHost()) return;
    const s = parseInt(seconds);
    if (s >= 1 && s <= 7) audioCmd('playSeconds', { seconds: s });
  });

  socket.on('round3CorrectAnswer', () => {
    if (!isHost()) return;
    const winner = gameState.round3.lowestBidder;
    if (winner && gameState.players[winner]) {
      gameState.players[winner].score += 200;
      io.emit('answerResult', { correct: true, playerId: winner, playerName: gameState.players[winner].name, points: 200 });
    }
    audioCmd('reset');
    broadcastState();
    sendHostState();
  });

  socket.on('round3WrongAnswer', () => {
    if (!isHost()) return;
    const loser = gameState.round3.lowestBidder;
    io.emit('answerResult', { correct: false, playerId: loser, playerName: gameState.players[loser]?.name });
    audioCmd('reset');
    const bids = Object.entries(gameState.round3.bids)
      .filter(([id]) => id !== loser)
      .sort((a, b) => a[1] - b[1]);
    if (bids.length > 0) {
      const [nextId, nextBid] = bids[0];
      gameState.round3.lowestBidder = nextId;
      gameState.round3.lowestBid = nextBid;
      io.emit('nextBidder', { playerId: nextId, playerName: gameState.players[nextId]?.name, seconds: nextBid });
    }
    broadcastState();
    sendHostState();
  });

  // ── Final ────────────────────────────────────────────────────────────────────

  socket.on('startFinal', ({ playerId, categoryId }) => {
    if (!isHost()) return;
    gameState.phase = 'final';
    gameState.round = 4;
    gameState.final = { player: playerId, categoryId, songIndex: 0, timeLeft: 60, correctCount: 0, timer: null };
    const cat = songsData.categories.find(c => c.id === categoryId);
    gameState.currentSong = cat?.songs[0] || null;
    if (gameState.currentSong?.audioFile) audioCmd('load', { file: gameState.currentSong.audioFile });
    io.emit('finalStarted', {
      player: { id: playerId, name: gameState.players[playerId]?.name },
      categoryName: cat?.name
    });
    broadcastState();
    sendHostState();
    gameState.final.timer = setInterval(() => {
      gameState.final.timeLeft--;
      io.emit('finalTimer', gameState.final.timeLeft);
      if (gameState.final.timeLeft <= 0) { clearInterval(gameState.final.timer); endFinal(); }
    }, 1000);
  });

  socket.on('finalCorrect', () => {
    if (!isHost()) return;
    if (gameState.final.player && gameState.players[gameState.final.player]) {
      gameState.players[gameState.final.player].score += 100;
    }
    gameState.final.correctCount++;
    gameState.final.songIndex++;
    const cat = songsData.categories.find(c => c.id === gameState.final.categoryId);
    gameState.currentSong = cat?.songs[gameState.final.songIndex] || null;
    if (gameState.currentSong?.audioFile) {
      audioCmd('loadAndPlay', { file: gameState.currentSong.audioFile });
    } else {
      audioCmd('reset');
    }
    io.emit('finalSongResult', { correct: true, correctCount: gameState.final.correctCount });
    broadcastState();
    sendHostState();
  });

  socket.on('finalSkip', () => {
    if (!isHost()) return;
    gameState.final.songIndex++;
    const cat = songsData.categories.find(c => c.id === gameState.final.categoryId);
    gameState.currentSong = cat?.songs[gameState.final.songIndex] || null;
    if (gameState.currentSong?.audioFile) {
      audioCmd('loadAndPlay', { file: gameState.currentSong.audioFile });
    } else {
      audioCmd('reset');
    }
    io.emit('finalSongResult', { correct: false, correctCount: gameState.final.correctCount });
    broadcastState();
    sendHostState();
  });

  socket.on('endFinal', () => {
    if (!isHost()) return;
    clearInterval(gameState.final.timer);
    endFinal();
  });

  function endFinal() {
    gameState.phase = 'gameover';
    audioCmd('pause');
    const rankings = Object.entries(gameState.players)
      .filter(([, p]) => !p.isHost)
      .map(([id, p]) => ({ id, name: p.name, score: p.score }))
      .sort((a, b) => b.score - a.score);
    io.emit('gameOver', { rankings, finalCorrect: gameState.final.correctCount });
    broadcastState();
  }

  socket.on('resetGame', () => {
    if (!isHost()) return;
    clearInterval(gameState.timer);
    clearInterval(gameState.final.timer);
    Object.keys(gameState.players).forEach(id => {
      if (!gameState.players[id].isHost) gameState.players[id].score = 0;
    });
    gameState.phase = 'lobby';
    gameState.round = 0;
    gameState.currentSong = null;
    gameState.currentCategory = null;
    gameState.buzzedPlayer = null;
    gameState.buzzLocked = false;
    gameState.wrongAnswerers = [];
    gameState.points = 100;
    gameState.usedSongs = {};
    gameState.round3 = { bids: {}, lowestBid: 8, lowestBidder: null, active: false, qualifiers: [], currentTurn: null, firstBidDone: false };
    gameState.final = { player: null, categoryId: null, songIndex: 0, timeLeft: 60, correctCount: 0, timer: null };
    audioCmd('reset');
    broadcastState();
    sendHostState();
  });

  socket.on('disconnect', () => {
    gameState.displays.delete(socket.id);
    if (gameState.players[socket.id]) {
      const wasHost = gameState.players[socket.id].isHost;
      const name = gameState.players[socket.id].name;
      delete gameState.players[socket.id];
      if (!wasHost) {
        io.emit('playerLeft', { id: socket.id, name });
        broadcastState();
      }
    }
  });
});

function resetStateForTesting() {
  clearInterval(gameState.timer);
  if (gameState.final.timer) clearInterval(gameState.final.timer);
  gameState.phase = 'lobby';
  gameState.players = {};
  gameState.displays = new Set();
  gameState.round = 0;
  gameState.currentCategory = null;
  gameState.currentSong = null;
  gameState.buzzedPlayer = null;
  gameState.buzzLocked = false;
  gameState.wrongAnswerers = [];
  gameState.timer = null;
  gameState.points = 100;
  gameState.pointsDirection = 'up';
  gameState.round3 = { bids: {}, lowestBid: 8, lowestBidder: null, active: false, qualifiers: [], currentTurn: null, firstBidDone: false };
  gameState.final = { player: null, categoryId: null, songIndex: 0, timeLeft: 60, correctCount: 0, timer: null };
  gameState.usedSongs = {};
}

function setPlayerScoreForTesting(socketId, score) {
  if (gameState.players[socketId]) gameState.players[socketId].score = score;
}

function getSongsData() { return songsData; }

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => {
    console.log(`Jaka to melodia? → http://localhost:${PORT}`);
    console.log(`Host   → http://localhost:${PORT}/host.html`);
    console.log(`Ekran  → http://localhost:${PORT}/display.html`);
    console.log(`Gracze → http://localhost:${PORT}`);
  });
}

module.exports = { server, resetStateForTesting, setPlayerScoreForTesting, getSongsData };
