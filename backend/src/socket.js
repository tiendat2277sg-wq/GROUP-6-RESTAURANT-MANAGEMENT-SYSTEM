import { Server } from "socket.io";

let io = null;
let adapterReady;
export async function ensureSocketReady() {
 if (process.env.VERCEL !== '1') return;
 if (!adapterReady) adapterReady=(async()=>{
  const {getRealtimeClients}=await import('./redis.js');
  const {createAdapter}=await import('@socket.io/redis-adapter');
  const {pub,sub}=await getRealtimeClients();
  io.adapter(createAdapter(pub,sub,{key:'phurai:'+process.env.VERCEL_ENV}));
 })().catch(error=>{adapterReady=undefined;throw error;});
 return adapterReady;
}

import pool from "./db.js";

import { readKdsDevice } from "./middleware/kdsAuth.js";
import { invalidateUserSession, verifyUserSession } from "./middleware/auth.js";
import jwt from "jsonwebtoken";

export const userRoom = (userId) => `user_${userId}`;

const deviceRoom = (deviceId) => `kds_device_${deviceId}`;

function disconnectRoom(room, message) {
  if (!io) return;
  const target = io.in(room);
  target.emit('auth:force_logout', {message});
  target.disconnectSockets(true);
}

export function revokeUserRealtime(userId, message = 'Your session has been revoked. Please sign in again.') {
  invalidateUserSession(userId);
  if (io && process.env.VERCEL === '1') io.serverSideEmit('auth:invalidate_user', userId);
  disconnectRoom(userRoom(userId), message);
}

export function revokeDeviceRealtime(deviceId) {
  disconnectRoom(deviceRoom(deviceId), 'This kitchen display session has been revoked.');
}

async function verifyKdsSocket(token) {
  const claims = jwt.verify(token, process.env.JWT_SECRET, {algorithms:['HS256']});
  if (claims.type !== 'kds_device' || !claims.device_id) throw new Error('Invalid KDS session.');
  const device = await readKdsDevice(claims);
  if (!device?.is_active || Number(device.session_version) !== Number(claims.sessionVersion ?? 0))
    throw new Error('Revoked KDS session.');
  return claims;
}

export function initSocket(httpServer, { allowedOrigins = [] } = {}) {
  io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins,
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
    },
    transports: process.env.VERCEL === "1" ? ["websocket"] : ["websocket", "polling"],
  });

  io.on("auth:invalidate_user", invalidateUserSession);
  io.use(async (socket,next) => {
    try {
      await ensureSocketReady();
      const { token, tableToken, deviceToken } = socket.handshake.auth || {};
      const rooms = [];
      const identityRooms = [];
      let expires = Infinity;
      if (token) {
        const user = await verifyUserSession(token, {fresh:true});
        identityRooms.push(userRoom(user.user_id));
        if (user.role_id === 1) rooms.push(`customer_${user.user_id}`);
        if (user.role_id === 2) rooms.push('room:staff','room:restaurant_staff');
        if ([3,4].includes(user.role_id)) rooms.push('room:manager');
        expires = user.exp * 1000;
      }
      if (tableToken) {
        const [[session]] = await pool.query("SELECT qr_session_id, DATEDIFF(SECOND,SYSDATETIME(),expires_at) AS remaining FROM dbo.QROrderSessions WHERE token=? AND session_status=N'Active' AND (expires_at IS NULL OR expires_at>SYSDATETIME())", [tableToken]);
        if (session) {
          rooms.push(`session_${session.qr_session_id}`);
          if (session.remaining != null) expires = Math.min(expires, Date.now()+1000*Number(session.remaining));
        }
      }
      if (deviceToken) {
        const device = await verifyKdsSocket(deviceToken);
        identityRooms.push(deviceRoom(device.device_id));
        rooms.push('room:kds','room:kitchen');
        expires = Math.min(expires,device.exp*1000);
      }
      if (!rooms.length && !identityRooms.length) throw Error();
      socket.data.rooms = rooms;
      socket.data.identityRooms = identityRooms;
      socket.data.expires = expires;
      next();
    } catch { next(new Error("Invalid realtime session.")); }
  });
  io.on("connection", async (socket) => {
    try {
      // Join the targeted rooms first, so revocation during the fresh check disconnects this socket.
      await socket.join(socket.data.identityRooms);
      const {token, deviceToken} = socket.handshake.auth || {};
      if (token) await verifyUserSession(token, {fresh:true});
      if (deviceToken) await verifyKdsSocket(deviceToken);
      if (!socket.connected) return;
      await socket.join(socket.data.rooms);
    } catch {
      socket.disconnect(true);
      return;
    }
    if (Number.isFinite(socket.data.expires)) {
      const timer = setTimeout(() => socket.disconnect(true), Math.max(0,socket.data.expires-Date.now()));
      timer.unref();
      socket.once("disconnect",()=>clearTimeout(timer));
    }

  });

  return io;
}

export function getIO() {
  return io;
}
