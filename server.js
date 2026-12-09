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
const onlineUsers = new Map(); // userId -> lastSeenMs
let onlineChessRooms = {}; // roomId -> roomState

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

    const forceClearChat = Boolean(incoming._forceClearChat);
    const deletedChatIds = Array.isArray(incoming._deletedChatIds) ? incoming._deletedChatIds : [];
    const forceClearDmKey = incoming._forceClearDmKey || null;
    const deletedDmIds = Array.isArray(incoming._deletedDmIds) ? incoming._deletedDmIds : [];
    const forceResetViktorina = Boolean(incoming._forceResetViktorina);

    if (existing) {
      if (!forceClearChat && Array.isArray(existing.chatMessages) && Array.isArray(incoming.chatMessages)) {
        incoming.chatMessages = mergeMessageArrays(existing.chatMessages, incoming.chatMessages, deletedChatIds);
      }
      // Preserve offline/server 1v1 privateChats!
      const mergedPrivate = {};
      const existingPrivate = existing.privateChats && typeof existing.privateChats === 'object' ? existing.privateChats : {};
      const incomingPrivate = incoming.privateChats && typeof incoming.privateChats === 'object' ? incoming.privateChats : {};
      const allKeys = new Set([...Object.keys(existingPrivate), ...Object.keys(incomingPrivate)]);
      for (const k of allKeys) {
        if (forceClearDmKey === k) {
          mergedPrivate[k] = [];
        } else {
          mergedPrivate[k] = mergeMessageArrays(existingPrivate[k] || [], incomingPrivate[k] || [], deletedDmIds);
        }
      }
      incoming.privateChats = mergedPrivate;

      // Merge viktorinaPlayed
      if (!forceResetViktorina) {
        incoming.viktorinaPlayed = {
          ...(existing.viktorinaPlayed || {}),
          ...(incoming.viktorinaPlayed || {})
        };
      }

      // Merge notifications
      if (Array.isArray(existing.notifications) || Array.isArray(incoming.notifications)) {
        const nMap = new Map();
        for (const n of (existing.notifications || [])) if (n && n.id) nMap.set(n.id, n);
        for (const n of (incoming.notifications || [])) if (n && n.id) nMap.set(n.id, n);
        incoming.notifications = Array.from(nMap.values()).slice(0, 60);
      }
    }

    delete incoming._forceClearChat;
    delete incoming._deletedChatIds;
    delete incoming._forceClearDmKey;
    delete incoming._deletedDmIds;
    delete incoming._forceResetViktorina;

    incoming._updatedAt = Date.now();
    writeState(incoming);
    broadcastEvent({
      type: 'state',
      _updatedAt: incoming._updatedAt,
      chatMessages: incoming.chatMessages,
      privateChats: incoming.privateChats,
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
    if (Array.isArray(current.users) && msg && msg.userId) {
      const sender = current.users.find(u => u.id === msg.userId);
      if (sender && sender.chatMuted) {
        return res.status(403).json({ error: 'Chatda yozish cheklangan' });
      }
      if (sender && sender.role !== 'admin' && !sender.canPrivateChat) {
        return res.status(403).json({ error: 'Shaxsiy chatga ruxsat berilmagan' });
      }
    }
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

// Online / Offline Presence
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

// Online Chess Rooms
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
    if (Array.isArray(current.users) && msg.fromId) {
      const sender = current.users.find(u => u.id === msg.fromId);
      if (sender && sender.chatMuted) {
        return res.status(403).json({ error: 'Chatda yozish cheklangan' });
      }
    }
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
