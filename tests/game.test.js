/**
 * Integration tests for Jaka to melodia?
 * Run: npm test
 *
 * Covers:
 *  1. Buzz locking with 5 players
 *  2. Wrong-answer player stays blocked, others can still buzz
 *  3. Round 3: top-2 qualify without tiebreak
 *  4. Round 3: tie triggers tiebreakNeeded, host resolves it
 *  5. Round 3: only qualifiers can bid, turn order enforced
 *  6. Round 3: PAS closes bidding for the passer's opponent
 */

jest.setTimeout(10000);

const Client = require('socket.io-client');
const { server, resetStateForTesting, setPlayerScoreForTesting, getSongsData } = require('../server');

let PORT;
let activeClients = [];

// ── Lifecycle ─────────────────────────────────────────────────────────────────

beforeAll(done => {
  server.listen(0, () => {
    PORT = server.address().port;
    done();
  });
});

afterAll(async () => {
  activeClients.forEach(c => { try { c.disconnect(); } catch (_) {} });
  await delay(200);
  await new Promise(done => server.close(done));
});

beforeEach(done => {
  resetStateForTesting();
  activeClients.forEach(c => { try { c.disconnect(); } catch (_) {} });
  activeClients = [];
  setTimeout(done, 60); // let disconnects propagate
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function mkClient() {
  const c = Client(`http://localhost:${PORT}`, { forceNew: true, transports: ['websocket'] });
  activeClients.push(c);
  return c;
}

function waitFor(client, event, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout waiting for "${event}"`)), ms);
    client.once(event, data => { clearTimeout(t); resolve(data); });
  });
}

const delay = ms => new Promise(r => setTimeout(r, ms));

async function joinHost() {
  const c = mkClient();
  const ready = waitFor(c, 'joinedAsHost');
  c.on('connect', () => c.emit('joinHost'));
  await ready;
  return c;
}

async function joinPlayer(name) {
  const c = mkClient();
  const ready = waitFor(c, 'joinedAsPlayer');
  c.on('connect', () => c.emit('joinPlayer', name));
  await ready;
  return c;
}

async function setup5Players() {
  const host = await joinHost();
  const players = await Promise.all(
    ['Ania', 'Bartek', 'Celina', 'Dawid', 'Ewa'].map(n => joinPlayer(n))
  );
  await delay(50);
  return { host, players };
}

function firstCategoryId() {
  return getSongsData().categories[0].id;
}

// ── Suite 1: Buzz locking ─────────────────────────────────────────────────────

describe('Buzz locking – 5 players', () => {
  test('first buzz locks all other players out', async () => {
    const { host, players } = await setup5Players();

    host.emit('startRound', 1);
    await delay(50);
    host.emit('selectCategory', { categoryId: firstCategoryId() });
    await delay(50);
    host.emit('startMusic');
    await delay(50);

    // Ania (players[0]) buzzes; capture the resulting gameState on Bartek (players[1])
    const stateP = waitFor(players[1], 'gameState');
    players[0].emit('buzz');
    const state = await stateP;

    expect(state.buzzLocked).toBe(true);
    expect(state.buzzedPlayer).not.toBeNull();
    expect(state.buzzedPlayer.name).toBe('Ania');

    // Drain the original playerBuzzed event that may still be in-flight to other sockets
    await delay(150);

    // Bartek, Celina, Dawid, Ewa all try to buzz – none should generate a new playerBuzzed
    let spurious = false;
    players.slice(1).forEach(p => p.once('playerBuzzed', () => { spurious = true; }));
    players.slice(1).forEach(p => p.emit('buzz'));
    await delay(200);

    expect(spurious).toBe(false);
  });

  test('after wrong answer wrong-answerer is blocked, others can buzz', async () => {
    const { host, players } = await setup5Players();

    host.emit('startRound', 1);
    await delay(50);
    host.emit('selectCategory', { categoryId: firstCategoryId() });
    await delay(50);
    host.emit('startMusic');
    await delay(50);

    // Ania buzzes and gets it wrong
    players[0].emit('buzz');
    await delay(100);
    const stateAfterWrong = waitFor(players[1], 'gameState');
    host.emit('wrongAnswer');
    const state = await stateAfterWrong;

    // Ania should be in wrongAnswerers
    expect(state.wrongAnswerers).toContain(players[0].id);
    // Bartek should NOT be blocked
    expect(state.wrongAnswerers).not.toContain(players[1].id);

    // Bartek can now buzz
    const buzzedP = waitFor(players[2], 'playerBuzzed');
    players[1].emit('buzz');
    const buzzed = await buzzedP;
    expect(buzzed.name).toBe('Bartek');

    // Ania tries to buzz again – no new playerBuzzed for others
    let aniaRebuzz = false;
    players[2].once('playerBuzzed', () => { aniaRebuzz = true; });
    players[0].emit('buzz');
    await delay(150);
    expect(aniaRebuzz).toBe(false);
  });
});

// ── Suite 2: Round 3 qualification ───────────────────────────────────────────

describe('Round 3 qualification', () => {
  test('clear top-2: round 3 starts directly with correct qualifiers', async () => {
    const { host, players } = await setup5Players();

    // Scores: Ania=500, Bartek=400, Celina=300, Dawid=200, Ewa=100
    [500, 400, 300, 200, 100].forEach((s, i) => setPlayerScoreForTesting(players[i].id, s));

    const stateP = waitFor(players[0], 'gameState');
    host.emit('startRound3');
    const state = await stateP;

    expect(state.phase).toBe('round3');
    expect(state.round3.qualifiers).toHaveLength(2);
    expect(state.round3.qualifiers).toContain(players[0].id); // Ania – 500 pkt
    expect(state.round3.qualifiers).toContain(players[1].id); // Bartek – 400 pkt
    // Higher scorer bids first
    expect(state.round3.currentTurn).toBe(players[0].id);
  });

  test('tie for 2nd place: host receives tiebreakNeeded with all eligible', async () => {
    const { host, players } = await setup5Players();

    // Ania=500, Bartek=300, Celina=300, Dawid=200, Ewa=100  → remis B/C na 2. miejscu
    setPlayerScoreForTesting(players[0].id, 500);
    setPlayerScoreForTesting(players[1].id, 300);
    setPlayerScoreForTesting(players[2].id, 300);
    setPlayerScoreForTesting(players[3].id, 200);
    setPlayerScoreForTesting(players[4].id, 100);

    const tieP = waitFor(host, 'tiebreakNeeded');
    host.emit('startRound3');
    const { eligible } = await tieP;

    // Eligible: Ania(500) + Bartek(300) + Celina(300) = wszyscy >= secondScore(300)
    expect(eligible).toHaveLength(3);
    const eligibleIds = eligible.map(p => p.id);
    expect(eligibleIds).toContain(players[0].id);
    expect(eligibleIds).toContain(players[1].id);
    expect(eligibleIds).toContain(players[2].id);
  });

  test('host resolves tiebreak: chosen players qualify, others do not', async () => {
    const { host, players } = await setup5Players();

    setPlayerScoreForTesting(players[0].id, 500);
    setPlayerScoreForTesting(players[1].id, 300);
    setPlayerScoreForTesting(players[2].id, 300);
    setPlayerScoreForTesting(players[3].id, 200);
    setPlayerScoreForTesting(players[4].id, 100);

    const tieP = waitFor(host, 'tiebreakNeeded');
    host.emit('startRound3');
    await tieP;

    // Host picks Ania (500) + Bartek (300), excludes Celina (300)
    const stateP = waitFor(players[0], 'gameState');
    host.emit('resolveRound3Tiebreak', { q1Id: players[0].id, q2Id: players[1].id });
    const state = await stateP;

    expect(state.phase).toBe('round3');
    expect(state.round3.qualifiers).toContain(players[0].id);
    expect(state.round3.qualifiers).toContain(players[1].id);
    expect(state.round3.qualifiers).not.toContain(players[2].id); // Celina nie zakwalifikowała
  });
});

// ── Suite 3: Turn-based bidding ───────────────────────────────────────────────

describe('Round 3 – turowa licytacja', () => {
  async function startRound3With2Players() {
    const { host, players } = await setup5Players();
    // Ania=500, Bartek=400, rest lower
    [500, 400, 300, 200, 100].forEach((s, i) => setPlayerScoreForTesting(players[i].id, s));

    const stateP = waitFor(players[0], 'gameState');
    host.emit('startRound3');
    await stateP;

    host.emit('startBidding', { categoryId: firstCategoryId() });
    await delay(100);

    return { host, players };
  }

  test('non-qualifier cannot bid', async () => {
    const { host, players } = await startRound3With2Players();

    // Celina (players[2], non-qualifier) tries to bid
    let bidAccepted = false;
    players[0].once('bidPlaced', () => { bidAccepted = true; });
    players[2].emit('placeBid', 5);
    await delay(150);

    expect(bidAccepted).toBe(false);
  });

  test('q2 cannot bid before q1 (wrong turn)', async () => {
    const { host, players } = await startRound3With2Players();

    // Bartek (q2) tries to bid before Ania (q1)
    let bidAccepted = false;
    players[0].once('bidPlaced', () => { bidAccepted = true; });
    players[1].emit('placeBid', 5);
    await delay(150);

    expect(bidAccepted).toBe(false);
  });

  test('q1 bids, turn switches to q2', async () => {
    const { players } = await startRound3With2Players();

    const bidP = waitFor(players[1], 'bidPlaced');
    players[0].emit('placeBid', 5); // Ania bids 5s
    const bid = await bidP;

    expect(bid.playerId).toBe(players[0].id);
    expect(bid.seconds).toBe(5);

    // Now it should be Bartek's turn
    const stateP = waitFor(players[1], 'gameState');
    players[0].emit('placeBid', 3); // Ania tries again – should be rejected
    // No gameState should arrive from that bid (wrong turn)
    await delay(150);
    // If a gameState DID arrive from Ania's bid, currentTurn would be players[0] again
    // We just check Bartek can bid
    const bidP2 = waitFor(players[0], 'bidPlaced');
    players[1].emit('placeBid', 3); // Bartek bids 3s
    const bid2 = await bidP2;
    expect(bid2.playerId).toBe(players[1].id);
    expect(bid2.seconds).toBe(3);
  });

  test('q1 cannot PAS before first bid', async () => {
    const { host, players } = await startRound3With2Players();

    let closedEarly = false;
    players[1].once('biddingClosed', () => { closedEarly = true; });
    players[0].emit('passBid'); // Ania tries to pass before bidding
    await delay(150);

    expect(closedEarly).toBe(false);
  });

  test('q2 PAS closes bidding: q1 wins with their bid', async () => {
    const { host, players } = await startRound3With2Players();

    // Ania bids 4s
    players[0].emit('placeBid', 4);
    await delay(100);

    // Bartek passes
    const closedP = waitFor(players[0], 'biddingClosed');
    players[1].emit('passBid');
    const closed = await closedP;

    expect(closed.winner).not.toBeNull();
    expect(closed.winner.id).toBe(players[0].id); // Ania wins
    expect(closed.seconds).toBe(4);
  });
});
