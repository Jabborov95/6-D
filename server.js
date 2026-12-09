const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX_HTML = fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))
  ? path.join(PUBLIC_DIR, 'index.html')
  : path.join(__dirname, 'index.html');

app.use(express.json({ limit: '50mb' }));
app.use(express.static(PUBLIC_DIR));
app.use(express.static(__dirname));

let sseClients = [];
const onlineUsers = new Map();
let onlineChessRooms = {};

function getOnlineIds() {
  const cutoff = Date.now() - 25000;
  const ids = [];
  for (const [uid, ts] of onlineUsers.entries()) {
    if (ts >= cutoff) ids.push(uid);
    else onlineUsers.delete(uid);
  }
  return ids;
}

function readState() {
  if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  return null;
}

function writeState(data) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function broadcastEvent(payload) {
  const dataStr = `data: ${JSON.stringify(payload)}\n\n`;
  sseClients = sseClients.filter(res => {
    try { res.write(dataStr); return true; } catch (e) { return false; }
  });
}

function mergeMessageArrays(existingArr = [], incomingArr = [], deletedIds = []) {
  const delSet = new Set(Array.isArray(deletedIds) ? deletedIds : []);
  const map = new Map();
  for (const m of existingArr) {
    if (m && m.id && !delSet.has(m.id)) map.set(m.id, m);
  }
  for (const m of incomingArr) {
    if (m && m.id && !delSet.has(m.id)) map.set(m.id, m);
  }
  return Array.from(map.values()).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function unionById(existingArr = [], incomingArr = []) {
  const map = new Map();
  for (const item of existingArr) if (item && item.id) map.set(item.id, item);
  for (const item of incomingArr) if (item && item.id) map.set(item.id, item);
  return Array.from(map.values());
}

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write('retry: 1000\n\n');
  sseClients.push(res);
  req.on('close', () => { sseClients = sseClients.filter(c => c !== res); });
});

app.get('/api/state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const st = readState();
    if (st) st._onlineIds = getOnlineIds();
    return res.json(st);
  } catch (err) {
    return res.status(500).json({ error: 'State o‘qishda xatolik' });
  }
});

app.post('/api/state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const incoming = req.body || {};
    const existing = readState();

    const isAdminSave = Boolean(incoming._isAdmin);
    const actorUserId = incoming._actorUserId || null;
    const clientKnownTs = Number(incoming._clientKnownUpdatedAt || 0);
    const forceClearAllChats = Boolean(incoming._forceClearAllChats);
    const forceClearChat = Boolean(incoming._forceClearChat) || forceClearAllChats;
    const deletedChatIds = Array.isArray(incoming._deletedChatIds) ? incoming._deletedChatIds : [];
    const forceClearDmKey = incoming._forceClearDmKey || null;
    const deletedDmIds = Array.isArray(incoming._deletedDmIds) ? incoming._deletedDmIds : [];
    const forceResetViktorina = Boolean(incoming._forceResetViktorina);

    if (existing) {
      if (forceClearAllChats) {
        incoming.chatMessages = [];
        incoming.privateChats = {};
      } else {
        if (!forceClearChat && Array.isArray(existing.chatMessages) && Array.isArray(incoming.chatMessages)) {
          incoming.chatMessages = mergeMessageArrays(existing.chatMessages, incoming.chatMessages, deletedChatIds);
        }
        const mergedPrivate = {};
        const existingPrivate = existing.privateChats && typeof existing.privateChats === 'object' ? existing.privateChats : {};
        const incomingPrivate = incoming.privateChats && typeof incoming.privateChats === 'object' ? incoming.privateChats : {};
        const allKeys = new Set([...Object.keys(existingPrivate), ...Object.keys(incomingPrivate)]);
        for (const k of allKeys) {
          if (forceClearDmKey === k) mergedPrivate[k] = [];
          else mergedPrivate[k] = mergeMessageArrays(existingPrivate[k] || [], incomingPrivate[k] || [], deletedDmIds);
        }
        incoming.privateChats = mergedPrivate;
      }

      if (!forceResetViktorina) {
        incoming.viktorinaPlayed = {
          ...(existing.viktorinaPlayed || {}),
          ...(incoming.viktorinaPlayed || {})
        };
      }

      if (Array.isArray(existing.notifications) || Array.isArray(incoming.notifications)) {
        incoming.notifications = unionById(existing.notifications || [], incoming.notifications || []).slice(0, 60);
      }

      // If a non-admin client had stale state, protect Founder-managed collections from being overwritten
      if (!isAdminSave && existing._updatedAt && clientKnownTs < existing._updatedAt) {
        const founderKeys = [
          'newsPosts', 'libraryBooks', 'olympiads', 'courses', 'cpProblems',
          'mathProblems', 'viktorinaQuestions', 'timetable', 'homeworks',
          'ballonDor', 'customPolls', 'marketItems', 'profileFrames', 'tournament',
          'bsbChsbCountdown', 'attendance', 'attendanceBonusDays', 'quickPoll',
          'weeklyRivals', 'weeklyRivalsAwarded'
        ];
        for (const k of founderKeys) {
          if (existing[k] !== undefined) incoming[k] = existing[k];
        }
        if (Array.isArray(existing.galleryPosts)) {
          incoming.galleryPosts = unionById(existing.galleryPosts, incoming.galleryPosts || []);
        }
        if (Array.isArray(existing.advices)) {
          incoming.advices = unionById(existing.advices, incoming.advices || []);
        }
        if (Array.isArray(existing.purchases)) {
          incoming.purchases = unionById(existing.purchases, incoming.purchases || []);
        }
        if (Array.isArray(existing.cpSubmissions)) {
          incoming.cpSubmissions = unionById(existing.cpSubmissions, incoming.cpSubmissions || []);
        }
        if (Array.isArray(existing.forumPosts)) {
          incoming.forumPosts = unionById(existing.forumPosts, incoming.forumPosts || []);
        }
        if (Array.isArray(existing.gazetaArticles)) {
          incoming.gazetaArticles = unionById(existing.gazetaArticles, incoming.gazetaArticles || []);
        }
        if (existing.dailyGoals && typeof existing.dailyGoals === 'object') {
          incoming.dailyGoals = { ...existing.dailyGoals, ...(incoming.dailyGoals || {}) };
        }
        if (Array.isArray(existing.users) && Array.isArray(incoming.users)) {
          const incMap = new Map(incoming.users.map(u => [u.id, u]));
          incoming.users = existing.users.map(eu => {
            if (actorUserId && eu.id === actorUserId && incMap.has(eu.id)) {
              const iu = incMap.get(eu.id);
              return { ...iu, role: eu.role, subscription: eu.subscription };
            }
            return eu;
          });
        }
      }
    }

    delete incoming._isAdmin;
    delete incoming._actorUserId;
    delete incoming._clientKnownUpdatedAt;
    delete incoming._forceClearAllChats;
    delete incoming._forceClearChat;
    delete incoming._deletedChatIds;
    delete incoming._forceClearDmKey;
    delete incoming._deletedDmIds;
    delete incoming._forceResetViktorina;

    incoming._updatedAt = Date.now();
    writeState(incoming);
    broadcastEvent({
      type: 'state_updated',
      _updatedAt: incoming._updatedAt,
      _forceClearAllChats: forceClearAllChats,
      _forceClearChat: forceClearChat,
      _deletedChatIds: deletedChatIds,
      _deletedDmIds: deletedDmIds,
      _forceClearDmKey: forceClearDmKey,
      onlineIds: getOnlineIds()
    });
    return res.json({ ok: true, _updatedAt: incoming._updatedAt });
  } catch (err) {
    return res.status(500).json({ error: 'State saqlashda xatolik' });
  }
});

app.post('/api/chat', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const msg = req.body;
    let current = readState();
    if (!current) current = { chatMessages: [] };
    if (!Array.isArray(current.chatMessages)) current.chatMessages = [];
    if (msg && msg.id && !current.chatMessages.some(m => m.id === msg.id)) current.chatMessages.push(msg);
    current._updatedAt = Date.now();
    writeState(current);
    broadcastEvent({ type: 'chat', _updatedAt: current._updatedAt, chatMessages: current.chatMessages });
    return res.json({ ok: true, chatMessages: current.chatMessages });
  } catch (err) {
    return res.status(500).json({ error: 'Chat xabarini saqlashda xatolik' });
  }
});

app.post('/api/presence', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { userId, offline } = req.body || {};
  if (userId) {
    if (offline) onlineUsers.delete(userId);
    else onlineUsers.set(userId, Date.now());
  }
  const onlineIds = getOnlineIds();
  broadcastEvent({ type: 'presence', onlineIds });
  return res.json({ ok: true, onlineIds });
});

app.get('/api/chess', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ rooms: Object.values(onlineChessRooms) });
});

app.post('/api/chess', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { room } = req.body || {};
  if (room && room.id) {
    onlineChessRooms[room.id] = room;
    broadcastEvent({ type: 'chess', room });
  }
  return res.json({ ok: true, rooms: Object.values(onlineChessRooms) });
});

app.post('/api/dm', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { pairKey, msg } = req.body || {};
    if (!pairKey || !msg) return res.status(400).json({ error: 'Invalid DM' });
    let current = readState();
    if (!current) current = { privateChats: {} };
    if (!current.privateChats) current.privateChats = {};
    if (!Array.isArray(current.privateChats[pairKey])) current.privateChats[pairKey] = [];
    if (!current.privateChats[pairKey].some(m => m.id === msg.id)) {
      current.privateChats[pairKey].push(msg);
    }
    current._updatedAt = Date.now();
    writeState(current);
    broadcastEvent({ type: 'dm', pairKey, messages: current.privateChats[pairKey], _updatedAt: current._updatedAt });
    return res.json({ ok: true, messages: current.privateChats[pairKey] });
  } catch (err) {
    return res.status(500).json({ error: 'DM saqlashda xatolik' });
  }
});

app.post('/api/dm/manage', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { pairKey, msgId, clearAll } = req.body || {};
    if (!pairKey) return res.status(400).json({ error: 'Invalid pairKey' });
    let current = readState();
    if (!current || !current.privateChats) return res.json({ ok: true, messages: [] });
    if (clearAll) {
      current.privateChats[pairKey] = [];
    } else if (msgId && Array.isArray(current.privateChats[pairKey])) {
      current.privateChats[pairKey] = current.privateChats[pairKey].filter(m => m.id !== msgId);
    }
    current._updatedAt = Date.now();
    writeState(current);
    broadcastEvent({ type: 'dm', pairKey, messages: current.privateChats[pairKey] || [], _updatedAt: current._updatedAt });
    return res.json({ ok: true, messages: current.privateChats[pairKey] || [] });
  } catch (err) {
    return res.status(500).json({ error: 'DM boshqarishda xatolik' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(INDEX_HTML);
});

app.listen(PORT, () => {
  console.log(`6-d sinf portali ishga tushdi: http://localhost:${PORT}`);
});
