// No external services or test framework: real HTTP/WS against a temporary copy.
import "./test-guest.mjs";
import "./test-host.mjs";
import "./test-sessions.mjs";
import "./test-session-ui.mjs";
import "./test-admin.mjs";
import "./test-pwa.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, symlinkSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import WebSocket from "ws";
import { JukeboxState } from "../src/state.js";

await import("./test-auto-queue.mjs");

const root = resolve(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "event-music-test-"));
for (const file of ["server.js", "src", "public", "package.json"]) cpSync(join(root, file), join(temp, file), { recursive: true });
symlinkSync(join(root, "node_modules"), join(temp, "node_modules"));
writeFileSync(join(temp, "clock-offset"), "0");
writeFileSync(join(temp, "mock-youtube.mjs"), `
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
const clockFile = new URL('./clock-offset', import.meta.url);
const realNow = Date.now;
Date.now = () => realNow() + Number(readFileSync(clockFile, 'utf8'));
const interval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => interval(fn, [30000, 60000].includes(ms) ? 50 : ms, ...args);
const realFetch = globalThis.fetch;
const row = (id, title) => ({ musicResponsiveListItemRenderer: {
  playlistItemData: { videoId: id },
  flexColumns: [title, 'Artist'].map(text => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text }] } } })),
  fixedColumns: [{ musicResponsiveListItemFixedColumnRenderer: { text: { runs: [{ text: '3:20' }] } } }]
}});
globalThis.fetch = async (url, options) => {
  if (String(url).startsWith('https://moderation.invalid/') || String(url).startsWith('https://www.youtube.com/watch?')) {
    writeFileSync(new URL('./unexpected-ai-request', import.meta.url), String(url));
    throw new Error('AI and moderation metadata requests must stay disabled');
  }
  if (String(url).includes('youtube.com/oembed')) {
    if (String(url).includes('slow0000001')) {
      writeFileSync(new URL('./request-started', import.meta.url), 'yes');
      await new Promise(resolve => setTimeout(resolve, 200));
    } else await new Promise(resolve => setTimeout(resolve, 15));
    if (String(url).includes('privat00001')) return new Response('Not Found', { status: 404 });
    if (String(url).includes('link0000001')) return Response.json({ title: 'Linked Song', author_name: 'Linked Artist', thumbnail_url: 'https://example.com/linked.jpg' });
    return new Response('{}');
  }
  if (!String(url).includes('youtube.com/youtubei')) return realFetch(url, options);
  const body = JSON.parse(options.body);
  assert.equal(body.context.client.gl, process.env.DEFAULT_REGION || 'TH');
  assert.equal(body.context.client.hl, (process.env.DEFAULT_LOCALE || 'th-TH').split('-')[0]);
  if (String(url).includes('/next?')) {
    assert.equal(new URL(url).origin, 'https://www.youtube.com');
    assert.equal(body.context.client.clientName, 'WEB');
    assert.equal(body.isAudioOnly, undefined);
    assert.equal(body.playlistId, undefined);
    if (body.videoId === 'wait0000001') {
      writeFileSync(new URL('./recommendations-started', import.meta.url), 'yes');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const results = [body.videoId, 'auto0000001', 'auto0000002', 'auto0000003'].map(videoId => ({
      compactVideoRenderer: { videoId, title: {simpleText: 'Recommended ' + videoId},
        shortBylineText: {runs:[{text:'Artist'}]}, lengthText: {simpleText:'3:20'} }
    }));
    return Response.json({contents:{twoColumnWatchNextResults:{secondaryResults:{secondaryResults:{results}}}}});
  }
  if (String(url).includes('www.youtube.com/youtubei')) {
    assert.equal(body.context.client.clientName, 'WEB');
    assert.equal(body.params, 'EgIQAQ%3D%3D');
    const karaoke = /karaoke|คาราโอเกะ/i.test(body.query);
    const video = (id, duration) => ({ videoRenderer: {
      videoId: id, title: { runs: [{text: body.query}] }, ownerText: {runs:[{text:karaoke ? 'Karaoke channel' : 'Video channel'}]},
      ...(duration ? {lengthText: {simpleText: duration}} : {}), thumbnail: {thumbnails:[{url:'https://example.com/thumb.jpg'}]}
    }});
    return Response.json({contents:{twoColumnSearchResultsRenderer:{primaryContents:{sectionListRenderer:{contents:[
      {itemSectionRenderer:{contents:[{channelRenderer:{}}, {playlistRenderer:{}}, video('live0000001'), video(karaoke ? 'karaoke0001' : 'mv000000001','3:30'), video(karaoke ? 'karaoke0002' : 'mv000000002','1:20:00')]}}
    ]}}}}});
  }
  if (body.query) {
    assert.equal(body.context.client.clientName, 'WEB_REMIX');
    assert.equal(body.params, 'EgWKAQIIAWoMEA4QChADEAQQCRAF');
    const r = row('song0000001', body.query);
    r.musicResponsiveListItemRenderer.flexColumns[1].musicResponsiveListItemFlexColumnRenderer.text.runs.push({text:'3:20'});
    return Response.json({ contents: { tabbedSearchResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{ musicShelfRenderer: { contents: [r] } }] } } } }] } } });
  }
  if (body.browseId === 'FEmusic_charts') {
    assert.deepEqual(body.formData.selectedValues, [process.env.DEFAULT_REGION || 'TH']);
    return Response.json({ contents: [{ musicTwoRowItemRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'VLPL_TEST_TH' } } } }] });
  }
  assert.equal(body.browseId, 'VLPL_TEST_TH');
  return Response.json({ contents: { singleColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{ musicPlaylistShelfRenderer: { contents: [row('chart000001', 'Thailand chart')] } }] } } } }] } } });
};
`);
const reservation = createServer();
reservation.listen(0, "127.0.0.1");
await once(reservation, "listening");
const port = reservation.address().port;
await new Promise((done) => reservation.close(done));
const base = `http://127.0.0.1:${port}`;
let requestToken;
const auth = (token) => ({ Authorization: `Bearer ${token}` });
async function post(path, body, token, extraHeaders = {}) {
  return fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...auth(token), ...extraHeaders }, body: JSON.stringify(body) });
}
const sockets = [];
let child;
let logs = "";
function start(password) {
  child = spawn("node", ["--import", join(temp, "mock-youtube.mjs"), join(temp, "server.js")], {
    cwd: temp,
    env: { ...process.env, PORT: String(port), HOST_PASSWORD: password, ENABLE_MODERATION: "true", MODERATION_MODE: "strict", EVENT_CONTEXT: "Legacy AI context", DEFAULT_REGION: "TH", DEFAULT_LOCALE: "th-TH", PUBLIC_URL: "", LLM_API_KEY: "test-key", LLM_BASE_URL: "https://moderation.invalid/v1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (data) => { logs += data; });
  child.stderr.on("data", (data) => { logs += data; });
}
async function ready() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + "/guest")).ok) return; } catch {}
    await new Promise((done) => setTimeout(done, 30));
  }
  throw new Error("Server failed to start: " + logs);
}
async function socket(token, options, authValues = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, options);
  ws.messages = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw);
    ws.messages.push(msg);
    if (msg.type === "state") ws.snapshot = msg.state;
  });
  sockets.push(ws);
  await once(ws, "open");
  if (token) {
    ws.send(JSON.stringify({ type: "auth", token, ...authValues }));
    await waitFor(() => ws.messages.some((msg) => msg.type === "auth" && msg.ok));
  }
  if (token) await waitFor(() => ws.snapshot);
  return ws;
}
async function waitFor(condition) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error("Timed out waiting for realtime state");
}
function send(ws, type, values = {}) { ws.send(JSON.stringify({ type, ...values })); }
async function request(videoId, clientId = videoId) {
  const res = await fetch(base + "/api/request", {
    method: "POST", headers: { "Content-Type": "application/json", ...auth(requestToken) },
    body: JSON.stringify({ videoId, title: videoId, channel: "Artist", duration: "3:20", name: "ผู้ฟัง", clientId }),
  });
  return res.json();
}
try {
  start();
  await ready();
  for (const path of ["/", "/player", "/host.html", "/a", "/admin", "/admin.html", "/guest", "/g", "/explore"]) {
    assert.equal((await fetch(base + path)).status, 200, path);
  }
  const oldAdmin = await fetch(base + "/admin?room=123&session=test", { redirect: "manual" });
  assert.equal(oldAdmin.headers.get("location"), "/a?room=123&session=test");
  for (const shortcut of ["/g", "/g/", "/G"]) {
    for (const query of ["", "?room=123&session=test"]) {
      const shortGuest = await fetch(base + shortcut + query, { redirect: "manual" });
      assert.equal(shortGuest.status, 302);
      assert.equal(shortGuest.headers.get("location"), "/guest" + query, "Guest shortcut preserves room and session identity");
    }
  }
  assert.equal((await fetch(base + "/api/host-token")).status, 404);
  assert.equal((await fetch(base + "/api/info")).status, 401);
  const wrongCode = await post("/api/sessions", { code: "1237" });
  assert.equal(wrongCode.status, 401);
  assert.equal((await wrongCode.json()).retryIn, 5);
  const createResponses = await Promise.all([post("/api/sessions", { code: "1236" }), post("/api/sessions", { code: "1236" })]);
  const [roomA, secondPlayerInfo] = await Promise.all(createResponses.map(response => response.json()));
  assert.equal(roomA.code, "123");
  assert.equal(roomA.sessionId, secondPlayerInfo.sessionId, "concurrent creation enters one room");
  assert.notEqual(roomA.token, secondPlayerInfo.token, "each Player entry issues its own credential");
  assert.equal(secondPlayerInfo.role, "player");
  const roomB = await (await post("/api/sessions", { code: "78924" })).json();
  assert.equal(roomB.code, "789");
  assert.match(roomA.code, /^[1-9][0-9]{2}$/);
  assert.notEqual(roomA.code, roomB.code);
  const joinMember = async (room, token) => (await post("/api/sessions/join", { code: room.code, sessionId: room.sessionId }, token)).json();
  const [memberA, memberA2] = await Promise.all([joinMember(roomA), joinMember(roomA)]);
  assert.deepEqual([memberA.role, memberA2.role].sort(), ["admin", "controller"], "concurrent joins assign one Admin and one Controller");
  const adminB = await joinMember(roomB);
  assert.equal(adminB.role, "admin", "each room's first participant becomes its own Admin");
  const memberB = await joinMember(roomB);
  assert.equal(memberB.role, "controller");
  requestToken = memberA.token;
  const winner = [memberA, memberA2].find(member => member.role === "admin");
  const loser = [memberA, memberA2].find(member => member.role === "controller");
  const adminToken = winner.token;
  assert.equal((await post("/api/sessions/admin/claim", {}, loser.token)).status, 404, "manual Admin claiming has been removed");
  const ownerInfo = await (await fetch(base + "/api/info", { headers: auth(adminToken) })).json();
  assert.equal(ownerInfo.primaryAdminId, winner.memberId);
  assert.equal((await joinMember(roomA, roomA.token)).role, "controller", "a Player token cannot replace the first Admin");
  assert.equal((await joinMember(roomA, adminToken)).role, "admin", "locked room preserves Admin credentials");
  assert.equal((await joinMember(roomB, adminToken)).role, "controller", "cross-room token cannot grant Admin");
  assert.equal((await fetch(base + "/api/info", { headers: { ...auth(adminToken), "X-Session-Id": roomB.sessionId } })).status, 401);
  const info = await (await fetch(base + "/api/info", { headers: auth(roomA.token) })).json();
  assert.equal(new URL(info.guestUrl).searchParams.get("room"), roomA.code);
  assert.equal(new URL(info.guestUrl).searchParams.get("session"), roomA.sessionId);
  assert.match(info.qr, /^data:image\/png;base64,/);
  assert.equal(info.defaultRegion, "TH");
  assert.equal(info.defaultLocale, "th-TH");
  assert.equal(info.filterOn, false, "legacy environment settings cannot enable AI");
  assert.equal(info.moderationConfigured, false, "AI reports disabled even with a configured key");
  assert.equal(info.moderationMode, "default");
  assert.equal((await (await fetch(base + "/api/search?q=Bruno%20Mars")).json()).results[0].title, "Bruno Mars");
  assert.equal((await (await fetch(base + "/api/browse?q=__hits")).json()).results[0].title, "Thailand chart");
  const resolve = async (url) => fetch(base + "/api/resolve?url=" + encodeURIComponent(url));
  for (const link of ["https://www.youtube.com/watch?v=link0000001&t=9", "https://youtu.be/link0000001", "https://music.youtube.com/watch?v=link0000001"]) {
    const res = await resolve(link);
    assert.equal(res.status, 200, link);
    assert.deepEqual((await res.json()).song, { videoId: "link0000001", title: "Linked Song", channel: "Linked Artist", duration: "", thumbnail: "https://example.com/linked.jpg" });
  }
  assert.equal((await resolve("https://www.youtube.com/watch?v=privat00001")).status, 422, "private/deleted video reports a readable error");
  assert.equal((await resolve("https://www.youtube.com/playlist?list=PL123")).status, 400, "playlist links are rejected");
  assert.equal((await resolve("https://example.com/watch?v=link0000001")).status, 400, "non-YouTube hosts are rejected");
  assert.equal((await resolve("")).status, 400, "empty link is rejected");
  const karaoke = (await (await fetch(base + "/api/search?q=Bruno%20Mars&mode=karaoke")).json()).results;
  assert.equal(karaoke.length, 2, "karaoke excludes live streams and non-video results");
  assert.equal(karaoke[0].title, "Bruno Mars karaoke");
  assert.equal(karaoke[0].channel, "Karaoke channel");
  assert.equal(karaoke[0].duration, "3:30");
  assert.equal((await (await fetch(base + "/api/search?q=test%20karaoke&mode=karaoke")).json()).results[0].title, "test karaoke");
  assert.equal((await (await fetch(base + "/api/search?q=เพลง%20คาราโอเกะ&mode=karaoke")).json()).results[0].title, "เพลง คาราโอเกะ");
  for (const endpoint of ["search", "browse"]) {
    assert.equal((await fetch(base + `/api/${endpoint}?q=test&mode=invalid`)).status, 400);
    assert.equal((await fetch(base + `/api/${endpoint}?q=test&mode[]=karaoke`)).status, 400);
  }
  const karaokeBrowse = (await (await fetch(base + "/api/browse?q=__hits&mode=karaoke")).json()).results;
  assert.equal(karaokeBrowse.length, 1, "browse excludes compilations");
  assert.equal(karaokeBrowse[0].title, "Thailand chart", "recommendations use the country chart even in karaoke mode");
  for (const mode of ["songs", "karaoke", "videos"]) {
    const chart = (await (await fetch(base + `/api/browse?q=__hk_hits&mode=${mode}`)).json()).results;
    assert.deepEqual(chart, karaokeBrowse, "both chart sentinels use the same chart in every mode");
  }
  const videos = (await (await fetch(base + "/api/search?q=Bruno%20Mars&mode=videos")).json()).results;
  assert.deepEqual(videos.map(({ videoId, duration }) => ({ videoId, duration })), [
    { videoId: "live0000001", duration: "" },
    { videoId: "mv000000001", duration: "3:30" },
    { videoId: "mv000000002", duration: "1:20:00" },
  ], "video search keeps live, short and long videos in YouTube order; excludes channels/playlists");
  assert.ok(videos.every((video) => video.title === "Bruno Mars"), "video query has no suffix");
  assert.equal(videos[0].channel, "Video channel");
  assert.equal((await (await fetch(base + "/api/search?q=" + encodeURIComponent("สอนทำอาหาร") + "&mode=videos")).json()).results[0].title, "สอนทำอาหาร", "non-music Thai query is unchanged");
  assert.equal((await (await fetch(base + "/api/search?q=test%20official%20music%20video&mode=videos")).json()).results[0].title, "test official music video");
  assert.deepEqual((await (await fetch(base + "/api/browse?q=Bruno%20Mars&mode=videos")).json()).results.map((video) => video.videoId), ["mv000000001"], "browse still excludes unknown/live durations and compilations");
  assert.equal((await (await fetch(base + "/api/browse?q=Bruno%20Mars&mode=songs")).json()).results[0].title, "Bruno Mars", "video cache stays separate from audio search");
  assert.equal((await (await fetch(base + "/api/browse?q=__hits&mode=videos")).json()).results[0].title, "Thailand chart");
  const unauthenticated = await socket();
  assert.equal(unauthenticated.snapshot, undefined, "unauthenticated socket receives no queue");
  const guest = await socket(loser.token);
  const admin = await socket(adminToken);
  const player = await socket(roomA.token);
  const otherRoom = await socket(memberB.token);
  const otherPlayer = await socket(roomB.token);
  assert.equal(player.snapshot.autoQueue, true, "new rooms enable Auto Queue by default");
  assert.equal(otherPlayer.snapshot.autoQueue, true, "every new room starts with Auto Queue enabled");
  assert.equal(admin.messages.at(-1).cooldownSeconds, 0, "new rooms start with no request cooldown");
  send(otherPlayer, "setAutoQueue", { enabled: false });
  await waitFor(() => !otherPlayer.snapshot.autoQueue && !otherRoom.snapshot.autoQueue);
  assert.equal(guest.messages.at(-1).role, "controller");
  assert.ok(Array.isArray(guest.messages.at(-1).participants), "Controllers receive the participant roster");
  assert.equal(admin.messages.at(-1).participants.find(person => person.id === loser.memberId).role, "controller");
  assert.equal(JSON.stringify(admin.messages.at(-1).participants).includes(loser.token), false, "roster does not expose credentials");
  const delegate = await joinMember(roomA);
  const delegated = await socket(delegate.token);
  send(admin, "setParticipantRole", { id: delegate.memberId, enabled: false });
  await waitFor(() => delegated.messages.at(-1)?.role === "guest");
  send(guest, "setParticipantRole", { id: delegate.memberId, enabled: true });
  await waitFor(() => delegated.messages.at(-1)?.role === "controller");
  assert.equal(admin.messages.at(-1).participants.find(person => person.id === delegate.memberId).role, "controller");
  assert.equal(JSON.stringify(guest.messages.at(-1).participants).includes(delegate.token), false);
  const errorsBefore = guest.messages.filter(m => m.type === "error").length;
  send(guest, "setParticipantRole", { id: winner.memberId, enabled: false });
  send(guest, "setParticipantRole", { id: delegate.memberId, enabled: false });
  send(guest, "setParticipantRole", { id: loser.memberId, enabled: false });
  send(guest, "setParticipantRole", { id: delegate.memberId, enabled: true });
  send(guest, "setParticipantRole", { id: roomA.memberId, enabled: true });
  send(guest, "setParticipantRole", { id: memberB.memberId, enabled: true });
  await waitFor(() => guest.messages.filter(m => m.type === "error").length >= errorsBefore + 6);
  assert.equal(delegated.messages.at(-1).role, "controller");
  assert.equal(admin.messages.at(-1).role, "admin");
  assert.equal(player.messages.at(-1).role, "player");
  const roomSettings = { keepQueue: false, showPlayerQr: true, showPlayerQueue: true, allowQueueJoin: true };
  for (const [setting, initial] of Object.entries(roomSettings)) {
    assert.equal(player.snapshot[setting], initial);
    for (const unauthorized of [guest, player]) {
      const before = unauthorized.messages.filter(message => message.type === "error").length;
      send(unauthorized, "setRoomSetting", { setting, enabled: !initial });
      await waitFor(() => unauthorized.messages.filter(message => message.type === "error").length === before + 1);
    }
    assert.equal(player.snapshot[setting], initial);
    send(admin, "setRoomSetting", { setting, enabled: !initial });
    await waitFor(() => player.snapshot[setting] === !initial && guest.snapshot[setting] === !initial);
    assert.equal(otherPlayer.snapshot[setting], initial, "Room settings stay within the room");
    send(admin, "setRoomSetting", { setting, enabled: initial });
    await waitFor(() => player.snapshot[setting] === initial);
  }
  send(admin, "setParticipantRole", { id: delegate.memberId, enabled: false });
  await waitFor(() => delegated.messages.at(-1)?.role === "guest");
  send(delegated, "setRoomSetting", { setting: "keepQueue", enabled: true });
  await waitFor(() => delegated.messages.some(message => message.type === "error"));
  assert.equal(player.snapshot.keepQueue, false, "A Guest cannot change room settings");
  send(guest, "setVolume", { volume: 29 });
  await waitFor(() => admin.snapshot.volume === 29);
  send(guest, "setAutoQueue", { enabled: false });
  await waitFor(() => !admin.snapshot.autoQueue && !player.snapshot.autoQueue);
  send(guest, "setAutoQueue", { enabled: true });
  await waitFor(() => admin.snapshot.autoQueue && player.snapshot.autoQueue);
  send(admin, "setAutoQueue", { enabled: false });
  await waitFor(() => !admin.snapshot.autoQueue && !player.snapshot.autoQueue);
  send(admin, "setParticipantRole", { id: loser.memberId, enabled: false });
  await waitFor(() => guest.messages.at(-1)?.role === "guest");
  assert.equal((await joinMember(roomA, loser.token)).role, "guest", "Re-entry preserves a revoked role");
  const otherAdmin = await socket(adminB.token);
  send(otherAdmin, "setParticipantRole", { id: memberB.memberId, enabled: false });
  await waitFor(() => otherRoom.messages.at(-1)?.role === "guest");
  const ownerErrors = admin.messages.filter(m => m.type === "error").length;
  send(admin, "setParticipantRole", { id: memberB.memberId, enabled: true });
  send(admin, "setParticipantRole", { id: winner.memberId, enabled: false });
  await waitFor(() => admin.messages.filter(m => m.type === "error").length >= ownerErrors + 2);
  assert.equal(otherRoom.messages.at(-1).role, "guest");
  const readOnly = loser;
  send(admin, "setVolume", { volume: 100 });
  assert.equal((await post("/api/sessions/player", { code: roomA.code, password: "482691" })).status, 404);
  assert.equal((await post("/api/sessions/admin/recover", { password: "482691" }, readOnly.token)).status, 404);
  const sameDevice = "same-device";
  assert.equal((await request("song0000001", sameDevice)).ok, true);
  const requestInA = requestToken;
  requestToken = memberB.token;
  assert.equal((await request("song0000001")).ok, true, "same song allowed across rooms");
  requestToken = requestInA;
  for (const id of ["song0000002", "song0000003", "song0000004"]) {
    assert.equal((await request(id, sameDevice)).ok, true, "the same device can add songs back to back");
  }
  await waitFor(() => admin.snapshot.queue.length === 3 && guest.snapshot.queue.length === 3 && player.snapshot.queue.length === 3);
  const sync = async (condition) => {
    await waitFor(() => [guest, admin, player].every((ws) => condition(ws.snapshot)));
    assert.deepEqual(guest.snapshot, admin.snapshot);
    assert.deepEqual(player.snapshot, admin.snapshot);
  };
  send(admin, "setCooldown", { seconds: 5 });
  await waitFor(() => admin.messages.at(-1).cooldownSeconds === 5);
  assert.ok((await request("song0000005", sameDevice)).retryIn > 0, "a configured cooldown applies to the same device");
  assert.equal(otherRoom.messages.at(-1).cooldownSeconds, 0, "settings are room-scoped");
  send(admin, "setCooldown", { seconds: 0 });
  await waitFor(() => admin.messages.at(-1).cooldownSeconds === 0);
  assert.equal("participants" in otherRoom.messages.at(-1), false, "Guest cannot read the participant roster");
  assert.equal(otherRoom.snapshot.queue.length, 0);
  assert.equal(otherRoom.snapshot.volume, 60);
  assert.equal(otherPlayer.snapshot.nowPlaying.videoId, "song0000001");
  const ids = admin.snapshot.queue.map((s) => s.id).reverse();
  send(admin, "reorder", { ids });
  await sync((s) => s.queue[0].id === ids[0]);
  send(admin, "reorder", { ids: [ids[0], ids[0], ids[2]] });
  await waitFor(() => admin.messages.some((m) => m.type === "error"));
  assert.deepEqual(admin.snapshot.queue.map((s) => s.id), ids);
  send(admin, "remove", { id: ids[1] });
  await sync((s) => s.queue.length === 2);
  send(admin, "playNow", { id: ids[2] });
  await sync((s) => s.nowPlaying.id === ids[2] && s.queue.length === 1);
  send(player, "ended", { videoId: "song0000001" }); // stale player report
  send(admin, "pause");
  await sync((s) => s.paused);
  send(admin, "setVolume", { volume: 37 });
  await sync((s) => s.volume === 37);
  assert.equal(otherRoom.snapshot.volume, 60);
  send(admin, "play");
  await sync((s) => !s.paused);
  const refresh = await socket(adminToken);
  assert.deepEqual(refresh.snapshot, admin.snapshot);
  send(admin, "skip");
  await sync((s) => s.nowPlaying.id === ids[0]);
  assert.equal((await request("song0000005")).ok, true);
  await sync((s) => s.queue.length === 1);
  const before = JSON.stringify(admin.snapshot);
  // Malformed privileged payloads must neither crash the server nor mutate state.
  send(admin, "setEventContext", { context: { toString: 1 } });
  send(admin, "setCooldown", { seconds: { toString: 1 } });
  send(admin, "setFilter", { on: "false" });
  const readOnlyErrors = guest.messages.filter(m => m.type === "error").length;
  for (const type of ["reorder", "remove", "clear", "playNow", "skip", "pause", "setVolume", "ended", "setParticipantRole"]) {
    send(guest, type, { ids: [], id: admin.snapshot.queue[0].id, volume: 0, videoId: admin.snapshot.nowPlaying.videoId });
  }
  await waitFor(() => guest.messages.filter((m) => m.type === "error").length >= readOnlyErrors + 9);
  assert.equal(JSON.stringify(admin.snapshot), before);
  send(unauthenticated, "auth", { token: "invalid" });
  await waitFor(() => unauthenticated.messages.some((m) => m.type === "auth" && !m.ok));
  send(admin, "clear");
  await sync((s) => s.queue.length === 0 && s.nowPlaying.id === ids[0]);
  const concurrent = await Promise.all([request("song0000006", "a"), request("song0000006", "b")]);
  assert.equal(concurrent.filter((result) => result.ok).length, 1);
  assert.equal((await request(karaoke[0].videoId)).ok, true, "karaoke uses the existing request pipeline");
  await sync((s) => s.queue.some((item) => item.videoId === karaoke[0].videoId));
  assert.equal((await request(videos[0].videoId)).ok, true, "videos use the existing request pipeline");
  await sync((s) => s.queue.some((item) => item.videoId === videos[0].videoId));
  const bad = await fetch(base + "/api/request", { method: "POST", headers: { "Content-Type": "application/json", ...auth(requestToken) }, body: JSON.stringify({ videoId: {}, title: "bad", clientId: { toString: 1 } }) });
  assert.equal(bad.status, 400);
  const messagesBeforeFilter = admin.messages.length;
  send(admin, "setFilter", { on: true, mode: "strict" });
  await waitFor(() => admin.messages.length > messagesBeforeFilter);
  assert.equal(admin.messages.at(-1).filterOn, false, "legacy WebSocket command cannot enable AI");
  assert.equal(admin.messages.at(-1).moderationMode, "default");
  assert.equal(otherRoom.messages.at(-1).filterOn, false);
  send(admin, "setEventContext", { context: "งานแต่งงาน" });
  await waitFor(() => admin.messages.at(-1)?.eventContext === "งานแต่งงาน");
  assert.equal(otherRoom.messages.at(-1).eventContext, "");
  assert.equal((await request(videos[2].videoId)).ok, true, "long videos still enqueue after an attempted AI enable");
  await sync((s) => s.queue.some((item) => item.videoId === videos[2].videoId));
  const oldTab = await socket(roomA.token);
  assert.equal(player.readyState, WebSocket.OPEN, "Another tab with the same token does not replace Player");
  assert.equal(player.messages.some(msg => msg.code === "PLAYER_MOVED"), false);
  const secondPlayer = await socket(secondPlayerInfo.token);
  assert.equal(player.readyState, WebSocket.OPEN);
  assert.deepEqual(secondPlayer.snapshot, admin.snapshot);
  secondPlayer.close();
  await once(secondPlayer, "close");
  assert.equal((await fetch(base + "/api/info", { headers: auth(roomA.token) })).status, 200, "Leaving a Player connection retains the room");
  assert.deepEqual(oldTab.snapshot, admin.snapshot);
  // A transport outage retains membership and room state. The Player consumes
  // its cached running order, then authenticates with item IDs already finished.
  const disconnected = structuredClone(admin.snapshot);
  const completed = [disconnected.nowPlaying, disconnected.queue[0]].map((item, i) => ({
    id: item.id, videoId: item.videoId, failed: i === 1,
  }));
  oldTab.terminate();
  await once(oldTab, "close");
  assert.equal((await request("resume00001")).ok, true, "Guests can add requests while Player is disconnected");
  const resumed = await socket(roomA.token, undefined, { sessionId: roomA.sessionId, completed });
  assert.equal(resumed.snapshot.nowPlaying.id, disconnected.queue[1].id);
  assert.equal(resumed.snapshot.historyCount, disconnected.historyCount + 2);
  assert.equal(resumed.snapshot.queue.at(-1).videoId, "resume00001", "Recovery retains new requests");
  assert.ok(resumed.messages.filter(msg => msg.type === "state").every(msg => msg.state.nowPlaying.id === disconnected.queue[1].id),
    "The reconnecting Player must never receive a snapshot that replays completed songs");
  const afterRecovery = JSON.stringify(resumed.snapshot);
  let received = resumed.messages.length;
  send(resumed, "auth", { token: roomA.token, sessionId: roomA.sessionId, completed });
  await waitFor(() => resumed.messages.length > received && resumed.messages.at(-1)?.type === "state");
  assert.equal(JSON.stringify(resumed.snapshot), afterRecovery, "Replaying offline progress cannot advance twice");
  const reconnectMember = await joinMember(roomA, adminToken);
  assert.equal(reconnectMember.memberId, winner.memberId);
  assert.equal(reconnectMember.token, adminToken);
  assert.equal(reconnectMember.role, "admin", "Room re-entry preserves Admin authority");
  const readOnlyReconnect = await socket(loser.token, undefined, {
    sessionId: roomA.sessionId, completed: [{ id: resumed.snapshot.nowPlaying.id, videoId: resumed.snapshot.nowPlaying.videoId, failed: false }],
  });
  assert.equal(JSON.stringify(readOnlyReconnect.snapshot), afterRecovery, "Guests cannot replay Player completion reports");
  const playedAgain = await request(completed[0].videoId);
  assert.equal(playedAgain.ok, true);
  await waitFor(() => resumed.snapshot.queue.some(item => item.id === playedAgain.id));
  send(admin, "playNow", { id: playedAgain.id });
  await waitFor(() => resumed.snapshot.nowPlaying.id === playedAgain.id);
  received = resumed.messages.length;
  send(resumed, "auth", { token: roomA.token, sessionId: roomA.sessionId,
    completed: [...completed, null, { id: playedAgain.id, videoId: completed[0].videoId, failed: "false" }] });
  await waitFor(() => resumed.messages.length > received && resumed.messages.at(-1)?.type === "state");
  assert.equal(resumed.snapshot.nowPlaying.id, playedAgain.id, "Old/malformed progress cannot skip a later request for the same video");
  // Old live reports cannot skip a later request of the same YouTube video.
  send(resumed, "ended", { id: completed[0].id, videoId: completed[0].videoId });
  send(resumed, "error", { id: completed[0].id, videoId: completed[0].videoId });
  send(resumed, "ended", { videoId: completed[0].videoId });
  send(resumed, "error", { id: playedAgain.id, videoId: "wrong-video" });
  send(resumed, "setVolume", { volume: 38 });
  await waitFor(() => resumed.snapshot.volume === 38);
  assert.equal(resumed.snapshot.nowPlaying.id, playedAgain.id);
  const finishing = resumed.snapshot.nowPlaying;
  const nextId = resumed.snapshot.queue[0].id;
  const historyBeforeFinish = resumed.snapshot.historyCount;
  send(resumed, "ended", { id: finishing.id, videoId: finishing.videoId });
  send(player, "ended", { id: finishing.id, videoId: finishing.videoId });
  send(player, "error", { id: finishing.id, videoId: finishing.videoId });
  send(player, "setVolume", { volume: 39 });
  await waitFor(() => player.snapshot.volume === 39 && resumed.snapshot.volume === 39);
  assert.equal(resumed.snapshot.nowPlaying.id, nextId, "Multiple Players advance exactly once");
  assert.equal(resumed.snapshot.historyCount, historyBeforeFinish + 1);
  assert.equal((await post("/api/sessions/close", {}, readOnly.token)).status, 403);
  const autoErrors = otherRoom.messages.filter(msg => msg.type === "error").length;
  send(otherRoom, "setAutoQueue", { enabled: true });
  await waitFor(() => otherRoom.messages.filter(msg => msg.type === "error").length > autoErrors);
  assert.equal(otherPlayer.snapshot.autoQueue, false, "Guest cannot toggle Auto Queue");
  send(otherPlayer, "setAutoQueue", { enabled: "true" });
  send(otherPlayer, "setVolume", { volume: 40 });
  await waitFor(() => otherPlayer.snapshot.volume === 40);
  assert.equal(otherPlayer.snapshot.autoQueue, false, "malformed toggles leave settings unchanged");
  send(otherPlayer, "setAutoQueue", { enabled: true });
  await waitFor(() => otherRoom.snapshot.autoQueueStatus === "ready");
  assert.equal(admin.snapshot.autoQueue, false, "Auto Queue stays within its room");
  const autoRefresh = await socket(memberB.token);
  assert.equal(autoRefresh.snapshot.autoQueue, true, "refresh gets the authoritative toggle");
  assert.equal(autoRefresh.snapshot.queue.length, 0, "prefetch does not add to the main queue");
  const initialOtherTrack = { ...otherPlayer.snapshot.nowPlaying };
  send(otherPlayer, "ended", { id: initialOtherTrack.id, videoId: "song0000001" });
  await waitFor(() => otherRoom.snapshot.nowPlaying?.videoId === "auto0000001" && otherRoom.snapshot.autoQueueStatus === "ready");
  assert.equal(otherRoom.snapshot.nowPlaying.autoQueued, true);
  send(otherPlayer, "ended", { id: initialOtherTrack.id, videoId: "song0000001" });
  send(otherPlayer, "setAutoQueue", { enabled: false });
  await waitFor(() => !otherRoom.snapshot.autoQueue);
  assert.equal(otherRoom.snapshot.nowPlaying.videoId, "auto0000001", "disable/stale ended preserves the current song");
  send(otherPlayer, "setAutoQueue", { enabled: true });
  await waitFor(() => otherRoom.snapshot.autoQueueStatus === "ready");
  requestToken = memberB.token;
  assert.equal((await request("main0000001")).ok, true);
  requestToken = requestInA;
  await waitFor(() => otherRoom.snapshot.queue.length === 1);
  assert.equal(otherRoom.snapshot.nowPlaying.videoId, "auto0000001");
  send(otherPlayer, "ended", { id: otherPlayer.snapshot.nowPlaying.id, videoId: "auto0000001" });
  await waitFor(() => otherRoom.snapshot.nowPlaying?.videoId === "main0000001" && otherRoom.snapshot.autoQueueStatus === "ready");
  send(otherPlayer, "ended", { id: otherPlayer.snapshot.nowPlaying.id, videoId: "main0000001" });
  await waitFor(() => otherRoom.snapshot.nowPlaying?.videoId === "auto0000002");
  // Close the room with a recommendation response in flight; no late reply can recreate it.
  assert.equal((await post("/api/request", { videoId: "wait0000001", title: "Pending recommendations", clientId: "recommendations-close" }, memberB.token)).status, 200);
  await waitFor(() => otherRoom.snapshot.queue.some(item => item.videoId === "wait0000001"));
  send(otherPlayer, "playNow", { id: otherRoom.snapshot.queue[0].id });
  await waitFor(() => existsSync(join(temp, "recommendations-started")));
  assert.equal((await post("/api/sessions/close", {}, roomB.token)).status, 200);
  await new Promise(resolve => setTimeout(resolve, 250));
  await waitFor(() => otherRoom.messages.some(msg => msg.code === "ROOM_CLOSED"));
  assert.equal((await fetch(base + "/api/info", { headers: auth(roomB.token) })).status, 401);
  send(unauthenticated, "auth", { token: adminToken, sessionId: roomB.sessionId });
  await waitFor(() => unauthenticated.messages.some(msg => msg.type === "auth" && !msg.ok));
  assert.equal(unauthenticated.snapshot, undefined);
  // Ten failed attempts per IP per minute; successful requests do not count.
  for (let i = 0; i < 10; i++) {
    assert.equal((await post("/api/sessions/join", { code: "12" }, undefined, { "X-Forwarded-For": "192.0.2.50" })).status, 400);
  }
  const blockedAdmission = await post("/api/sessions/join", { code: roomA.code }, undefined, { "X-Forwarded-For": "192.0.2.50" });
  assert.equal(blockedAdmission.status, 429);
  const admissionRetry = (await blockedAdmission.json()).retryIn;
  assert.ok(admissionRetry > 0 && admissionRetry <= 60);
  assert.equal(blockedAdmission.headers.get("retry-after"), String(admissionRetry));
  assert.equal((await post("/api/sessions/join", { code: roomA.code })).status, 200);
  assert.equal((await post("/api/sessions/join", { code: roomA.code, sessionId: roomB.sessionId })).status, 410);
  assert.equal((await post("/api/sessions", { password: {} })).status, 401);
  const idleRoom = await (await post("/api/sessions", { code: "1001" })).json();
  const silent = await socket(idleRoom.token, { autoPong: false });
  await waitFor(() => silent.readyState === WebSocket.CLOSED);
  // A dead connection must not pin a room in memory.
  writeFileSync(join(temp, "clock-offset"), String(3600001));
  await waitFor(() => logs.includes(`"event":"deleted"`));
  assert.equal((await post("/api/sessions/join", { code: idleRoom.code, sessionId: idleRoom.sessionId })).status, 410);
  assert.equal((await fetch(base + "/api/info", { headers: auth(adminToken) })).status, 200, "live room survives clock advance");
  // A pending song request cannot resurrect a room after its idle deadline.
  const pendingRoom = await (await post("/api/sessions", { code: "99927" })).json();
  const pendingRequest = post("/api/request", { videoId: "slow0000001", title: "Slow song" }, pendingRoom.token);
  await waitFor(() => existsSync(join(temp, "request-started")));
  writeFileSync(join(temp, "clock-offset"), String(7200002));
  assert.equal((await pendingRequest).status, 401);
  assert.equal((await post("/api/sessions/join", { code: pendingRoom.code, sessionId: pendingRoom.sessionId })).status, 410);
  await new Promise(resolve => setTimeout(resolve, 30));
  const events = logs.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.equal(events.filter(e => e.event === "created").length, 4);
  assert.equal(events.filter(e => e.event === "deleted").length, 3);
  assert.ok(events.every(e => ["created", "deleted"].includes(e.event)));
  assert.ok(events.every(e => Object.keys(e).sort().join() === "at,event,room,sessionId"));
  for (const ws of sockets) ws.terminate();
  child.kill();
  await once(child, "exit");
  start();
  await ready();
  assert.equal((await post("/api/sessions/join", { code: roomA.code, sessionId: roomA.sessionId })).status, 410);
  assert.equal((await fetch(base + "/api/info", { headers: auth(adminToken) })).status, 401);
  const available = await fetch(base + "/api/sessions/available");
  assert.equal(available.headers.get("cache-control"), "no-store");
  const { codes } = await available.json();
  assert.equal(new Set(codes).size, 2);
  const missingRoom = await post("/api/sessions/join", { code: codes[0] });
  assert.equal(missingRoom.status, 410, "choices are offered before a room exists");
  assert.deepEqual(await missingRoom.json(), { error: "ไม่มีห้องนี้", retryIn: 5 });
  const competing = await Promise.all(codes.map(() => post("/api/sessions/random", { code: codes[0] })));
  assert.deepEqual(competing.map(response => response.status).sort(), [200, 409], "only one request can create a given random room");
  const randomRoom = await competing.find(response => response.ok).json();
  assert.equal(randomRoom.code, codes[0]);
  assert.equal(randomRoom.role, "player");
  assert.equal((await joinMember(randomRoom)).role, "admin", "random creation leaves first-participant admission intact");
  const otherRandomRoom = await (await post("/api/sessions/random", { code: codes[1] })).json();
  assert.equal(otherRandomRoom.code, codes[1]);
  assert.notEqual(otherRandomRoom.sessionId, randomRoom.sessionId);
  assert.equal((await post("/api/sessions/random", { code: "1234" })).status, 400);
  const autoAssigned = await Promise.all(Array.from({ length: 4 }, async () => {
    const response = await post("/api/sessions/random", {});
    assert.equal(response.status, 200);
    return response.json();
  }));
  assert.equal(new Set(autoAssigned.map(room => room.code)).size, autoAssigned.length);
  assert.ok(autoAssigned.every(room => /^[1-9][0-9]{2}$/.test(room.code) && room.role === "player"));

  const settings = { volume: 23, autoQueue: false, keepQueue: true, showPlayerQr: false,
    showPlayerQueue: false, allowQueueJoin: false, cooldownSeconds: 18 };
  const resumeBody = { code: randomRoom.code, sessionId: randomRoom.sessionId, settings };
  const liveResume = await (await post("/api/sessions/resume", resumeBody, randomRoom.token)).json();
  assert.equal(liveResume.token, randomRoom.token);
  const livePlayer = await socket(liveResume.token);
  assert.equal(livePlayer.snapshot.volume, 60, "Saved settings never overwrite a live room");
  assert.equal((await post("/api/sessions/close", {}, randomRoom.token)).status, 200);
  const occupied = await (await post("/api/sessions/random", { code: randomRoom.code })).json();
  const resumes = await Promise.all([1, 2].map(async () => {
    const response = await post("/api/sessions/resume", resumeBody);
    assert.equal(response.status, 200);
    return response.json();
  }));
  assert.equal(resumes[0].sessionId, resumes[1].sessionId, "Concurrent resume shares one replacement");
  assert.notEqual(resumes[0].code, occupied.code, "An unrelated room at the old number is left alone");
  const restored = await socket(resumes[0].token);
  for (const [name, value] of Object.entries(settings)) {
    assert.equal(name === "cooldownSeconds" ? restored.messages.at(-1)[name] : restored.snapshot[name], value);
  }
  assert.deepEqual(restored.snapshot.queue, []);
  assert.equal(restored.snapshot.nowPlaying, null);
  assert.equal((await post("/api/sessions/join", { code: randomRoom.code, sessionId: randomRoom.sessionId })).status, 410);

  const loopRoom = autoAssigned[0];
  const loopAdminToken = (await joinMember(loopRoom)).token;
  const loopAdmin = await socket(loopAdminToken);
  const loopPlayer = await socket(loopRoom.token);
  const loopRoomEntryCode = loopRoom.code + [...loopRoom.code].reduce((sum, digit) => sum + Number(digit), 0);
  const loopPlayer2 = await socket((await (await post("/api/sessions", {
    code: loopRoomEntryCode,
  })).json()).token);
  send(loopAdmin, "setAutoQueue", { enabled: false });
  send(loopAdmin, "setRoomSetting", { setting: "keepQueue", enabled: true });
  await waitFor(() => loopPlayer.snapshot.keepQueue && !loopPlayer.snapshot.autoQueue);
  const loopVideo = { videoId: "loop0000001", title: "Loop", duration: "3:20", clientId: "loop" };
  assert.equal((await post("/api/request", loopVideo, loopAdminToken)).status, 200);
  await waitFor(() => loopPlayer.snapshot.nowPlaying?.videoId === loopVideo.videoId);
  const original = loopPlayer.snapshot.nowPlaying;
  const ended = { id: original.id, videoId: original.videoId };
  send(loopPlayer, "ended", ended);
  send(loopPlayer2, "ended", ended);
  await waitFor(() => loopPlayer.snapshot.nowPlaying?.id === `${original.id}:1`);
  send(loopPlayer2, "error", ended);
  send(loopAdmin, "pause");
  await waitFor(() => loopPlayer.snapshot.paused);
  assert.equal(loopPlayer.snapshot.historyCount, 1, "Duplicate completion did not advance the single-track loop");
  const loopRecovered = await socket(loopRoom.token, undefined, { sessionId: loopRoom.sessionId, completed: [
    { id: `${original.id}:1`, videoId: original.videoId, failed: false },
    { id: `${original.id}:2`, videoId: original.videoId, failed: false },
  ] });
  assert.equal(loopRecovered.snapshot.nowPlaying.id, `${original.id}:3`);
  const existingController = await joinMember(loopRoom);
  assert.equal(existingController.role, "controller", "New rooms admit Controllers by default");
  send(loopAdmin, "setRoomSetting", { setting: "allowQueueJoin", enabled: false });
  await waitFor(() => !loopPlayer.snapshot.allowQueueJoin);
  const numberJoin = { code: loopRoom.code };
  const qrJoin = { ...numberJoin, sessionId: loopRoom.sessionId };
  for (const body of [numberJoin, qrJoin]) {
    const blocked = await post("/api/sessions/join", body);
    assert.equal(blocked.status, 403, "A closed room denies new participants");
    assert.deepEqual(await blocked.json(), { error: "ห้องนี้ปิดรับผู้เข้าร่วมจัดคิวใหม่" });
  }
  const otherRoomAdmin = await joinMember(autoAssigned[1]);
  assert.equal(otherRoomAdmin.role, "admin", "Other rooms still admit new participants");
  for (const token of [loopRoom.token, otherRoomAdmin.token]) {
    assert.equal((await post("/api/sessions/join", qrJoin, token)).status, 403);
  }
  assert.deepEqual(await (await post("/api/sessions/join", numberJoin, existingController.token)).json(), existingController);
  assert.equal((await joinMember(loopRoom, loopAdminToken)).role, "admin");
  const addedPlayer = await (await post("/api/sessions", { code: loopRoomEntryCode })).json();
  assert.equal(addedPlayer.role, "player");
  assert.equal(addedPlayer.sessionId, loopRoom.sessionId);
  send(loopAdmin, "setRoomSetting", { setting: "allowQueueJoin", enabled: true });
  await waitFor(() => loopPlayer.snapshot.allowQueueJoin);
  assert.equal((await joinMember(loopRoom)).role, "controller", "Reopening restores new participant admission");
  const lostAfterRestart = await socket();
  send(lostAfterRestart, "auth", { token: roomA.token, sessionId: roomA.sessionId, completed });
  await waitFor(() => lostAfterRestart.messages.some(msg => msg.type === "auth" && !msg.ok));
  assert.equal(lostAfterRestart.snapshot, undefined, "Restarted server cannot restore an in-memory room");
  assert.equal((await fetch(base + "/admin")).status, 200);
  child.kill();
  await once(child, "exit");
  for (const legacyPassword of [undefined, "abcd", "482691"]) {
    start(legacyPassword);
    await ready();
    for (const code of ["1001", "1236", "78924", "99927"]) {
      assert.equal((await post("/api/sessions", { code })).status, 200, "Creation uses the room checksum regardless of legacy HOST_PASSWORD");
    }
    assert.equal((await post("/api/sessions", { password: legacyPassword })).status, 401, "Legacy password requests are rejected");
    const invalidCodes = [1236, null, {}, "", "123", "1237", "12306", "09918", "0000", "1000", "10001", "1001 ", " 1001", "123６", "๑๒๓๖", "1e36", "+1236", "1236\n", "abcd"];
    for (const [index, code] of invalidCodes.entries()) {
      assert.equal((await post("/api/sessions", { code }, undefined, { "X-Forwarded-For": `192.0.2.${100 + index}` })).status, 401, `Invalid player code: ${JSON.stringify(code)}`);
    }
    child.kill();
    await once(child, "exit");
    child = null;
  }
  // State edge cases: stale completion after idle, invalid volume, empty permutations.
  const state = new JukeboxState();
  assert.equal(state.snapshot().volume, 60, "new rooms start at 60% volume");
  let changes = 0;
  state.onChange = () => changes++;
  state.advance("stale-video");
  state.setVolume(NaN);
  state.setVolume(101);
  state.setPaused("yes");
  assert.equal(changes, 0);
  assert.equal(state.reorder([]), true);
  const cycle = new JukeboxState();
  cycle.setRoomSetting("keepQueue", true);
  const add = (videoId, autoQueued = false) => cycle.add({ videoId, title: videoId, autoQueued }).item;
  const first = add("first");
  const second = add("second");
  const third = add("third");
  cycle.playNow(third.id);
  assert.equal(cycle.nowPlaying.id, third.id);
  assert.deepEqual(cycle.queue.map(item => item.id), [second.id, `${first.id}:1`]);
  cycle.skip();
  assert.equal(cycle.nowPlaying.id, second.id);
  assert.deepEqual(cycle.queue.map(item => item.id), [`${first.id}:1`, `${third.id}:1`]);
  cycle.advance(second.videoId, true);
  assert.deepEqual(cycle.queue.map(item => item.id), [`${third.id}:1`], "Failed songs leave the cycle");
  cycle.remove(`${third.id}:1`);
  const automatic = add("automatic", true);
  cycle.advance(first.videoId);
  assert.equal(cycle.nowPlaying.id, automatic.id);
  cycle.advance(automatic.videoId);
  assert.equal(cycle.nowPlaying.id, `${first.id}:2`);
  cycle.setRoomSetting("keepQueue", false);
  cycle.advance(first.videoId);
  assert.equal(cycle.nowPlaying, null);
  assert.deepEqual(cycle.queue, []);
  assert.equal(existsSync(join(temp, "unexpected-ai-request")), false, "requests never call AI or fetch moderation metadata");
  console.log("PASS: checksum room creation/concurrent joins; multiple Players/deduplicated completion; Admin grant/revoke and Controller grant-only; isolated rooms/queues/settings; Auto Queue; heartbeat/expiry/in-flight requests; restart; lifecycle logs; rate limits; queue controls; Thailand search; unmodified video queries/order; AI disabled; validation.");
} finally {
  for (const ws of sockets) ws.terminate();
  if (child && child.exitCode === null) { child.kill(); await once(child, "exit"); }
  rmSync(temp, { recursive: true, force: true });
}
