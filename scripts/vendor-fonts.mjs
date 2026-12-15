// Optional maintenance tool. Fonts are already bundled; normal startup is offline.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
const url = 'https://fonts.googleapis.com/css2?family=Dancing+Script:wght@400;700&family=Frank+Ruhl+Libre&family=Hanken+Grotesk:ital,wght@0,400;0,600;0,700;0,900;1,400&family=Imperial+Script&family=Inter:ital,wght@0,400;0,500;0,600;1,400&family=Libre+Caslon+Text:ital@0;1&family=Montserrat:wght@600;700;800&family=Nunito:wght@400;600;700&family=Paytone+One&family=Pragati+Narrow&family=Roboto+Flex:wght@400;500;700&display=swap';
const response = await fetch(url);
if (!response.ok) throw new Error('Font CSS download failed');
let css = await response.text();
await fs.mkdir('frontend/public/fonts', {recursive:true});
for (const remote of new Set(css.match(/https:\/\/fonts\.gstatic\.com\/[^)\s]+/g))) {
  const filename = crypto.createHash('sha256').update(remote).digest('hex').slice(0,16)+'.ttf';
  const r = await fetch(remote);
  if (!r.ok) throw new Error('Font download failed: '+r.status);
  await fs.writeFile('frontend/public/fonts/'+filename, Buffer.from(await r.arrayBuffer()));
  css = css.replaceAll(remote, '/fonts/'+filename);
}
await fs.writeFile('frontend/public/fonts/fonts.css', css);
console.log('Local fonts saved.');
