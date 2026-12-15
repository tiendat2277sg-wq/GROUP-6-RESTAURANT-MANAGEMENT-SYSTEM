import http from 'node:http';
// Public registration page and payment callbacks for local Sandbox testing.
const paths = new Set(['/vqr/api/token_generate', '/vqr/bank/api/transaction-sync', '/api/payments/payos/webhook']);
const vnpayPaths = new Set(['/api/payments/vnpay_ipn', '/api/payments/vnpay_return']);
http.createServer((req, res) => {
  res.on('finish', () => console.log(new Date().toISOString(), req.method, path, res.statusCode));
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  if (req.method === 'GET' && path === '/') {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    res.end('<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FUKU — Website kiểm thử</title><main><h1>FUKU</h1><p>Dự án quản lý nhà hàng Omakase.</p><p>Website phục vụ học tập và kiểm thử tích hợp thanh toán Sandbox.</p></main></html>');
    return;
  }
  if (!((req.method === 'POST' && paths.has(path)) ||
        (req.method === 'GET' && vnpayPaths.has(path)))) {
    res.writeHead(404).end();
    return;
  }
  const upstream = http.request({
    hostname:'127.0.0.1', port:5001, path:req.url, method:req.method,
    headers:{authorization:req.headers.authorization || '', 'content-type':'application/json'},
    timeout:30000
  }, response => {
    res.writeHead(response.statusCode, {'content-type':'application/json', 'cache-control':'no-store'});
    response.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  let size = 0;
  req.on('data', chunk => {
    size += chunk.length;
    if (size > 16384) { upstream.destroy(); if (!res.headersSent) res.writeHead(413); res.end(); }
  });
  req.pipe(upstream);
}).listen(5002, '127.0.0.1');
