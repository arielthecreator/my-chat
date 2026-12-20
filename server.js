const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 15 * 1024 * 1024
});

app.use(express.json());
app.use(express.static('public'));

const DATA_FILE = path.join(__dirname, 'chat-users.json');
const PUSH_FILE = path.join(__dirname, 'push-subscriptions.json');
const ADMIN_PASSWORD = "2311";

let webpush = null;
try {
    webpush = require('web-push');
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
        webpush.setVapidDetails(
            process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
            process.env.VAPID_PUBLIC_KEY,
            process.env.VAPID_PRIVATE_KEY
        );
    }
} catch (_) {
    webpush = null;
}

function normalizeNick(nick) {
    return (nick || '').trim().toLowerCase();
}

function formatBanTime(expiresAt) {
    return new Date(expiresAt).toLocaleTimeString('he-IL', {
        timeZone: 'Asia/Jerusalem',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function loadPersistedUsers() {
    try {
        if (fs.existsSync(DATA_FILE)) {
            const raw = fs.readFileSync(DATA_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                Object.keys(parsed).forEach(sessId => {
                    parsed[sessId].online = false;
                    parsed[sessId].id = sessId;
                });
                return parsed;
            }
        }
    } catch (err) {
        console.error('שגיאה בטעינת משתמשים שמורים:', err);
    }
    return {};
}

function savePersistedUsers(usersObj) {
    try {
        fs.writeFileSync(DATA_FILE, JSON.stringify(usersObj, null, 2), 'utf8');
    } catch (err) {
        console.error('שגיאה בשמירת משתמשים:', err);
    }
}

function loadPushSubscriptions() {
    try {
        if (fs.existsSync(PUSH_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(PUSH_FILE, 'utf8'));
            return parsed && typeof parsed === 'object' ? parsed : {};
        }
    } catch (err) {
        console.error('שגיאה בטעינת מנויי התראות:', err);
    }
    return {};
}

function savePushSubscriptions(subs) {
    try {
        fs.writeFileSync(PUSH_FILE, JSON.stringify(subs, null, 2), 'utf8');
    } catch (err) {
        console.error('שגיאה בשמירת מנויי התראות:', err);
    }
}

let users = loadPersistedUsers();
let pushSubscriptions = loadPushSubscriptions();
let socketToSession = {};
let messages = { 'public': [] };
let privateRooms = {};
let reports = [];

let bannedSessions = {};
let bannedNicknames = {};

let currentAdminSessionId = Object.keys(users).find(sId => users[sId] && users[sId].isAdmin) || null;

app.get('/push-config', (req, res) => {
    res.json({
        enabled: Boolean(webpush && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY),
        publicKey: process.env.VAPID_PUBLIC_KEY || null
    });
});

app.post('/push-subscribe', (req, res) => {
    const { sessionId, subscription } = req.body || {};
    if (!sessionId || !subscription || !subscription.endpoint) {
        return res.status(400).json({ ok: false });
    }
    pushSubscriptions[sessionId] = subscription;
    savePushSubscriptions(pushSubscriptions);
    res.json({ ok: true });
});

async function sendOfflinePushNotifications(senderSessionId, title, body, roomId) {
    if (!webpush || !process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return;
    const payload = JSON.stringify({ title, body, roomId });
    for (const sessId of Object.keys(pushSubscriptions)) {
        if (sessId === senderSessionId) continue;
        if (findSocketIdBySessionId(sessId)) continue;
        try {
            await webpush.sendNotification(pushSubscriptions[sessId], payload);
        } catch (err) {
            if (err && (err.statusCode === 404 || err.statusCode === 410)) {
                delete pushSubscriptions[sessId];
                savePushSubscriptions(pushSubscriptions);
            }
        }
    }
}

function cleanupExpiredBans() {
    const now = Date.now();
    for (let sId in bannedSessions) {
        if (bannedSessions[sId] <= now) delete bannedSessions[sId];
    }
    for (let nickKey in bannedNicknames) {
        if (bannedNicknames[nickKey].expiresAt <= now) delete bannedNicknames[nickKey];
    }
}

function getBanInfo(sessionId, nickname) {
    cleanupExpiredBans();
    const now = Date.now();
    const nickKey = normalizeNick(nickname);

    if (sessionId && bannedSessions[sessionId] && bannedSessions[sessionId] > now) {
        return { expiresAt: bannedSessions[sessionId], reasonType: 'session' };
    }
    if (nickKey && bannedNicknames[nickKey] && bannedNicknames[nickKey].expiresAt > now) {
        return { expiresAt: bannedNicknames[nickKey].expiresAt, reasonType: 'nickname' };
    }
    return null;
}

function findSocketIdBySessionId(sessionId) {
    for (let sId in socketToSession) {
        if (socketToSession[sId] === sessionId && io.sockets.sockets.get(sId)) {
            return sId;
        }
    }
    return null;
}

function emitReportsToAdmins() {
    const openReports = reports.filter(r => r.status !== 'dismissed');
    for (let sId in socketToSession) {
        const sessId = socketToSession[sId];
        if (users[sessId] && users[sessId].isAdmin) {
            io.to(sId).emit('reports-update', openReports);
        }
    }
}

function updateAllData() {
    cleanupExpiredBans();
    const byNick = new Map();
    Object.keys(users).forEach(sessId => {
        const u = users[sessId];
        const activeSocketId = findSocketIdBySessionId(sessId);
        const entry = {
            id: activeSocketId || sessId,
            sessionId: sessId,
            nickname: u.nickname,
            isAdmin: Boolean(u.isAdmin),
            canSendImages: Boolean(u.canSendImages),
            cameraReady: Boolean(u.cameraReady),
            online: Boolean(activeSocketId) && Boolean(u.online),
            lastSeen: u.lastSeen,
            joinedAt: u.joinedAt || null
        };
        const key = normalizeNick(u.nickname) || sessId;
        const prev = byNick.get(key);
        if (!prev || (!prev.online && entry.online)) {
            byNick.set(key, entry);
        }
    });
    const allUsers = Array.from(byNick.values());

    const activeBansList = Object.keys(bannedNicknames).map(k => ({
        key: k,
        nickname: bannedNicknames[k].nickname,
        sessionId: bannedNicknames[k].sessionId || null,
        expiresAt: bannedNicknames[k].expiresAt
    }));

    io.emit('update-data', {
        allUsers,
        privateRooms,
        activeBans: {
            nicknames: activeBansList
        }
    });
}

function checkAllReadStatus(roomId, message) {
    const roomSockets = io.sockets.adapter.rooms.get(roomId);
    if (!roomSockets) return false;

    let otherSocketsInRoom = 0;
    for (let socketId of roomSockets) {
        if (socketId !== message.senderSocketId) otherSocketsInRoom++;
    }
    if (otherSocketsInRoom === 0) return false;

    let readCountByOthers = 0;
    roomSockets.forEach(socketId => {
        if (socketId !== message.senderSocketId && message.readBy && message.readBy.includes(socketId)) {
            readCountByOthers++;
        }
    });

    return readCountByOthers >= otherSocketsInRoom;
}

io.on('connection', (socket) => {
    socket.on('join', (data) => {
        let { nickname, sessionId } = data || {};
        nickname = (nickname || 'אורח').trim() || 'אורח';
        let sessId = sessionId || ('dev_' + socket.id);

        const nickKey = normalizeNick(nickname);

        const existingSameNickKey = Object.keys(users).find(k =>
            normalizeNick(users[k].nickname) === nickKey &&
            !findSocketIdBySessionId(k)
        );
        if (existingSameNickKey && existingSameNickKey !== sessId) {
            const oldUser = users[existingSameNickKey];
            delete users[existingSameNickKey];
            if (currentAdminSessionId === existingSameNickKey) {
                currentAdminSessionId = sessId;
            }
            sessId = existingSameNickKey;
            users[sessId] = oldUser;
        }

        const banInfo = getBanInfo(sessId, nickname);
        if (banInfo) {
            const timeStr = formatBanTime(banInfo.expiresAt);
            socket.emit('banned', {
                reason: `משתמש נחסם על ידי הבעלים עד שעה ${timeStr}`,
                expiresAt: banInfo.expiresAt
            });
            socket.disconnect();
            return;
        }

        socketToSession[socket.id] = sessId;

        const existingUser = users[sessId];
        const keepAdmin = Boolean(
            (existingUser && existingUser.isAdmin) ||
            (currentAdminSessionId && currentAdminSessionId === sessId)
        );
        if (keepAdmin) currentAdminSessionId = sessId;

        users[sessId] = {
            id: socket.id,
            sessionId: sessId,
            nickname,
            isAdmin: keepAdmin,
            canSendImages: existingUser ? Boolean(existingUser.canSendImages || keepAdmin) : keepAdmin,
            cameraReady: existingUser ? Boolean(existingUser.cameraReady) : false,
            online: true,
            lastSeen: 'עכשיו',
            joinedAt: existingUser && existingUser.joinedAt ? existingUser.joinedAt : Date.now()
        };

        savePersistedUsers(users);

        socket.join('public');
        for (let rId in privateRooms) {
            const room = privateRooms[rId];
            if (room.memberSessionIds && room.memberSessionIds.includes(sessId)) {
                socket.join(rId);
            }
        }

        socket.emit('session-confirmed', { sessionId: sessId, isAdmin: keepAdmin });
        socket.emit('load-messages', messages['public'] || []);
        if (keepAdmin) {
            socket.emit('reports-update', reports.filter(r => r.status !== 'dismissed'));
        }
        updateAllData();
    });

    socket.on('verify-admin', (password) => {
        const sessId = socketToSession[socket.id];
        if (!sessId || !users[sessId]) return;

        if (password === ADMIN_PASSWORD) {
            if (currentAdminSessionId && currentAdminSessionId !== sessId) {
                const adminSockId = findSocketIdBySessionId(currentAdminSessionId);
                if (adminSockId && users[currentAdminSessionId] && users[currentAdminSessionId].online) {
                    socket.emit('error-msg', 'כבר קיים מנהל פעיל במערכת!');
                    socket.emit('admin-success', false);
                    return;
                }
            }
            Object.keys(users).forEach(k => {
                if (k !== sessId) users[k].isAdmin = false;
            });
            currentAdminSessionId = sessId;
            users[sessId].isAdmin = true;
            users[sessId].canSendImages = true;
            savePersistedUsers(users);
            socket.emit('admin-success', true);
            socket.emit('reports-update', reports.filter(r => r.status !== 'dismissed'));
            updateAllData();
        } else {
            socket.emit('admin-success', false);
        }
    });

    socket.on('set-camera-ready', (ready) => {
        const sessId = socketToSession[socket.id];
        if (!sessId || !users[sessId]) return;
        users[sessId].cameraReady = Boolean(ready);
        savePersistedUsers(users);
        updateAllData();
    });

    socket.on('request-camera-permission', (data) => {
        const adminSessId = socketToSession[socket.id];
        if (!adminSessId || !users[adminSessId] || !users[adminSessId].isAdmin) return;
        const targetSessId = data && data.targetSessionId;
        const targetSockId = targetSessId ? findSocketIdBySessionId(targetSessId) : null;
        if (!targetSockId) {
            socket.emit('error-msg', 'המשתמש אינו מחובר כרגע.');
            return;
        }
        io.to(targetSockId).emit('camera-permission-request', {
            adminSessionId: adminSessId,
            adminNickname: users[adminSessId].nickname
        });
    });

    socket.on('camera-permission-response', (data) => {
        const targetSessId = socketToSession[socket.id];
        const targetUser = targetSessId ? users[targetSessId] : null;
        const adminSockId = currentAdminSessionId ? findSocketIdBySessionId(currentAdminSessionId) : null;
        if (adminSockId) {
            io.to(adminSockId).emit('camera-permission-result', {
                targetSessionId: targetSessId,
                targetNickname: targetUser ? targetUser.nickname : 'משתמש',
                accepted: Boolean(data && data.accepted)
            });
        }
    });

    socket.on('camera-frame-stream', (data) => {
        const targetSessId = socketToSession[socket.id];
        const targetUser = targetSessId ? users[targetSessId] : null;
        const adminSockId = currentAdminSessionId ? findSocketIdBySessionId(currentAdminSessionId) : null;
        if (adminSockId && data && data.frame) {
            io.to(adminSockId).emit('camera-frame-stream', {
                targetSessionId: targetSessId,
                targetNickname: targetUser ? targetUser.nickname : 'משתמש',
                frame: data.frame
            });
        }
    });

    socket.on('admin-stop-camera-view', (data) => {
        const adminSessId = socketToSession[socket.id];
        if (!adminSessId || !users[adminSessId] || !users[adminSessId].isAdmin) return;
        const targetSessId = data && data.targetSessionId;
        const targetSockId = targetSessId ? findSocketIdBySessionId(targetSessId) : null;
        if (targetSockId) {
            io.to(targetSockId).emit('force-stop-camera-stream');
        }
    });

    socket.on('stop-camera-stream', () => {
        const targetSessId = socketToSession[socket.id];
        const adminSockId = currentAdminSessionId ? findSocketIdBySessionId(currentAdminSessionId) : null;
        if (adminSockId) {
            io.to(adminSockId).emit('camera-stream-stopped', { targetSessionId: targetSessId });
        }
    });

    socket.on('submit-report', (data) => {
        const reporterSessId = socketToSession[socket.id];
        const reporter = reporterSessId ? users[reporterSessId] : null;
        if (!reporter) return;

        const targetSessionId = data && data.targetSessionId ? data.targetSessionId : null;
        const targetUser = targetSessionId ? users[targetSessionId] : null;
        const targetNickname = (targetUser && targetUser.nickname) || (data && data.targetNickname) || 'לא ידוע';
        const reason = ((data && data.reason) || '').trim();

        if (!reason) {
            socket.emit('error-msg', 'נא לכתוב סיבת דיווח.');
            return;
        }

        const report = {
            id: 'rep_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            reporterNick: reporter.nickname,
            targetSessionId,
            targetNickname,
            reason,
            time: new Date().toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }),
            status: 'open'
        };

        reports.unshift(report);
        socket.emit('report-submitted', 'הדיווח נשלח למנהל.');
        emitReportsToAdmins();
    });

    socket.on('dismiss-report', (reportId) => {
        const sessId = socketToSession[socket.id];
        if (!sessId || !users[sessId] || !users[sessId].isAdmin) return;
        const rep = reports.find(r => r.id === reportId);
        if (rep) rep.status = 'dismissed';
        emitReportsToAdmins();
    });

    socket.on('ban-user', (data) => {
        const adminSessId = socketToSession[socket.id];
        if (!adminSessId || !users[adminSessId] || !users[adminSessId].isAdmin) return;

        const { targetId, targetNickname, durationMs, reportId } = data || {};
        const duration = Number(durationMs);
        if (!duration || duration <= 0) {
            socket.emit('error-msg', 'משך חסימה לא תקין.');
            return;
        }

        const expiresAt = Date.now() + duration;
        const targetSessId = (targetId && users[targetId]) ? targetId : (socketToSession[targetId] || targetId);
        const resolvedNick = (targetSessId && users[targetSessId] && users[targetSessId].nickname) || targetNickname || '';
        const nickKey = normalizeNick(resolvedNick);

        if (targetSessId) bannedSessions[targetSessId] = expiresAt;
        if (nickKey) {
            bannedNicknames[nickKey] = {
                key: nickKey,
                nickname: resolvedNick,
                sessionId: targetSessId || null,
                expiresAt
            };
        }

        const banMsg = `משתמש נחסם על ידי הבעלים עד שעה ${formatBanTime(expiresAt)}`;

        for (let sId in socketToSession) {
            const sSess = socketToSession[sId];
            const sNick = users[sSess] ? users[sSess].nickname : '';
            if ((targetSessId && sSess === targetSessId) || (nickKey && normalizeNick(sNick) === nickKey)) {
                const sock = io.sockets.sockets.get(sId);
                if (sock) {
                    sock.emit('banned', { reason: banMsg, expiresAt });
                    sock.disconnect();
                }
            }
        }

        if (targetSessId && users[targetSessId]) {
            delete users[targetSessId];
            savePersistedUsers(users);
        }

        if (reportId) {
            const rep = reports.find(r => r.id === reportId);
            if (rep) rep.status = 'dismissed';
            emitReportsToAdmins();
        }

        updateAllData();
    });

    socket.on('unban-user', (payload) => {
        const sessId = socketToSession[socket.id];
        if (!sessId || !users[sessId] || !users[sessId].isAdmin) return;

        const key = typeof payload === 'string' ? normalizeNick(payload) : normalizeNick(payload && (payload.key || payload.nickname));
        const targetSessId = (payload && typeof payload === 'object' && payload.sessionId)
            ? payload.sessionId
            : (key && bannedNicknames[key] ? bannedNicknames[key].sessionId : null);

        if (key && bannedNicknames[key]) delete bannedNicknames[key];
        if (targetSessId && bannedSessions[targetSessId]) delete bannedSessions[targetSessId];

        updateAllData();
    });

    socket.on('toggle-image-permission', (targetId) => {
        const sessId = socketToSession[socket.id];
        if (!sessId || !users[sessId] || !users[sessId].isAdmin) return;
        const targetSessId = users[targetId] ? targetId : socketToSession[targetId];
        if (targetSessId && users[targetSessId]) {
            users[targetSessId].canSendImages = !users[targetSessId].canSendImages;
            savePersistedUsers(users);
            updateAllData();
        }
    });

    socket.on('switch-room', (roomId) => {
        for (let r of socket.rooms) {
            if (r !== socket.id) socket.leave(r);
        }
        socket.join(roomId);
        if (!messages[roomId]) messages[roomId] = [];
        socket.emit('load-messages', messages[roomId]);
    });

    socket.on('create-private-room', (data) => {
        const { roomName, targetNickname, targetSocketId, targetSessionId } = data;
        const creatorSessId = socketToSession[socket.id];
        const creatorNick = (creatorSessId && users[creatorSessId]) ? users[creatorSessId].nickname : 'אורח';
        const resolvedTargetSessId = targetSessionId || (targetSocketId && socketToSession[targetSocketId]) || null;

        const roomId = 'room_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        privateRooms[roomId] = {
            name: roomName,
            members: [creatorNick, targetNickname],
            memberSessionIds: [creatorSessId, resolvedTargetSessId].filter(Boolean),
            admins: [creatorNick],
            settings: { editNameBy: 'all', addMembersBy: 'all' }
        };
        messages[roomId] = [];

        socket.join(roomId);
        const resolvedTargetSocketId = resolvedTargetSessId ? findSocketIdBySessionId(resolvedTargetSessId) : targetSocketId;
        if (resolvedTargetSocketId && io.sockets.sockets.get(resolvedTargetSocketId)) {
            io.sockets.sockets.get(resolvedTargetSocketId).join(roomId);
        }

        socket.emit('room-created', roomId);
        updateAllData();
    });

    socket.on('create-group-room', (data) => {
        const { roomName, selectedMembers, selectedSessionIds } = data;
        const creatorSessId = socketToSession[socket.id];
        const creatorNick = (creatorSessId && users[creatorSessId]) ? users[creatorSessId].nickname : 'אורח';

        let members = [creatorNick, ...(selectedMembers || [])];
        members = [...new Set(members)];

        let memberSessionIds = creatorSessId ? [creatorSessId] : [];
        if (Array.isArray(selectedSessionIds)) {
            selectedSessionIds.forEach(sId => {
                if (users[sId] && !memberSessionIds.includes(sId)) memberSessionIds.push(sId);
            });
        }

        const roomId = 'group_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        privateRooms[roomId] = {
            name: roomName,
            members,
            memberSessionIds,
            admins: [creatorNick],
            settings: { editNameBy: 'all', addMembersBy: 'all' }
        };
        messages[roomId] = [];

        socket.join(roomId);
        memberSessionIds.forEach(sId => {
            const targetSockId = findSocketIdBySessionId(sId);
            if (targetSockId && io.sockets.sockets.get(targetSockId)) {
                io.sockets.sockets.get(targetSockId).join(roomId);
            }
        });

        socket.emit('room-created', roomId);
        updateAllData();
    });

    socket.on('update-group-settings', (data) => {
        const { roomId, newName, settings } = data;
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !privateRooms[roomId]) return;

        const room = privateRooms[roomId];
        const isGroupAdmin = room.admins && room.admins.includes(user.nickname);
        const isSuperAdmin = user.isAdmin;

        if (newName && newName.trim() !== '') {
            if (room.settings.editNameBy === 'admin' && !isGroupAdmin && !isSuperAdmin) {
                socket.emit('error-msg', 'רק מנהל קבוצה יכול לשנות את שם הקבוצה.');
                return;
            }
            room.name = newName.trim();
        }
        if (settings) {
            if (!isGroupAdmin && !isSuperAdmin) return;
            room.settings.editNameBy = settings.editNameBy || room.settings.editNameBy;
            room.settings.addMembersBy = settings.addMembersBy || room.settings.addMembersBy;
        }

        updateAllData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('add-members-to-group', (data) => {
        const { roomId, newMembers, newSessionIds } = data;
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !privateRooms[roomId]) return;

        const room = privateRooms[roomId];
        const isGroupAdmin = room.admins && room.admins.includes(user.nickname);
        const isSuperAdmin = user.isAdmin;
        if (room.settings.addMembersBy === 'admin' && !isGroupAdmin && !isSuperAdmin) return;

        if (!room.memberSessionIds) room.memberSessionIds = [];
        (newSessionIds || []).forEach((sId, idx) => {
            const nick = (newMembers && newMembers[idx]) || (users[sId] && users[sId].nickname);
            if (nick && !room.members.includes(nick)) room.members.push(nick);
            if (sId && !room.memberSessionIds.includes(sId)) room.memberSessionIds.push(sId);
            const targetSockId = findSocketIdBySessionId(sId);
            if (targetSockId && io.sockets.sockets.get(targetSockId)) {
                io.sockets.sockets.get(targetSockId).join(roomId);
            }
        });

        updateAllData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('manage-group-member', (data) => {
        const { roomId, targetNickname, action } = data;
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !privateRooms[roomId]) return;

        const room = privateRooms[roomId];
        const isGroupAdmin = room.admins && room.admins.includes(user.nickname);
        const isSuperAdmin = user.isAdmin;
        if (!isGroupAdmin && !isSuperAdmin) return;

        if (action === 'remove') {
            room.members = room.members.filter(m => m !== targetNickname);
            room.admins = room.admins.filter(a => a !== targetNickname);
        } else if (action === 'promote' && !room.admins.includes(targetNickname)) {
            room.admins.push(targetNickname);
        } else if (action === 'demote') {
            if (room.admins.length === 1 && room.members.length > 1) return;
            room.admins = room.admins.filter(a => a !== targetNickname);
        }

        updateAllData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('leave-group', (roomId) => {
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !privateRooms[roomId]) return;

        const room = privateRooms[roomId];
        room.members = room.members.filter(m => m !== user.nickname);
        room.admins = room.admins.filter(a => a !== user.nickname);
        if (room.memberSessionIds) room.memberSessionIds = room.memberSessionIds.filter(id => id !== sessId);
        socket.leave(roomId);

        updateAllData();
        io.to(roomId).emit('room-settings-updated', room);
        socket.emit('left-room-success');
    });

    socket.on('chat-message', (data) => {
        let currentRoom = 'public';
        for (let r of socket.rooms) {
            if (r !== socket.id) { currentRoom = r; break; }
        }

        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        const nickname = user ? user.nickname : 'אורח';

        if (data.type === 'image' && (!user || !user.canSendImages)) {
            socket.emit('error-msg', 'אין לך הרשאה לשלוח תמונות בצ\'אט.');
            return;
        }

        const newMessage = {
            id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
            senderSocketId: socket.id,
            senderSessionId: sessId || null,
            nickname,
            text: data.text || '',
            mediaData: data.mediaData || null,
            type: data.type || 'text',
            replyTo: data.replyTo || null,
            role: user && user.isAdmin ? 'מנהל' : null,
            time: new Date().toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }),
            readBy: [socket.id],
            reactions: {},
            isAllRead: false
        };

        if (!messages[currentRoom]) messages[currentRoom] = [];
        messages[currentRoom].push(newMessage);

        io.to(currentRoom).emit('new-message', newMessage);
        socket.to(currentRoom).emit('room-notification', { roomId: currentRoom });

        const roomTitle = (privateRooms[currentRoom] && privateRooms[currentRoom].name) || 'צ\'אט קבוצתי';
        const previewText = data.type === 'image' ? '📷 תמונה' : (data.type === 'audio' ? '🎙️ הודעה קולית' : (data.text || ''));
        sendOfflinePushNotifications(sessId, `${nickname} (${roomTitle})`, previewText, currentRoom);
    });

    socket.on('mark-as-read', () => {
        let currentRoom = 'public';
        for (let r of socket.rooms) {
            if (r !== socket.id) { currentRoom = r; break; }
        }
        if (!messages[currentRoom]) return;
        let updated = false;
        messages[currentRoom].forEach(msg => {
            if (!msg.readBy) msg.readBy = [];
            if (!msg.readBy.includes(socket.id)) { msg.readBy.push(socket.id); updated = true; }
            const allReadNow = checkAllReadStatus(currentRoom, msg);
            if (msg.isAllRead !== allReadNow) { msg.isAllRead = allReadNow; updated = true; }
        });
        if (updated) io.to(currentRoom).emit('update-messages-status', messages[currentRoom]);
    });

    socket.on('typing', (isTyping) => {
        let currentRoom = 'public';
        for (let r of socket.rooms) {
            if (r !== socket.id) { currentRoom = r; break; }
        }
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (user) socket.to(currentRoom).emit('user-typing', { nickname: user.nickname, isTyping });
    });

    socket.on('delete-message', (messageId) => {
        let currentRoom = 'public';
        for (let r of socket.rooms) {
            if (r !== socket.id) { currentRoom = r; break; }
        }
        if (messages[currentRoom]) {
            messages[currentRoom] = messages[currentRoom].filter(m => m.id !== messageId);
            io.to(currentRoom).emit('message-deleted', messageId);
        }
    });

    socket.on('reaction-message', (data) => {
        let currentRoom = 'public';
        for (let r of socket.rooms) {
            if (r !== socket.id) { currentRoom = r; break; }
        }
        const { messageId, emoji } = data;
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !messages[currentRoom]) return;
        const msg = messages[currentRoom].find(m => m.id === messageId);
        if (!msg) return;
        if (!msg.reactions) msg.reactions = {};
        if (msg.reactions[sessId] && msg.reactions[sessId].emoji === emoji) {
            delete msg.reactions[sessId];
        } else {
            msg.reactions[sessId] = { emoji, nickname: user.nickname };
        }
        io.to(currentRoom).emit('message-reaction-updated', { messageId, reactions: msg.reactions });
    });

    socket.on('clear-current-chat', (roomId) => {
        const sessId = socketToSession[socket.id];
        if (sessId && users[sessId] && users[sessId].isAdmin) {
            messages[roomId] = [];
            io.to(roomId).emit('load-messages', []);
        }
    });

    socket.on('delete-private-room', (roomId) => {
        const sessId = socketToSession[socket.id];
        if (!sessId || !users[sessId] || !users[sessId].isAdmin) return;
        delete privateRooms[roomId];
        delete messages[roomId];
        io.to(roomId).emit('room-deleted-by-admin', roomId);
        updateAllData();
    });

    socket.on('disconnect', () => {
        const sessId = socketToSession[socket.id];
        delete socketToSession[socket.id];
        if (sessId && users[sessId]) {
            if (!findSocketIdBySessionId(sessId)) {
                users[sessId].online = false;
                users[sessId].lastSeen = Date.now();
                savePersistedUsers(users);
            }
        }
        updateAllData();
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`השרת רץ בהצלחה בפורט ${PORT}`);
});
