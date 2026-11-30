// Sandbox requests always use the provider's test host.
async function request(path, authorization, body) {
  const response = await fetch('https://dev.vietqr.org/vqr' + path, {
    method: 'POST',
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error('VietQR Sandbox ' + response.status + ': ' + JSON.stringify(data));
  return data;
}
async function token() {
  const { VIETQR_SYSTEM_USERNAME: user, VIETQR_SYSTEM_PASSWORD: password } = process.env;
  if (!user || !password) throw new Error('Missing VietQR system credentials');
  const result = await request('/api/token_generate', 'Basic ' + Buffer.from(user + ':' + password).toString('base64'));
  if (!result.access_token) throw new Error('VietQR did not return a token');
  return 'Bearer ' + result.access_token;
}
export async function createSandboxQr(orderId, amount) {
  const reference = 'DH' + orderId;
  const data = await request('/api/qr/generate-customer', await token(), {
    bankCode: 'MB', bankAccount: '0366625255', userBankName: 'PHAM NGUYEN TIEN DAT',
    content: reference, orderId: reference, qrType: 0, amount, transType: 'C'
  });
  if (!data.qrCode || data.orderId !== reference || Number(data.amount) !== amount ||
      data.bankAccount !== '0366625255') throw new Error('Unexpected Sandbox QR response');
  return data;
}
export async function sendSandboxCallback(qr) {
  return request('/bank/api/test/transaction-callback', await token(), {
    bankCode: qr.bankCode, bankAccount: qr.bankAccount,
    content: qr.content, amount: Number(qr.amount), transType: 'C'
  });
}
