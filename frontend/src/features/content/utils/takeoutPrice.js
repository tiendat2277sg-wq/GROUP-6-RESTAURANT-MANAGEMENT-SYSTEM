// Take-out menu prices were authored in USD. Show them in VND like the rest of the site.
export const USD_TO_VND = 25000;

export const usdToVnd = (usd) =>
  `${(Math.round(Number(usd) * USD_TO_VND / 1000) * 1000).toLocaleString('vi-VN')} VND`;

export const fmtTakeoutPrice = (v) => {
  const s = String(v).trim().replace(/^\$/, '');
  return /^\d+(\.\d+)?$/.test(s) ? usdToVnd(s) : v;
};
