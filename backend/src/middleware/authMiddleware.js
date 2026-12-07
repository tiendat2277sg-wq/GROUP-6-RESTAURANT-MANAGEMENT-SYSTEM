import { authMiddleware } from './auth.js';

// Guest booking routes may omit a session. Only a verified session can supply an actor.
export function resolveUserId(req, res, next) {
  function resolved() {
    req.userId = req.user.user_id;
    next();
  }
  if (req.user?.user_id) return resolved();
  if (req.headers.authorization) return authMiddleware(req, res, resolved);
  req.userId = null;
  return next();
}

export function requireUserId(req, res, next) {
  if (!req.userId) return res.status(401).json({ success: false, message: 'Authentication required.' });
  return next();
}
