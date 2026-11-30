import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { SPYBANDS_RULES, type ClientMessage, type ServerMessage, type SpybandsRoundResultsDTO, type SpybandsRoundStateDTO } from "@headbands/shared";
import { LobbyManager } from "../src/LobbyManager.js";
import { attachWsServer } from "../src/wsServer.js";
import { baseCategories } from "../src/baseCategories.js";

const LOCK_IN_MS = 200;
const GUESS_MS = 200;
const GRACE_MS = 150;

let wss: WebSocketServer;
let url: string;

before(async () => {
  wss = new WebSocketServer({ port: 0 });
  await once(wss, "listening");
  attachWsServer(wss, new LobbyManager({ spyLockInMs: LOCK_IN_MS, spyGuessMs: GUESS_MS }), { reconnectGraceMs: GRACE_MS });
  url = `ws://localhost:${(wss.address() as AddressInfo).port}`;
});

after(() => {
  for (const client of wss.clients) client.terminate();
  wss.close();
});

interface Client {
  name: string;
  ws: WebSocket;
  messages: ServerMessage[];
  playerId: string;
}

async function connect(name: string): Promise<Client> {
  const ws = new WebSocket(url);
  const messages: ServerMessage[] = [];
  ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await once(ws, "open");
  return { name, ws, messages, playerId: "" };
}

function send(client: Client, message: ClientMessage): void {
  client.ws.send(JSON.stringify(message));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function latest<T extends ServerMessage["type"]>(client: Client, type: T): Extract<ServerMessage, { type: T }> {
  const found = client.messages.findLast((m) => m.type === type);
  assert.ok(found, `expected a ${type} message for ${client.name}`);
  return found as Extract<ServerMessage, { type: T }>;
}

function round(client: Client): SpybandsRoundStateDTO {
  const r = latest(client, "roundState").round;
  assert.equal(r.mode, "spybands");
  return r;
}

function results(client: Client): SpybandsRoundResultsDTO {
  const r = latest(client, "roundResults").results;
  assert.equal(r.mode, "spybands");
  return r;
}

function phase(client: Client) {
  return latest(client, "lobbyState").lobby.phase;
}

/** A Spybands lobby with `count` players, leader first, set up but not started. */
async function spybandsLobby(count: number): Promise<Client[]> {
  const leader = await connect("P1");
  send(leader, { type: "createLobby", playerName: "P1" });
  await wait(30);
  const joined = latest(leader, "joined");
  leader.playerId = joined.playerId;
  const clients = [leader];
  for (let i = 2; i <= count; i++) {
    const c = await connect(`P${i}`);
    send(c, { type: "joinLobby", code: joined.lobby.code, playerName: `P${i}` });
    await wait(30);
    c.playerId = latest(c, "joined").playerId;
    clients.push(c);
  }
  send(leader, { type: "updateSettings", settings: { gameMode: "spybands", categoryIds: [baseCategories[0].id], rounds: 2 } });
  await wait(30);
  return clients;
}

async function startRound(clients: Client[]): Promise<{ spy: Client; others: Client[] }> {
  send(clients[0], { type: "startRound" });
  await wait(50);
  const spy = clients.find((c) => round(c).isSpy);
  assert.ok(spy, "someone should be the spy");
  return { spy, others: clients.filter((c) => c !== spy) };
}

async function everyoneReady(clients: Client[]): Promise<void> {
  for (const c of clients) send(c, { type: "spyReady", ready: true });
  await wait(50);
}

test("Spybands needs at least 3 players", async () => {
  const [leader] = await spybandsLobby(2);
  send(leader, { type: "startRound" });
  await wait(30);
  assert.equal(latest(leader, "error").message, "Spybands needs at least 3 players");
  assert.equal(phase(leader), "lobby");
});

test("exactly one spy, who can't see the shared card that everyone else sees", async () => {
  const clients = await spybandsLobby(4);
  const { spy, others } = await startRound(clients);

  assert.equal(round(spy).card, null);
  const card = round(others[0]).card;
  assert.ok(card);
  for (const c of others) {
    assert.equal(round(c).isSpy, false);
    assert.equal(round(c).card, card);
  }
  assert.equal(round(spy).stage, "choosing");
  assert.equal(round(spy).majority, 3);
});

test("a card swap needs more than half the players, resets readiness, and picks a different spy", async () => {
  const clients = await spybandsLobby(4);
  const { spy, others } = await startRound(clients);
  const firstCard = round(others[0]).card;

  send(clients[3], { type: "spyReady", ready: true });
  send(clients[0], { type: "spyVoteSwap", vote: true });
  send(clients[1], { type: "spyVoteSwap", vote: true });
  await wait(50);
  // 2 of 4 is exactly half, not more than half.
  assert.equal(round(others[0]).card, firstCard);
  assert.equal(round(clients[0]).players.filter((p) => p.votedSwap).length, 2);

  send(clients[2], { type: "spyVoteSwap", vote: true });
  await wait(50);
  const newSpy = clients.find((c) => round(c).isSpy)!;
  const secondCard = round(newSpy === others[0] ? clients.find((c) => c !== newSpy && !round(c).isSpy)! : others[0]).card;
  assert.notEqual(secondCard, firstCard);
  for (const p of round(clients[0]).players) {
    assert.equal(p.votedSwap, false);
    assert.equal(p.ready, false);
  }
  // The spy was re-rolled: it's still exactly one spy, and it isn't the old spy.
  assert.notEqual(newSpy, spy, "a swap must never keep the same spy");
  assert.equal(clients.filter((c) => round(c).isSpy).length, 1);
  // Every non-spy sees the new card; the new spy doesn't.
  for (const c of clients) {
    if (c === newSpy) assert.equal(round(c).card, null);
    else assert.equal(round(c).card, secondCard);
  }
  // The old spy is back among the informed players.
  assert.ok(round(spy).card, "the old spy sees the new card");
});

test("voting to swap takes back a ready, and readying takes back a swap vote", async () => {
  const clients = await spybandsLobby(3);
  await startRound(clients);
  const me = () => round(clients[0]).players.find((p) => p.id === clients[0].playerId)!;

  send(clients[0], { type: "spyReady", ready: true });
  await wait(30);
  assert.deepEqual([me().ready, me().votedSwap], [true, false]);

  send(clients[0], { type: "spyVoteSwap", vote: true });
  await wait(30);
  assert.deepEqual([me().ready, me().votedSwap], [false, true]);

  send(clients[0], { type: "spyReady", ready: true });
  await wait(30);
  assert.deepEqual([me().ready, me().votedSwap], [true, false]);
});

test("voting only opens once everyone is ready", async () => {
  const clients = await spybandsLobby(3);
  await startRound(clients);

  send(clients[0], { type: "spyAccuse", targetId: clients[1].playerId });
  await wait(30);
  assert.equal(latest(clients[0], "error").message, "Voting hasn't started yet");

  send(clients[0], { type: "spyReady", ready: true });
  send(clients[1], { type: "spyReady", ready: true });
  await wait(30);
  assert.equal(round(clients[0]).stage, "choosing");

  send(clients[2], { type: "spyReady", ready: true });
  await wait(30);
  assert.equal(round(clients[0]).stage, "voting");

  send(clients[0], { type: "spyVoteSwap", vote: true });
  await wait(30);
  assert.equal(latest(clients[0], "error").message, "The card is already locked in");
});

test("a majority vote on the spy counts down, then reveals roles and the card to the spy", async () => {
  const clients = await spybandsLobby(4);
  const { spy, others } = await startRound(clients);
  const card = round(others[0]).card;
  await everyoneReady(clients);

  for (const c of others) send(c, { type: "spyAccuse", targetId: spy.playerId });
  await wait(30);
  const lockIn = round(spy).lockIn;
  assert.equal(lockIn?.targetId, spy.playerId);
  assert.ok(lockIn.remainingMs > 0 && lockIn.remainingMs <= LOCK_IN_MS);
  assert.equal(phase(spy), "round");

  await wait(LOCK_IN_MS + 50);
  assert.equal(phase(spy), "results");
  const r = results(spy);
  assert.equal(r.outcome, "caught");
  assert.equal(r.card, card);
  assert.equal(r.spyName, spy.name);
  assert.equal(r.accusedName, spy.name);
  const spyRow = r.players.find((p) => p.playerId === spy.playerId)!;
  assert.deepEqual([spyRow.isSpy, spyRow.votesReceived, spyRow.pointsAwarded], [true, 3, 0]);
  for (const c of others) {
    const row = r.players.find((p) => p.playerId === c.playerId)!;
    assert.deepEqual([row.isSpy, row.pointsAwarded], [false, 1]);
  }
  const scores = new Map(latest(spy, "lobbyState").lobby.players.map((p) => [p.id, p.score]));
  assert.equal(scores.get(spy.playerId), 0);
  for (const c of others) assert.equal(scores.get(c.playerId), 1);
});

test("voting out an innocent player lets the spy escape with 2 points", async () => {
  const clients = await spybandsLobby(3);
  const { spy, others } = await startRound(clients);
  await everyoneReady(clients);

  const [innocent, other] = others;
  send(spy, { type: "spyAccuse", targetId: innocent.playerId });
  send(other, { type: "spyAccuse", targetId: innocent.playerId });
  await wait(LOCK_IN_MS + 80);

  const r = results(spy);
  assert.equal(r.outcome, "escaped");
  assert.equal(r.accusedName, innocent.name);
  assert.equal(r.players.find((p) => p.playerId === spy.playerId)!.pointsAwarded, 2);
  for (const c of others) assert.equal(r.players.find((p) => p.playerId === c.playerId)!.pointsAwarded, 0);
});

test("losing the majority during the countdown cancels it", async () => {
  const clients = await spybandsLobby(3);
  await startRound(clients);
  await everyoneReady(clients);

  send(clients[0], { type: "spyAccuse", targetId: clients[2].playerId });
  send(clients[1], { type: "spyAccuse", targetId: clients[2].playerId });
  await wait(30);
  assert.equal(round(clients[0]).lockIn?.targetId, clients[2].playerId);

  send(clients[1], { type: "spyAccuse", targetId: null });
  await wait(30);
  assert.equal(round(clients[0]).lockIn, null);

  await wait(LOCK_IN_MS + 50);
  assert.equal(phase(clients[0]), "round");
});

test("nobody can vote for themselves", async () => {
  const clients = await spybandsLobby(3);
  await startRound(clients);
  await everyoneReady(clients);

  send(clients[0], { type: "spyAccuse", targetId: clients[0].playerId });
  await wait(30);
  assert.equal(latest(clients[0], "error").message, "You can't vote for yourself");
});

test("the round is called off with no points if the spy leaves for good", async () => {
  const clients = await spybandsLobby(4);
  const { spy, others } = await startRound(clients);

  spy.ws.terminate();
  await wait(GRACE_MS + 80);

  assert.equal(phase(others[0]), "results");
  const r = results(others[0]);
  assert.equal(r.outcome, "spyLeft");
  assert.equal(r.spyName, spy.name);
  assert.ok(r.players.every((p) => p.pointsAwarded === 0));
});

test("an innocent player leaving shrinks the majority, which can finish a pending swap", async () => {
  const clients = await spybandsLobby(4);
  const { spy, others } = await startRound(clients);
  const firstCard = round(others[0]).card;
  const [a, b, leaver] = others;

  send(a, { type: "spyVoteSwap", vote: true });
  send(spy, { type: "spyVoteSwap", vote: true });
  await wait(30);
  assert.equal(round(a).card, firstCard);

  // 2 of 3 remaining is a majority.
  leaver.ws.terminate();
  await wait(GRACE_MS + 80);
  assert.equal(phase(a), "round");
  assert.equal(round(a).majority, 2);
  // The swap went through, which also re-rolled the spy: a and b see the new card
  // unless one of them became the spy.
  const newSpy = clients.find((c) => round(c).isSpy)!;
  assert.notEqual(newSpy, spy);
  for (const c of [a, b]) {
    if (c !== newSpy) assert.notEqual(round(c).card, firstCard);
  }
});

test("the round is called off if it drops below 3 players", async () => {
  const clients = await spybandsLobby(3);
  const { spy, others } = await startRound(clients);

  others[0].ws.terminate();
  await wait(GRACE_MS + 80);
  assert.equal(phase(spy), "results");
  assert.equal(results(spy).outcome, "tooFewPlayers");
});

test("the game mode can't change mid-game", async () => {
  const clients = await spybandsLobby(3);
  const { spy, others } = await startRound(clients);
  await everyoneReady(clients);
  for (const c of others) send(c, { type: "spyAccuse", targetId: spy.playerId });
  await wait(LOCK_IN_MS + 80);
  assert.equal(phase(clients[0]), "results");

  send(clients[0], { type: "updateSettings", settings: { gameMode: "headbands" } });
  await wait(30);
  assert.equal(latest(clients[0], "error").message, "Can't switch game modes in the middle of a game");

  // The next round is still Spybands, and play again frees the mode up.
  send(clients[0], { type: "startRound" });
  await wait(50);
  assert.equal(round(clients[0]).roundNumber, 2);
  assert.equal(round(clients[0]).stage, "choosing");
});

test("a resumed spy still can't see the card", async () => {
  const clients = await spybandsLobby(3);
  const { spy } = await startRound(clients);
  const { playerId, token } = latest(spy, "joined");
  const code = latest(spy, "lobbyState").lobby.code;

  const spyAgain = await connect(spy.name);
  send(spyAgain, { type: "resumeSession", code, playerId, token });
  await wait(50);
  const resumed = latest(spyAgain, "resumed");
  assert.equal(resumed.round?.mode, "spybands");
  assert.equal(resumed.round.isSpy, true);
  assert.equal(resumed.round.card, null);
});

function lastError(client: Client): string | undefined {
  return client.messages.findLast((m) => m.type === "error")?.message;
}

test("a spy who guesses the card sees it, freezes the vote, and wins 4 points by claiming it", async () => {
  const clients = await spybandsLobby(3);
  const { spy, others } = await startRound(clients);
  const card = round(others[0]).card;
  await everyoneReady(clients);
  send(others[0], { type: "spyAccuse", targetId: others[1].playerId });
  await wait(30);

  send(spy, { type: "spyStartGuess" });
  await wait(30);
  assert.equal(round(spy).card, card);
  assert.ok(round(others[0]).guess!.remainingMs > 0);

  // Nobody can vote while the spy is guessing, so this majority never forms.
  send(others[1], { type: "spyAccuse", targetId: others[0].playerId });
  send(spy, { type: "spyAccuse", targetId: others[0].playerId });
  await wait(30);
  assert.equal(lastError(others[1]), "The spy is guessing the card");
  assert.equal(round(others[0]).lockIn, null);

  send(spy, { type: "spyFinishGuess", correct: true });
  await wait(30);
  const r = results(spy);
  assert.equal(r.outcome, "spyGuessed");
  assert.equal(r.accusedName, null);
  assert.equal(r.players.find((p) => p.playerId === spy.playerId)!.pointsAwarded, SPYBANDS_RULES.pointsForSpyGuessing);
  for (const c of others) assert.equal(r.players.find((p) => p.playerId === c.playerId)!.pointsAwarded, 0);
});

test("a spy who misses the card gives everyone else a point", async () => {
  const clients = await spybandsLobby(3);
  const { spy, others } = await startRound(clients);
  await everyoneReady(clients);

  send(spy, { type: "spyStartGuess" });
  await wait(30);
  send(spy, { type: "spyFinishGuess", correct: false });
  await wait(30);
  const r = results(spy);
  assert.equal(r.outcome, "spyMissed");
  assert.equal(r.players.find((p) => p.playerId === spy.playerId)!.pointsAwarded, 0);
  for (const c of others) assert.equal(r.players.find((p) => p.playerId === c.playerId)!.pointsAwarded, 1);
});

test("a spy who runs out of time to claim the guess misses it", async () => {
  const clients = await spybandsLobby(3);
  const { spy } = await startRound(clients);
  await everyoneReady(clients);

  send(spy, { type: "spyStartGuess" });
  await wait(30);
  assert.equal(phase(spy), "round");
  await wait(GUESS_MS + 50);
  assert.equal(phase(spy), "results");
  assert.equal(results(spy).outcome, "spyMissed");
});

test("only the spy can guess, only while voting, and not once a vote is locking in", async () => {
  const clients = await spybandsLobby(3);
  const { spy, others } = await startRound(clients);

  send(spy, { type: "spyStartGuess" });
  await wait(30);
  assert.equal(lastError(spy), "Voting hasn't started yet");
  await everyoneReady(clients);

  send(others[0], { type: "spyStartGuess" });
  await wait(30);
  assert.equal(lastError(others[0]), "Only the spy can guess the card");
  send(others[0], { type: "spyFinishGuess", correct: true });
  await wait(30);
  assert.equal(lastError(others[0]), "You're not guessing the card");

  for (const c of others) send(c, { type: "spyAccuse", targetId: spy.playerId });
  await wait(30);
  send(spy, { type: "spyStartGuess" });
  await wait(30);
  assert.equal(lastError(spy), "Too late, the vote is locking in");
  assert.equal(round(spy).card, null);
});

test("everyone sees the same 20 possible cards, with the real card among them", async () => {
  const clients = await spybandsLobby(3);
  const { spy, others } = await startRound(clients);
  const card = round(others[0]).card!;

  const candidates = round(spy).candidates;
  assert.equal(candidates.length, SPYBANDS_RULES.spyCandidates);
  assert.equal(new Set(candidates).size, candidates.length);
  assert.ok(candidates.includes(card));
  for (const c of others) assert.deepEqual(round(c).candidates, candidates);

  // A swap changes the card and re-rolls the spy, so the list is rebuilt around the new one.
  for (const c of clients) send(c, { type: "spyVoteSwap", vote: true });
  await wait(50);
  const newSpy = clients.find((c) => round(c).isSpy)!;
  assert.notEqual(newSpy, spy, "the spy must change on a swap");
  const informed = clients.find((c) => c !== newSpy)!;
  const newCard = round(informed).card!;
  assert.notEqual(newCard, card);
  assert.ok(round(newSpy).candidates.includes(newCard));
  assert.deepEqual(round(informed).candidates, round(newSpy).candidates);
});

test("a category smaller than the spy's list shows the spy every card in it", async () => {
  const clients = await spybandsLobby(3);
  const cards = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"];
  send(clients[0], { type: "uploadCategory", category: { id: "custom-small", name: "Small", cards } });
  send(clients[0], { type: "updateSettings", settings: { categoryIds: ["custom-small"] } });
  await wait(30);
  const { spy } = await startRound(clients);
  assert.deepEqual([...round(spy).candidates].sort(), [...cards].sort());
});

test("the leader can kick a player, who is told why and lands outside the lobby", async () => {
  const clients = await spybandsLobby(4);
  const [leader, victim] = clients;

  send(leader, { type: "kickPlayer", targetId: victim.playerId });
  await wait(50);

  // The victim gets an explicit "kicked" notice, not a generic error.
  const kickNotice = victim.messages.findLast((m) => m.type === "kicked");
  assert.ok(kickNotice && kickNotice.type === "kicked" && kickNotice.reason.length > 0);
  // Everyone else sees a 3 player lobby without the victim.
  const players = latest(leader, "lobbyState").lobby.players;
  assert.equal(players.length, 3);
  assert.ok(!players.some((p) => p.id === victim.playerId));
});

test("kicking a disconnected player skips the reconnect grace period", async () => {
  const clients = await spybandsLobby(4);
  const [leader, gone] = clients;
  gone.ws.close();
  await wait(30);
  // Within the grace period they still show as reconnecting.
  assert.ok(latest(leader, "lobbyState").lobby.players.some((p) => p.id === gone.playerId && !p.connected));

  send(leader, { type: "kickPlayer", targetId: gone.playerId });
  await wait(50);
  assert.ok(!latest(leader, "lobbyState").lobby.players.some((p) => p.id === gone.playerId));
  // And they're gone for good: waiting past the grace period changes nothing.
  await wait(GRACE_MS + 60);
  assert.ok(!latest(leader, "lobbyState").lobby.players.some((p) => p.id === gone.playerId));
});

test("only the leader can kick, and never themselves or a stranger", async () => {
  const clients = await spybandsLobby(3);
  const [leader, p2, p3] = clients;

  send(p2, { type: "kickPlayer", targetId: p3.playerId });
  await wait(30);
  assert.equal(latest(p2, "error").message, "Only the party leader can do that");

  send(leader, { type: "kickPlayer", targetId: leader.playerId });
  await wait(30);
  assert.equal(latest(leader, "error").message, "You can't kick yourself; use Leave");

  send(leader, { type: "kickPlayer", targetId: "no-such-player" });
  await wait(30);
  assert.equal(latest(leader, "error").message, "That player is not in this lobby");
  assert.equal(latest(leader, "lobbyState").lobby.players.length, 3);
});

test("kicking a spybands player mid round follows the normal parting rules", async () => {
  // The leader can't be kicked, so retry fresh lobbies until the spy isn't the leader.
  let clients!: Awaited<ReturnType<typeof spybandsLobby>>;
  let spy: Client | undefined;
  for (let attempt = 0; attempt < 20 && !spy; attempt++) {
    clients = await spybandsLobby(4);
    ({ spy } = await startRound(clients));
    if (spy === clients[0]) spy = undefined;
  }
  assert.ok(spy && spy !== clients[0], "the spy should not be the leader within 20 lobbies");
  const [leader] = clients;
  const others = clients.filter((c) => c !== spy);

  // Kick the spy: the round is called off with no points, like a spy leaving for good.
  send(leader, { type: "kickPlayer", targetId: spy.playerId });
  await wait(50);
  assert.equal(phase(others[0]), "results");
  assert.equal(results(others[0]).outcome, "spyLeft");
  for (const c of others) {
    assert.equal(results(c).players.find((p) => p.playerId === c.playerId)!.pointsAwarded, 0);
  }

  // Kicking an innocent keeps the round alive with 3 players: the game goes on.
  const second = await spybandsLobby(4);
  await startRound(second);
  await everyoneReady(second);
  // Pick a victim who is guaranteed not to be the spy, so the round must continue.
  const victim = second.find((c) => c !== second[0] && !round(c).isSpy)!;
  send(second[0], { type: "kickPlayer", targetId: victim.playerId });
  await wait(50);
  assert.equal(phase(second[0]), "round");
  assert.equal(round(second[0]).majority, 2);
  assert.equal(round(second[0]).players.length, 3);
});
