import { randomInt, randomUUID } from "node:crypto";
import { JukeboxState } from "./state.js";

export const SESSION_TTL_MS = 60 * 60 * 1000;

export class Sessions {
  constructor(defaults, { now = Date.now, log = console.log } = {}) {
    this.defaults = defaults;
    this.now = now;
    this.log = log;
    this.rooms = new Map();
    this.tokens = new Map();
  }

  availableCodes(count) {
    this.prune();
    const available = [];
    for (let number = 100; number <= 999; number++) {
      const code = String(number);
      if (!this.rooms.has(code)) available.push(code);
    }
    const choices = [];
    while (choices.length < count && available.length) {
      choices.push(available.splice(randomInt(available.length), 1)[0]);
    }
    return choices;
  }

  create(code, { reuse = true } = {}) {
    this.prune();
    if (typeof code !== "string" || code.length !== 3 || !/^[1-9][0-9]{2}$/.test(code)) return null;
    if (this.rooms.has(code)) return reuse ? this.rooms.get(code) : null;
    if (this.rooms.size === 900) return null;
    const room = {
      code, id: randomUUID(), state: new JukeboxState(),
      ...this.defaults, primaryAdminId: null, onMembersChange: () => {},
      tokens: new Set(), members: new Map(), clients: new Set(), idleSince: this.now(), lastRequestAt: new Map(),
    };
    this.rooms.set(room.code, room);
    this.event("created", room);
    return room;
  }

  resumePlayerRoom(code, sessionId, settings) {
    const existing = this.get(code, sessionId);
    if (existing) return existing;

    this.prune();
    // Concurrent resumes of the same expired session share one replacement.
    for (const room of this.rooms.values()) {
      if (room.resumedFrom?.id === sessionId && room.resumedFrom.code === code) return room;
    }
    const [replacementCode] = this.rooms.has(code) ? this.availableCodes(1) : [code];
    const room = this.create(replacementCode, { reuse: false });
    if (!room) return null;

    room.resumedFrom = { code, id: sessionId };
    room.state.setVolume(settings.volume);
    room.state.setAutoQueue(settings.autoQueue);
    for (const setting of ["keepQueue", "showPlayerQr", "showPlayerQueue", "allowQueueJoin"]) {
      room.state.setRoomSetting(setting, settings[setting]);
    }
    if (Number.isInteger(settings.cooldownSeconds) && settings.cooldownSeconds >= 0 && settings.cooldownSeconds <= 300) {
      room.cooldownSeconds = settings.cooldownSeconds;
    }
    return room;
  }

  get(code, id) {
    const room = this.rooms.get(code);
    if (!room) return null;
    if (room.idleSince !== null && this.now() - room.idleSince >= SESSION_TTL_MS) {
      this.delete(room);
      return null;
    }
    return id === undefined || id === room.id ? room : null;
  }

  issue(room, role) {
    if (role === "controller" && !room.primaryAdminId) role = "admin";
    const token = randomUUID();
    const member = { room, role, token, id: randomUUID(), name: role === "player" ? "Player" : "ผู้เข้าร่วม" };
    if (role === "admin") room.primaryAdminId = member.id;
    room.tokens.add(token);
    this.tokens.set(token, member);
    room.members.set(member.id, member);
    room.onMembersChange();
    return member;
  }

  authenticate(token, id) {
    const member = typeof token === "string" ? this.tokens.get(token) : null;
    return member && this.get(member.room.code, id) === member.room ? member : null;
  }

  attach(ws, member) {
    this.detach(ws);
    ws.member = member;
    member.room.clients.add(ws);
    member.room.idleSince = null;
  }

  detach(ws) {
    const room = ws.member?.room;
    if (room) {
      room.clients.delete(ws);
      if (!room.clients.size && room.idleSince === null) room.idleSince = this.now();
    }
    ws.member = null;
    room?.onMembersChange();
  }

  delete(room) {
    if (this.rooms.get(room.code) !== room) return;
    this.rooms.delete(room.code);
    for (const ws of [...room.clients]) {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "sessionEnded", code: "ROOM_CLOSED", error: "ห้องถูกปิดแล้ว" }));
      this.detach(ws);
      ws.close(4000, "Room closed");
    }
    for (const token of room.tokens) this.tokens.delete(token);
    room.tokens.clear();
    room.members.clear();
    room.lastRequestAt.clear();
    this.event("deleted", room);
  }

  prune() {
    for (const room of this.rooms.values()) this.get(room.code);
  }

  event(event, room) {
    this.log(JSON.stringify({ event, at: new Date(this.now()).toISOString(), room: room.code, sessionId: room.id }));
  }
}
