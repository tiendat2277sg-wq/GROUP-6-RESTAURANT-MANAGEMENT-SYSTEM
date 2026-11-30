import QRCode from 'qrcode';
import fs from 'node:fs';
import { receivingBank } from '../../../shared/bankTransfer.js';

function field(id, value) {
  return id + String(value.length).padStart(2, '0') + value;
}

function checksum(value) {
  let crc = 0xffff;
  for (const byte of Buffer.from(value, 'ascii')) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export async function bankTransferQr(req, res) {
  const { amount, des } = req.query;
  if (typeof amount !== 'string' || !/^[1-9]\d{0,11}(?:\.0{1,2})?$/.test(amount) ||
      typeof des !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 -]{0,49}$/.test(des)) {
    return res.status(400).json({ message: 'Invalid VND amount or transfer reference.' });
  }
  const fixtureFile = new URL('../../../local-data/vietqr-sandbox.json', import.meta.url);
  if (process.env.LOCAL_ONLY === 'true' && fs.existsSync(fixtureFile)) {
    const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
    if (des === 'DH' + fixture.orderId && Number(amount) === fixture.amount && fixture.qr?.qrCode) {
      const svg = await QRCode.toString(fixture.qr.qrCode, { type:'svg', width:420, margin:4 });
      return res.set('Cache-Control', 'no-store').type('svg').send(svg);
    }
  }
  const recipient = field('00', receivingBank.bin) + field('01', receivingBank.account);
  const transfer = field('00', 'A000000727') + field('01', recipient) + field('02', 'QRIBFTTA');
  const payload = '000201010212' + field('38', transfer) + field('53', '704') +
    field('54', String(Number(amount))) + field('58', 'VN') + field('62', field('08', des)) + '6304';
  const svg = await QRCode.toString(payload + checksum(payload), { type: 'svg', width: 420, margin: 4 });
  res.set('Cache-Control', 'no-store').type('svg').send(svg);
}
