'use strict';
const assert=require('assert'), fs=require('fs'), os=require('os'), path=require('path');
const h=require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if(!h.findChrome()) throw new Error('Chrome is required for faq-contrast-chrome');
(async()=>{ const t=await bootApi(); const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openre-faq-')); const b=await h.launch({tmpDir:dir});
 try { const p=await h.openPage(b, await b.newContext(), {width:1280,height:900});
  for (const theme of ['abyss','gruvbox-light']) {
   await p.goto(`${t.base}/?ov-try=${theme}`); await p.evaluate('new Promise(r=>setTimeout(r,500))');
   const out=JSON.parse(await p.evaluate(`(()=>{const el=document.querySelector('.ore-faq details p'); if(!el)return JSON.stringify({missing:true}); const s=getComputedStyle(el); const parse=c=>{const m=c.match(/[\\d.]+/g);return m?m.map(Number):[0,0,0,0]}; const bg=()=>{let n=el; while(n){const b=getComputedStyle(n).backgroundColor; const a=parse(b); if((a[3]===undefined||a[3]>0)&&b!=='transparent') return b; n=n.parentElement} return getComputedStyle(document.body).backgroundColor}; const lum=c=>{const a=parse(c).slice(0,3).map(v=>{v/=255;return v<=.03928?v/12.92:Math.pow((v+.055)/1.055,2.4)});return .2126*a[0]+.7152*a[1]+.0722*a[2]}; const l1=lum(s.color),l2=lum(bg()); return JSON.stringify({color:s.color,bg:bg(),ratio:(Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05)})})()`));
   assert.ok(!out.missing, 'FAQ exists'); assert.ok(out.ratio>=4.5, `${theme} FAQ contrast ${out.ratio}`);
  }
 } finally { await b.close(); await t.close(); fs.rmSync(dir,{recursive:true,force:true}); } })().catch(e=>{process.stderr.write(String(e.stack||e)+'\n');process.exit(1)});
