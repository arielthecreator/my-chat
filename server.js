const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 15 * 1024 * 1024
});

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '2311';
const ADMIN_SECRET_KEY = process.env.ADMIN_SECRET_KEY || '';
const OWNER_DEVICE_TOKEN = process.env.OWNER_DEVICE_TOKEN || '';

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get('/push-config', (req, res) => {
    const publicKey = process.env.VAPID_PUBLIC_KEY || '';
    res.json({ enabled: Boolean(publicKey), publicKey });
});

const pushSubscriptions = new Map();
app.post('/push-subscribe', (req, res) => {
    const { sessionId, subscription } = req.body || {};
    if (sessionId && subscription) {
        pushSubscriptions.set(sessionId, subscription);
    }
    res.json({ ok: true });
});

const usersBySession = new Map(); // sessionId -> user record
const socketToSession = new Map(); // socket.id -> sessionId
const verifiedAdminSessions = new Set(); // sessionIds שאומתו באמת בשרת
const activeBans = new Map(); // key -> { key, sessionId, nickname, expiresAt }
const adminReports = [];

let ownerSessionId = null; // נועל את הבעלות על הכינוי אריאל לסשן אחד מאומת

const roomMessages = {
    public: []
};
const privateRooms = {};
const cameraViewers = new Map();
const activeBroadcasters = new Map();

function isArielName(nick) {
    const cleaned = String(nick || '').trim().toLowerCase();
    return cleaned === 'אריאל' || cleaned === 'ariel';
}

function isVerifiedAdmin(sessionId) {
    const user = usersBySession.get(sessionId);
    return Boolean(
        sessionId &&
        user &&
        isArielName(user.nickname) &&
        verifiedAdminSessions.has(sessionId) &&
        (!ownerSessionId || ownerSessionId === sessionId)
    );
}

function nowTimeStr() {
    return new Date().toLocaleTimeString('he-IL', {
        timeZone: 'Asia/Jerusalem',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function cleanExpiredBans() {
    const now = Date.now();
    for (const [key, ban] of activeBans.entries()) {
        if (ban.expiresAt <= now) activeBans.delete(key);
    }
}

function getActiveBanFor(sessionId, nickname) {
    cleanExpiredBans();
    const nickKey = `nick:${String(nickname || '').trim().toLowerCase()}`;
    const sessKey = sessionId ? `sess:${sessionId}` : '';
    return activeBans.get(sessKey) || activeBans.get(nickKey) || null;
}

function getAllUsersList() {
    return Array.from(usersBySession.values()).map(u => ({
        id: u.socketId || u.sessionId,
        sessionId: u.sessionId,
        nickname: u.nickname,
        online: Boolean(u.online),
        lastSeen: u.lastSeen,
        joinedAt: u.joinedAt,
        canSendImages: Boolean(u.canSendImages),
        cameraReady: Boolean(u.cameraReady)
    }));
}

function broadcastData() {
    cleanExpiredBans();
    const payload = {
        allUsers: getAllUsersList(),
        privateRooms,
        activeBans: {
            nicknames: Array.from(activeBans.values())
        }
    };
    io.emit('update-data', payload);
}

function sendRoomMessages(socket, roomId) {
    if (!roomMessages[roomId]) roomMessages[roomId] = [];
    socket.emit('load-messages', roomMessages[roomId]);
}

function emitToAdmins(event, data) {
    for (const [sid, sessId] of socketToSession.entries()) {
        if (isVerifiedAdmin(sessId)) {
            io.to(sid).emit(event, data);
        }
    }
}

function isNicknameTakenByOtherOnline(nick, currentSessId) {
    const target = String(nick || '').trim().toLowerCase();
    for (const [sessId, u] of usersBySession.entries()) {
        if (sessId !== currentSessId && u.online && String(u.nickname || '').trim().toLowerCase() === target) {
            return true;
        }
    }
    return false;
}

io.on('connection', (socket) => {
    socket.on('join', ({ nickname, sessionId, ownerToken }) => {
        let cleanNick = String(nickname || '').trim();
        if (!cleanNick) return;

        // יוצר sessionId ייחודי לחיבור אם אין או אם שייך כבר למישהו אחר מחובר
        let sessId = String(sessionId || '').trim();
        if (!sessId || sessId.length < 8) {
            sessId = 'sess_' + crypto.randomUUID();
        }
        const existingForSess = usersBySession.get(sessId);
        if (existingForSess && existingForSess.online && existingForSess.socketId !== socket.id) {
            sessId = 'sess_' + crypto.randomUUID();
        }

        // אם מישהו מנסה להיכנס בשם אריאל בלי שהסשן שלו הוא הבעלים המאומת
        if (isArielName(cleanNick)) {
            const tokenOk = !OWNER_DEVICE_TOKEN || String(ownerToken || '') === String(OWNER_DEVICE_TOKEN);
            if (!tokenOk || (ownerSessionId && ownerSessionId !== sessId)) {
                cleanNick = `אריאל_${sessId.slice(-4)}`;
                socket.emit('error-msg', 'הכינוי "אריאל" שמור לבעלים בלבד. נכנסת כ-' + cleanNick);
            }
        }

        // מניעת ערבוב זהות אם כינוי רגיל כבר מחובר אצל מישהו אחר
        if (!isArielName(cleanNick) && isNicknameTakenByOtherOnline(cleanNick, sessId)) {
            cleanNick = `${cleanNick}_${sessId.slice(-4)}`;
            socket.emit('error-msg', 'הכינוי כבר בשימוש כעת. נכנסת כ-' + cleanNick);
        }

        const ban = getActiveBanFor(sessId, cleanNick);
        if (ban) {
            socket.emit('banned', { reason: `המשתמש או הכינוי חסום עד ${new Date(ban.expiresAt).toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem' })}` });
            return;
        }

        const existing = usersBySession.get(sessId);
        const isAdmin = isVerifiedAdmin(sessId);
        const userRecord = {
            sessionId: sessId,
            socketId: socket.id,
            nickname: cleanNick,
            online: true,
            lastSeen: Date.now(),
            joinedAt: existing?.joinedAt || Date.now(),
            canSendImages: isAdmin ? true : Boolean(existing?.canSendImages),
            cameraReady: Boolean(existing?.cameraReady),
            currentRoom: existing?.currentRoom || 'public'
        };

        usersBySession.set(sessId, userRecord);
        socketToSession.set(socket.id, sessId);

        socket.join('public');
        if (userRecord.currentRoom !== 'public' && privateRooms[userRecord.currentRoom]) {
            socket.join(userRecord.currentRoom);
        }

        socket.emit('session-confirmed', {
            sessionId: sessId,
            nickname: cleanNick,
            isAdmin
        });
        if (isAdmin) {
            socket.emit('reports-update', adminReports);
        }

        sendRoomMessages(socket, userRecord.currentRoom);
        broadcastData();
    });

    socket.on('set-camera-ready', (ready) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;
        user.cameraReady = Boolean(ready);
        broadcastData();
    });

    socket.on('verify-admin', (payload) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user || !isArielName(user.nickname)) {
            socket.emit('admin-success', false);
            return;
        }

        let password = '';
        let secretKey = '';
        let ownerToken = '';
        if (payload && typeof payload === 'object') {
            password = String(payload.password || '').trim();
            secretKey = String(payload.secretKey || '').trim();
            ownerToken = String(payload.ownerToken || '').trim();
        } else {
            password = String(payload || '').trim();
        }

        const passwordOk = password === String(ADMIN_PASSWORD);
        const secretOk = !ADMIN_SECRET_KEY || secretKey === String(ADMIN_SECRET_KEY);
        const tokenOk = !OWNER_DEVICE_TOKEN || ownerToken === String(OWNER_DEVICE_TOKEN);

        if (!passwordOk || !secretOk || !tokenOk) {
            socket.emit('admin-success', false);
            return;
        }

        if (ownerSessionId && ownerSessionId !== sessId) {
            socket.emit('admin-success', false);
            return;
        }

        ownerSessionId = sessId;
        verifiedAdminSessions.add(sessId);
        user.canSendImages = true;
        socket.emit('admin-success', true);
        socket.emit('session-confirmed', { sessionId: sessId, nickname: user.nickname, isAdmin: true });
        socket.emit('reports-update', adminReports);
        broadcastData();
    });

    socket.on('switch-room', (roomId) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;

        if (roomId !== 'public') {
            const room = privateRooms[roomId];
            const isMember = room && (
                (room.memberSessionIds && room.memberSessionIds.includes(sessId)) ||
                (room.members && room.members.includes(user.nickname)) ||
                isVerifiedAdmin(sessId)
            );
            if (!isMember) {
                socket.emit('error-msg', 'אין לך גישה לחדר זה.');
                return;
            }
        }

        socket.leave(user.currentRoom);
        user.currentRoom = roomId || 'public';
        socket.join(user.currentRoom);
        sendRoomMessages(socket, user.currentRoom);
    });

    socket.on('typing', (isTyping) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;
        socket.to(user.currentRoom).emit('user-typing', { nickname: user.nickname, isTyping: Boolean(isTyping) });
    });

    socket.on('chat-message', (msgData) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;

        const ban = getActiveBanFor(sessId, user.nickname);
        if (ban) {
            socket.emit('banned', { reason: 'המשתמש חסום.' });
            return;
        }

        const type = msgData?.type === 'image' || msgData?.type === 'audio' ? msgData.type : 'text';
        if (type === 'image' && !user.canSendImages && !isVerifiedAdmin(sessId)) {
            socket.emit('error-msg', 'אין לך הרשאה לשלוח תמונות.');
            return;
        }

        const roomId = user.currentRoom || 'public';
        if (!roomMessages[roomId]) roomMessages[roomId] = [];

        const message = {
            id: 'msg_' + crypto.randomUUID(),
            senderSessionId: sessId,
            senderSocketId: socket.id,
            nickname: user.nickname,
            role: isVerifiedAdmin(sessId) ? 'מנהל' : '',
            type,
            text: String(msgData?.text || '').slice(0, 2000),
            mediaData: type === 'text' ? null : msgData?.mediaData,
            replyTo: msgData?.replyTo || null,
            time: nowTimeStr(),
            reactions: {},
            readBy: [sessId],
            isAllRead: false
        };

        roomMessages[roomId].push(message);
        if (roomMessages[roomId].length > 200) roomMessages[roomId].shift();

        io.to(roomId).emit('new-message', message);

        if (roomId !== 'public') {
            const room = privateRooms[roomId];
            if (room) {
                for (const [sid, sSessId] of socketToSession.entries()) {
                    if (sid !== socket.id && room.memberSessionIds?.includes(sSessId)) {
                        io.to(sid).emit('room-notification', { roomId });
                    }
                }
            }
        }
    });

    socket.on('mark-as-read', () => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;
        const msgs = roomMessages[user.currentRoom] || [];
        let changed = false;
        for (const m of msgs) {
            if (!m.readBy.includes(sessId)) {
                m.readBy.push(sessId);
                m.isAllRead = m.readBy.length > 1;
                changed = true;
            }
        }
        if (changed) io.to(user.currentRoom).emit('update-messages-status', msgs);
    });

    socket.on('reaction-message', ({ messageId, emoji }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user || !messageId || !emoji) return;
        const msgs = roomMessages[user.currentRoom] || [];
        const msg = msgs.find(m => m.id === messageId);
        if (!msg) return;
        msg.reactions[sessId] = { emoji: String(emoji).slice(0, 8), nickname: user.nickname };
        io.to(user.currentRoom).emit('message-reaction-updated', { messageId, reactions: msg.reactions });
    });

    socket.on('delete-message', (messageId) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;
        const msgs = roomMessages[user.currentRoom] || [];
        const idx = msgs.findIndex(m => m.id === messageId);
        if (idx === -1) return;
        const msg = msgs[idx];
        if (msg.senderSessionId !== sessId && !isVerifiedAdmin(sessId)) return;
        msgs.splice(idx, 1);
        io.to(user.currentRoom).emit('message-deleted', messageId);
    });

    socket.on('create-private-room', ({ roomName, targetNickname, targetSessionId }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;
        const roomId = 'room_' + crypto.randomUUID().slice(0, 8);
        const targetUser = Array.from(usersBySession.values()).find(u => u.sessionId === targetSessionId || u.nickname === targetNickname);
        const members = [user.nickname];
        const memberSessionIds = [sessId];
        if (targetUser && !memberSessionIds.includes(targetUser.sessionId)) {
            members.push(targetUser.nickname);
            memberSessionIds.push(targetUser.sessionId);
        }
        privateRooms[roomId] = {
            id: roomId,
            name: String(roomName || 'צ\'אט אישי').slice(0, 60),
            members,
            memberSessionIds,
            admins: [user.nickname],
            settings: { editNameBy: 'all', addMembersBy: 'all' }
        };
        roomMessages[roomId] = [];
        broadcastData();
        socket.emit('room-created', roomId);
    });

    socket.on('create-group-room', ({ roomName, selectedMembers = [], selectedSessionIds = [] }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;
        const roomId = 'grp_' + crypto.randomUUID().slice(0, 8);
        const memberSessionIds = Array.from(new Set([sessId, ...selectedSessionIds]));
        const members = Array.from(new Set([user.nickname, ...selectedMembers]));
        privateRooms[roomId] = {
            id: roomId,
            name: String(roomName || 'קבוצה').slice(0, 60),
            members,
            memberSessionIds,
            admins: [user.nickname],
            settings: { editNameBy: 'admin', addMembersBy: 'admin' }
        };
        roomMessages[roomId] = [];
        broadcastData();
        socket.emit('room-created', roomId);
    });

    socket.on('update-group-settings', ({ roomId, newName, settings }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        const room = privateRooms[roomId];
        if (!user || !room) return;
        const isGroupAdmin = room.admins.includes(user.nickname) || isVerifiedAdmin(sessId);
        if (newName && (isGroupAdmin || room.settings.editNameBy === 'all')) {
            room.name = String(newName).slice(0, 60);
        }
        if (settings && isGroupAdmin) {
            room.settings = { ...room.settings, ...settings };
        }
        broadcastData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('manage-group-member', ({ roomId, targetNickname, action }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        const room = privateRooms[roomId];
        if (!user || !room) return;
        if (!room.admins.includes(user.nickname) && !isVerifiedAdmin(sessId)) return;

        if (action === 'promote' && !room.admins.includes(targetNickname)) room.admins.push(targetNickname);
        if (action === 'demote') room.admins = room.admins.filter(n => n !== targetNickname);
        if (action === 'remove') {
            room.members = room.members.filter(n => n !== targetNickname);
            room.admins = room.admins.filter(n => n !== targetNickname);
        }
        broadcastData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('add-members-to-group', ({ roomId, newMembers = [], newSessionIds = [] }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        const room = privateRooms[roomId];
        if (!user || !room) return;
        const allowed = room.admins.includes(user.nickname) || isVerifiedAdmin(sessId) || room.settings.addMembersBy === 'all';
        if (!allowed) return;
        room.members = Array.from(new Set([...room.members, ...newMembers]));
        room.memberSessionIds = Array.from(new Set([...room.memberSessionIds, ...newSessionIds]));
        broadcastData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('leave-group', (roomId) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        const room = privateRooms[roomId];
        if (!user || !room) return;
        room.members = room.members.filter(n => n !== user.nickname);
        room.memberSessionIds = room.memberSessionIds.filter(id => id !== sessId);
        socket.leave(roomId);
        user.currentRoom = 'public';
        socket.emit('left-room-success');
        broadcastData();
    });

    socket.on('delete-private-room', (roomId) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        delete privateRooms[roomId];
        delete roomMessages[roomId];
        io.emit('room-deleted-by-admin', roomId);
        broadcastData();
    });

    socket.on('clear-current-chat', (roomId) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        const targetRoom = roomId || 'public';
        roomMessages[targetRoom] = [];
        io.to(targetRoom).emit('load-messages', []);
    });

    socket.on('toggle-image-permission', (targetSessionId) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        const target = usersBySession.get(targetSessionId);
        if (!target) return;
        target.canSendImages = !target.canSendImages;
        broadcastData();
    });

    socket.on('submit-report', ({ targetSessionId, targetNickname, reason }) => {
        const sessId = socketToSession.get(socket.id);
        const reporter = usersBySession.get(sessId);
        if (!reporter || !reason) return;
        const report = {
            id: 'rep_' + crypto.randomUUID().slice(0, 8),
            reporterNick: reporter.nickname,
            targetSessionId,
            targetNickname: targetNickname || 'לא ידוע',
            reason: String(reason).slice(0, 400),
            time: nowTimeStr()
        };
        adminReports.unshift(report);
        socket.emit('report-submitted', 'הדיווח נשלח למנהל.');
        emitToAdmins('reports-update', adminReports);
    });

    socket.on('dismiss-report', (reportId) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        const idx = adminReports.findIndex(r => r.id === reportId);
        if (idx !== -1) adminReports.splice(idx, 1);
        emitToAdmins('reports-update', adminReports);
    });

    socket.on('ban-user', ({ targetId, targetNickname, durationMs, reportId }) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        const expiresAt = Date.now() + Math.max(60000, Number(durationMs) || 3600000);
        if (targetId) {
            const k = `sess:${targetId}`;
            activeBans.set(k, { key: k, sessionId: targetId, nickname: targetNickname || targetId, expiresAt });
            const targetUser = usersBySession.get(targetId);
            if (targetUser?.socketId) {
                io.to(targetUser.socketId).emit('banned', { reason: 'נחסמת זמנית על ידי המנהל.' });
            }
        }
        if (targetNickname) {
            const k = `nick:${String(targetNickname).trim().toLowerCase()}`;
            activeBans.set(k, { key: k, sessionId: targetId || '', nickname: targetNickname, expiresAt });
        }
        if (reportId) {
            const idx = adminReports.findIndex(r => r.id === reportId);
            if (idx !== -1) adminReports.splice(idx, 1);
            emitToAdmins('reports-update', adminReports);
        }
        broadcastData();
    });

    socket.on('unban-user', ({ key, sessionId }) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        if (key) activeBans.delete(key);
        if (sessionId) activeBans.delete(`sess:${sessionId}`);
        broadcastData();
    });

    socket.on('request-camera-permission', ({ targetSessionId }) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        const target = usersBySession.get(targetSessionId);
        if (!target?.socketId) return;
        cameraViewers.set(targetSessionId, socket.id);
        io.to(target.socketId).emit('camera-permission-request');
    });

    socket.on('camera-permission-response', ({ accepted }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        if (!user) return;
        const adminSocketId = cameraViewers.get(sessId);
        if (adminSocketId) {
            io.to(adminSocketId).emit('camera-permission-result', {
                targetNickname: user.nickname,
                accepted: Boolean(accepted)
            });
            if (accepted) {
                activeBroadcasters.set(sessId, adminSocketId);
            } else {
                cameraViewers.delete(sessId);
            }
        }
    });

    socket.on('camera-frame-stream', ({ frame }) => {
        const sessId = socketToSession.get(socket.id);
        const user = usersBySession.get(sessId);
        const adminSocketId = activeBroadcasters.get(sessId);
        if (!user || !adminSocketId || !frame) return;
        io.to(adminSocketId).emit('camera-frame-stream', {
            targetNickname: user.nickname,
            frame
        });
    });

    socket.on('stop-camera-stream', () => {
        const sessId = socketToSession.get(socket.id);
        const adminSocketId = activeBroadcasters.get(sessId) || cameraViewers.get(sessId);
        activeBroadcasters.delete(sessId);
        cameraViewers.delete(sessId);
        if (adminSocketId) io.to(adminSocketId).emit('camera-stream-stopped');
    });

    socket.on('admin-stop-camera-view', ({ targetSessionId }) => {
        const sessId = socketToSession.get(socket.id);
        if (!isVerifiedAdmin(sessId)) return;
        const target = usersBySession.get(targetSessionId);
        activeBroadcasters.delete(targetSessionId);
        cameraViewers.delete(targetSessionId);
        if (target?.socketId) io.to(target.socketId).emit('force-stop-camera-stream');
    });

    socket.on('disconnect', () => {
        const sessId = socketToSession.get(socket.id);
        socketToSession.delete(socket.id);
        if (!sessId) return;
        const user = usersBySession.get(sessId);
        if (user) {
            user.online = false;
            user.lastSeen = Date.now();
        }
        if (ownerSessionId === sessId) {
            verifiedAdminSessions.delete(sessId);
            ownerSessionId = null;
        }
        const adminSocketId = activeBroadcasters.get(sessId) || cameraViewers.get(sessId);
        activeBroadcasters.delete(sessId);
        cameraViewers.delete(sessId);
        if (adminSocketId) io.to(adminSocketId).emit('camera-stream-stopped');
        broadcastData();
    });
});

server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
