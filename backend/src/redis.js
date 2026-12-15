import './config.js';
let pending;
export async function getRealtimeClients() {
  if (!process.env.REDIS_URL) throw new Error('REDIS_URL is required for distributed realtime on Vercel.');
  if (!pending) pending = (async () => {
    const {createClient} = await import('redis');
    const pub = createClient({url:process.env.REDIS_URL, socket:{connectTimeout:5000,reconnectStrategy:retries=>retries<3 ? 200 : false}});
    const sub = pub.duplicate();
    pub.on('error', error => console.error('[Redis pub]',error.message));
    sub.on('error', error => console.error('[Redis sub]',error.message));
    try { await Promise.all([pub.connect(), sub.connect()]); return {pub,sub}; }
    catch (error) { pub.destroy(); sub.destroy(); pending=undefined; throw error; }
  })();
  return pending;
}
