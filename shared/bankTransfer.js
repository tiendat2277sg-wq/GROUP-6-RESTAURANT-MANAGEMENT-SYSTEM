export const receivingBank = { name: 'MB Bank', bin: '970422', account: '0366625255', holder: 'PHAM NGUYEN TIEN DAT' };

export function paymentQrUrl(amount, reference) {
  return '/api/local/payment?' + new URLSearchParams({ amount: String(amount), des: reference });
}
