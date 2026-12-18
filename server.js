const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 15 * 1024 * 1024 // הגדלת נפח להעברת תמונות ואודיו
});

app.use(express.static('public'));

let users = {}; // מפתח: sessionId (מזהה סשן ייחודי לכל חיבור/טאב)
let socketToSession = {}; // מיפוי socket.id -> sessionId
let messages = {         
    'public': []
};
let privateRooms = {};   
let bannedUsers = {};    

const ADMIN_PASSWORD = "2311";
let currentAdminSessionId = null;

function findSocketIdBySessionId(sessionId) {
    for (let sId in socketToSession) {
        if (socketToSession[sId] === sessionId && io.sockets.sockets.get(sId)) {
            return sId;
        }
    }
    return null;
}

function updateAllData() {
    let allUsers = Object.keys(users).map(sessId => {
        const u = users[sessId];
        const activeSocketId = findSocketIdBySessionId(sessId);
        return {
            id: activeSocketId || sessId,
            sessionId: sessId,
            nickname: u.nickname,
            isAdmin: u.isAdmin,
            canSendImages: u.canSendImages || false,
            online: u.online,
            lastSeen: u.lastSeen
        };
    });

    io.emit('update-data', {
        allUsers: allUsers,
        privateRooms: privateRooms
    });
}

function checkAllReadStatus(roomId, message) {
    const roomSockets = io.sockets.adapter.rooms.get(roomId);
    if (!roomSockets) return false;
    
    let otherSocketsInRoom = 0;
    for (let socketId of roomSockets) {
        if (socketId !== message.senderSocketId) {
            otherSocketsInRoom++;
        }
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
    console.log('משתמש התחבר:', socket.id);

    // חיבור משתמש - מזהה לפי sessionId ייחודי כדי למנוע שכפול של אותו משתמש ועדיין לאפשר כמה אנשים עם אותו כינוי
    socket.on('join', (data) => {
        let { nickname, isAdmin, sessionId } = data || {};
        nickname = nickname ? nickname.trim() : 'אורח';
        const sessId = sessionId || ('sess_' + socket.id);

        if (bannedUsers[sessId] && bannedUsers[sessId] > Date.now()) {
            socket.emit('banned', 'אתה חסום מהצ\'אט.');
            return;
        }

        socketToSession[socket.id] = sessId;

        let grantAdmin = isAdmin || false;
        if (grantAdmin) {
            if (currentAdminSessionId && currentAdminSessionId !== sessId) {
                const adminSockId = findSocketIdBySessionId(currentAdminSessionId);
                if (adminSockId && users[currentAdminSessionId] && users[currentAdminSessionId].online) {
                    grantAdmin = false;
                } else {
                    currentAdminSessionId = sessId;
                }
            } else {
                currentAdminSessionId = sessId;
            }
        }

        const existingUser = users[sessId];
        users[sessId] = {
            id: socket.id,
            sessionId: sessId,
            nickname: nickname,
            isAdmin: existingUser ? (existingUser.isAdmin || grantAdmin) : grantAdmin,
            canSendImages: existingUser ? (existingUser.canSendImages || (existingUser.isAdmin || grantAdmin)) : (grantAdmin ? true : false),
            online: true,
            lastSeen: 'עכשיו'
        };

        socket.join('public');
        for (let rId in privateRooms) {
            const room = privateRooms[rId];
            if (room.memberSessionIds && room.memberSessionIds.includes(sessId)) {
                socket.join(rId);
            }
        }

        socket.emit('load-messages', messages['public'] || []);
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

            currentAdminSessionId = sessId;
            users[sessId].isAdmin = true;
            users[sessId].canSendImages = true;
            socket.emit('admin-success', true);
            updateAllData();
        } else {
            socket.emit('admin-success', false);
        }
    });

    socket.on('toggle-image-permission', (targetId) => {
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !user.isAdmin) {
            socket.emit('error-msg', 'פעולה מותרת למנהלים בלבד.');
            return;
        }

        const targetSessId = users[targetId] ? targetId : socketToSession[targetId];
        if (targetSessId && users[targetSessId]) {
            users[targetSessId].canSendImages = !users[targetSessId].canSendImages;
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

        let resolvedTargetSessId = targetSessionId || (targetSocketId && socketToSession[targetSocketId]) || null;
        if (!resolvedTargetSessId && targetSocketId && users[targetSocketId]) {
            resolvedTargetSessId = targetSocketId;
        }
        if (!resolvedTargetSessId) {
            for (let sId in users) {
                if (users[sId].nickname === targetNickname) {
                    resolvedTargetSessId = sId;
                    break;
                }
            }
        }

        let roomId = 'room_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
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
        if (Array.isArray(selectedSessionIds) && selectedSessionIds.length > 0) {
            selectedSessionIds.forEach(sId => {
                if (users[sId] && !memberSessionIds.includes(sId)) {
                    memberSessionIds.push(sId);
                }
            });
        } else {
            members.forEach(nick => {
                for (let sId in users) {
                    if (users[sId].nickname === nick && !memberSessionIds.includes(sId)) {
                        memberSessionIds.push(sId);
                    }
                }
            });
        }

        let roomId = 'group_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        privateRooms[roomId] = {
            name: roomName,
            members: members,
            memberSessionIds: memberSessionIds,
            admins: [creatorNick],
            settings: {
                editNameBy: 'all',
                addMembersBy: 'all'
            }
        };
        messages[roomId] = [];

        socket.join(roomId);
        memberSessionIds.forEach(sId => {
            const targetSockId = findSocketIdBySessionId(sId);
            if (targetSockId) {
                let s = io.sockets.sockets.get(targetSockId);
                if (s) s.join(roomId);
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

        let room = privateRooms[roomId];
        let isGroupAdmin = room.admins && room.admins.includes(user.nickname);
        let isSuperAdmin = user.isAdmin;

        if (newName && newName.trim() !== '') {
            if (room.settings.editNameBy === 'admin' && !isGroupAdmin && !isSuperAdmin) {
                socket.emit('error-msg', 'רק מנהל קבוצה יכול לשנות את שם הקבוצה.');
                return;
            }
            room.name = newName.trim();
        }

        if (settings) {
            if (!isGroupAdmin && !isSuperAdmin) {
                socket.emit('error-msg', 'רק מנהל קבוצה יכול לשנות הגדרות.');
                return;
            }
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

        let room = privateRooms[roomId];
        let isGroupAdmin = room.admins && room.admins.includes(user.nickname);
        let isSuperAdmin = user.isAdmin;

        if (room.settings.addMembersBy === 'admin' && !isGroupAdmin && !isSuperAdmin) {
            socket.emit('error-msg', 'רק מנהל קבוצה יכול להוסיף חברים חדשים.');
            return;
        }

        if (!room.memberSessionIds) room.memberSessionIds = [];

        if (Array.isArray(newSessionIds) && newSessionIds.length > 0) {
            newSessionIds.forEach(sId => {
                if (users[sId]) {
                    if (!room.members.includes(users[sId].nickname)) {
                        room.members.push(users[sId].nickname);
                    }
                    if (!room.memberSessionIds.includes(sId)) {
                        room.memberSessionIds.push(sId);
                    }
                    const targetSockId = findSocketIdBySessionId(sId);
                    if (targetSockId) {
                        let s = io.sockets.sockets.get(targetSockId);
                        if (s) s.join(roomId);
                    }
                }
            });
        } else {
            newMembers.forEach(nick => {
                if (!room.members.includes(nick)) {
                    room.members.push(nick);
                }
                for (let sId in users) {
                    if (users[sId].nickname === nick) {
                        if (!room.memberSessionIds.includes(sId)) room.memberSessionIds.push(sId);
                        const targetSockId = findSocketIdBySessionId(sId);
                        if (targetSockId) {
                            let s = io.sockets.sockets.get(targetSockId);
                            if (s) s.join(roomId);
                        }
                    }
                }
            });
        }

        updateAllData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('manage-group-member', (data) => {
        const { roomId, targetNickname, action } = data;
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !privateRooms[roomId]) return;

        let room = privateRooms[roomId];
        let isGroupAdmin = room.admins && room.admins.includes(user.nickname);
        let isSuperAdmin = user.isAdmin;

        if (!isGroupAdmin && !isSuperAdmin) {
            socket.emit('error-msg', 'פעולת ניהול מותרת למנהלים בלבד.');
            return;
        }

        if (action === 'remove') {
            room.members = room.members.filter(m => m !== targetNickname);
            room.admins = room.admins.filter(a => a !== targetNickname);
            for (let sId in users) {
                if (users[sId].nickname === targetNickname) {
                    if (room.memberSessionIds) {
                        room.memberSessionIds = room.memberSessionIds.filter(id => id !== sId);
                    }
                    const targetSockId = findSocketIdBySessionId(sId);
                    if (targetSockId) {
                        let s = io.sockets.sockets.get(targetSockId);
                        if (s) s.leave(roomId);
                    }
                }
            }
        } else if (action === 'promote') {
            if (!room.admins.includes(targetNickname)) {
                room.admins.push(targetNickname);
            }
        } else if (action === 'demote') {
            if (room.admins.length === 1 && room.members.length > 1) {
                socket.emit('error-msg', 'חייב להישאר לפחות מנהל אחד בקבוצה לפני הסרת מנהל זה.');
                return;
            }
            room.admins = room.admins.filter(a => a !== targetNickname);
        }

        updateAllData();
        io.to(roomId).emit('room-settings-updated', room);
    });

    socket.on('leave-group', (roomId) => {
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (!user || !privateRooms[roomId]) return;

        let room = privateRooms[roomId];
        let isGroupAdmin = room.admins && room.admins.includes(user.nickname);

        if (isGroupAdmin && room.admins.length === 1 && room.members.length > 1) {
            socket.emit('error-msg', 'אינך יכול לעזוב כי אתה מנהל יחיד. עליך למנות מנהל אחר לפני העזיבה.');
            return;
        }

        room.members = room.members.filter(m => m !== user.nickname);
        room.admins = room.admins.filter(a => a !== user.nickname);
        if (room.memberSessionIds) {
            room.memberSessionIds = room.memberSessionIds.filter(id => id !== sessId);
        }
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
        const nickname = user ? user.nickname : data.nickname;

        if (data.type === 'image') {
            if (!user || !user.canSendImages) {
                socket.emit('error-msg', 'אין לך הרשאה לשלוח תמונות בצ\'אט.');
                return;
            }
        }

        const newMessage = {
            id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
            senderSocketId: socket.id,
            senderSessionId: sessId || null,
            nickname: nickname,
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

        // שליחת התראה לחדרים האחרים או למשתמשים כאשר הודעה חדשה נשלחת ברקע
        socket.to(currentRoom).emit('room-notification', { roomId: currentRoom });
    });

    socket.on('mark-as-read', () => {
        let currentRoom = 'public';
        for (let r of socket.rooms) {
            if (r !== socket.id) { currentRoom = r; break; }
        }

        if (messages[currentRoom]) {
            let updated = false;
            messages[currentRoom].forEach(msg => {
                if (!msg.readBy) msg.readBy = [];
                if (!msg.readBy.includes(socket.id)) {
                    msg.readBy.push(socket.id);
                    updated = true;
                }
                let allReadNow = checkAllReadStatus(currentRoom, msg);
                if (msg.isAllRead !== allReadNow) {
                    msg.isAllRead = allReadNow;
                    updated = true;
                }
            });

            if (updated) {
                io.to(currentRoom).emit('update-messages-status', messages[currentRoom]);
            }
        }
    });

    socket.on('typing', (isTyping) => {
        let currentRoom = 'public';
        for (let r of socket.rooms) {
            if (r !== socket.id) { currentRoom = r; break; }
        }
        const sessId = socketToSession[socket.id];
        const user = sessId ? users[sessId] : null;
        if (user) {
            socket.to(currentRoom).emit('user-typing', {
                nickname: user.nickname,
                isTyping: isTyping
            });
        }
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
        if (!user) return;
        const reactionKey = sessId || socket.id;

        if (messages[currentRoom]) {
            const msg = messages[currentRoom].find(m => m.id === messageId);
            if (msg) {
                if (!msg.reactions) msg.reactions = {};
                
                if (msg.reactions[reactionKey] && msg.reactions[reactionKey].emoji === emoji) {
                    delete msg.reactions[reactionKey]; 
                } else {
                    msg.reactions[reactionKey] = { emoji: emoji, nickname: user.nickname }; 
                }

                io.to(currentRoom).emit('message-reaction-updated', { messageId, reactions: msg.reactions });
            }
        }
    });

    socket.on('clear-current-chat', (roomId) => {
        const sessId = socketToSession[socket.id];
        if (sessId && users[sessId] && users[sessId].isAdmin) {
            messages[roomId] = [];
            io.to(roomId).emit('load-messages', []);
        }
    });

    socket.on('delete-private-room', (roomId) => {
        delete privateRooms[roomId];
        delete messages[roomId];
        io.to(roomId).emit('room-deleted-by-admin', roomId);
        updateAllData();
    });

    socket.on('ban-user', (data) => {
        const sessId = socketToSession[socket.id];
        if (sessId && users[sessId] && users[sessId].isAdmin) {
            const { targetId, durationMs } = data;
            const targetSessId = users[targetId] ? targetId : (socketToSession[targetId] || targetId);
            bannedUsers[targetSessId] = Date.now() + durationMs;

            const targetSockId = findSocketIdBySessionId(targetSessId) || targetId;
            if (io.sockets.sockets.get(targetSockId)) {
                io.sockets.sockets.get(targetSockId).emit('banned', 'הושתה עליך חסימה.');
                io.sockets.sockets.get(targetSockId).disconnect();
            }
            delete users[targetSessId];
            updateAllData();
        }
    });

    socket.on('disconnect', () => {
        console.log('משתמש התנתק:', socket.id);
        const sessId = socketToSession[socket.id];
        delete socketToSession[socket.id];

        if (sessId && users[sessId]) {
            const stillHasActiveSocket = Boolean(findSocketIdBySessionId(sessId));
            if (!stillHasActiveSocket) {
                if (currentAdminSessionId === sessId) {
                    currentAdminSessionId = null;
                }
                users[sessId].online = false;
                users[sessId].lastSeen = Date.now();
            }
        }
        updateAllData();
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`השרת רץ בהצלחה בפורט ${PORT}`);
});
