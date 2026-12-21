// Real BrowserPort acceptance only on an isolated Chrome for Testing profile.
// All media are generated locally; no user profile, remote site, host-permission
// override, private repository or credential is used.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const root = fileURLToPath(new URL('../../', import.meta.url));
const extensionDir = join(root, 'extention');
const binary = process.env.BROWSER_PORT_REAL_CHROME_AGENT;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(read, label, ms = 12_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await wait(50);
  }
  throw new Error('Timed out: ' + label);
}

// No external HTTP traffic, credentials, or directory exposure. Only two
// generated files and their fixed HTML pages, with single-byte ranges for seek.
function responseFor(request, response, media) {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  const match = /^\/([AB])(\.mp4)?$/.exec(path);
  if (!match || !['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(404).end(); return;
  }
  const [, deck, movie] = match;
  if (!movie) {
    const text = '<!doctype html><meta charset=utf-8><title>Synthetic ' + deck +
      '</title><button id="start" onclick="document.querySelector(\'video\').play()">Play fixture</button>' +
      '<video id="fixture" controls playsinline loop width=320 height=180 src="/' + deck + '.mp4"></video>';
    response.writeHead(200, {'Content-Type':'text/html','Cache-Control':'no-store'});
    response.end(request.method === 'HEAD' ? undefined : text);
    return;
  }
  const body = media[deck];
  const range = request.headers.range;
  let start = 0, end = body.length - 1;
  if (range) {
    const parsed = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (parsed) {
      start = Number(parsed[1]);
      if (parsed[2]) end = Math.min(end, Number(parsed[2]));
    }
    if (!parsed || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start < 0) {
      response.writeHead(416, {'Content-Range':'bytes */' + body.length}).end(); return;
    }
  }
  const headers = {'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':end-start+1};
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
  response.writeHead(range ? 206 : 200, headers);
  response.end(request.method === 'HEAD' ? undefined : body.subarray(start,end+1));
}

async function startAgent(t) {
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(r => reserve.close(r));
  const child = spawn(resolve(binary), [], {
    env: {...process.env, BROWSER_PORT_AGENT_BIND:'127.0.0.1:' + port,
      BROWSER_PORT_HEADLESS:'1', BROWSER_PORT_NDI_AVAILABLE:'false'},
    stdio:['ignore','pipe','pipe'],
  });
  let log = '';
  const record = b => { log = (log + b.toString()).slice(-6000); };
  child.stdout.on('data', record); child.stderr.on('data', record);
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exited; } finally { clearTimeout(force); }
  });
  const address = 'ws://127.0.0.1:' + port;
  await until(() => {
    if (child.exitCode !== null) throw new Error('Agent exited: ' + child.exitCode);
    return log.includes('BrowserPort listening on ' + address);
  }, 'Agent loopback start');
  return address;
}

function nativeSocket(address) {
  const ws = new WebSocket(address);
  ws.binaryType = 'arraybuffer';
  let closed = false;
  const queue = [];
  ws.onmessage = e => { queue.push(e.data); if (queue.length>512) queue.shift(); };
  ws.onclose = () => { closed=true; };
  ws.onerror = () => { closed=true; };
  return { ws, closed:()=>closed,
    next: () => until(() => queue.length ? { data:queue.shift() } : closed ? {closed:true}:null, 'watch message'),
    drain() { return queue.splice(0); },
  };
}
async function sourceList(address, kind) {
  const socket = nativeSocket(address + '/' + kind + '-watch-v1');
  try {
    const reply = await socket.next();
    assert.ok(reply.data, kind + ' listing unavailable');
    const list = JSON.parse(reply.data);
    assert.equal(list.type, kind + '-sources-v1');
    return list;
  } finally { socket.ws.close(); }
}
async function watch(address, kind, player) {
  const socket = nativeSocket(address + '/' + kind + '-watch-v1');
  const reply = await socket.next();
  const list = JSON.parse(reply.data);
  const source = list.sources.find(x=>x.playerId===player);
  assert.ok(source, kind + ' source missing for ' + player);
  socket.ws.send(JSON.stringify({type:kind+'-bind-v1',playerId:player,generation:source.generation}));
  const bound = JSON.parse((await socket.next()).data);
  assert.equal(bound.type, kind+'-bound-v1');
  return {...socket, source, instance:list.instance};
}
async function controls(address) {
  const socket = nativeSocket(address + '/video-control-v1');
  const list = JSON.parse((await socket.next()).data);
  assert.equal(list.type,'video-controls-v1');
  return {...socket,list};
}

function pcmEvidence(raw, player) {
  if (!(raw instanceof ArrayBuffer)) return null;
  const b = Buffer.from(raw);
  assert.equal(b[0],2); assert.equal(b[1],1); assert.equal(b.readUInt32LE(4),player);
  assert.equal(b.readUInt32LE(16),b.length-20);
  const rate=b.readUInt32LE(20),channels=b.readUInt16LE(24),n=b.readUInt16LE(26);
  assert.ok(rate>0 && channels>0 && n>0);
  assert.equal(b.length,28+n*channels*4);
  let energy=0,crossings=0,old=0;
  for(let i=0;i<n;i++){
    const value=b.readFloatLE(28+i*channels*4);
    assert.ok(Number.isFinite(value)); energy+=value*value;
    if(i && ((old<0&&value>=0)||(old>=0&&value<0))) crossings++;
    old=value;
  }
  const rms=Math.sqrt(energy/n);
  return rms>0.003 && n>=128 ? {rms,hz:crossings*rate/(2*n)} : null;
}
function videoEvidence(raw, player) {
  if (!(raw instanceof ArrayBuffer)) return false;
  const b=Buffer.from(raw);
  assert.equal(b[0],1); assert.equal(b[1],1); assert.equal(b.readUInt32LE(4),player);
  assert.equal(b.readUInt32LE(16),b.length-20);
  return b.length>20 && (b[2]&1)!==0;
}

async function popupFor(browser, extension, page) {
  await page.bringToFront();
  // The official browser extension action, not a popup HTML tab or a
  // hidden permissions override: Chrome grants activeTab on this target.
  await extension.triggerAction(page);
  const target=await browser.waitForTarget(t=>t.url()===`chrome-extension://${extension.id}/popup.html`,{timeout:10000});
  const popup=await target.asPage();
  await popup.waitForSelector('.bp-deck-card__header');
  return popup;
}

async function closePopup(popup) {
  await popup.close();
}
async function configure(popup,address) {
  await popup.click('#open-settings');
  await popup.locator('#ws-url').fill(address);
  if(!(await popup.$eval('#extension-relay',x=>x.checked))) await popup.click('#extension-relay');
  await popup.locator('#bitrate').fill('1000000');
  await popup.locator('#target-fps').fill('15');
  await popup.locator('#max-width').fill('320');
  await popup.locator('#max-height').fill('180');
  await popup.select('#hardware-acceleration','prefer-software');
  await popup.locator('#keyframe-interval').fill('15');
  await popup.click('#save-settings');
  await popup.waitForFunction(()=>document.querySelector('#settings-status').classList.contains('is-success') ||
    document.querySelector('#settings-status').textContent.includes('設定を保存しました'));
  await popup.click('#close-settings');
}
async function assign(popup,player) {
  const buttons=await popup.$$('.bp-deck-card__header');
  assert.equal(buttons.length,4);
  await buttons[player-1].click();
  await popup.waitForFunction(i=>document.querySelectorAll('.bp-deck-card')[i].classList.contains('is-active'),{},player-1);
}

test('real Chrome toolbar assignment, A/B WebCodecs PCM, explicit native seek and withdrawal', {
  skip: !binary, timeout: 150000,
}, async t => {
  const dir=await mkdtemp(join(tmpdir(),'browserport-chrome-fixture-'));
  let browser, server;
  t.after(async()=>{
    try { if (browser) await browser.close(); }
    finally {
      if (server) {
        server.closeAllConnections();
        await new Promise(r=>server.close(r));
      }
      await rm(dir,{recursive:true,force:true});
    }
  });
  const manifest=JSON.parse(await readFile(join(extensionDir,'manifest.json'),'utf8'));
  assert.ok(manifest.permissions.includes('activeTab'));
  assert.equal(manifest.host_permissions,undefined);
  assert.equal(manifest.content_scripts,undefined);
  const media={};
  for(const [deck,hz] of [['A',440],['B',880]]){
    const path=join(dir,deck+'.mp4');
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=s=320x180:r=30:d=90','-f','lavfi','-i',`sine=f=${hz}:r=48000:d=90`,'-c:v','libx264','-preset','ultrafast','-g','15','-threads:v','1','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',path],{stdio:'pipe',timeout:30000});
    media[deck]=await readFile(path);
  }
  server=createServer((req,res)=>responseFor(req,res,media));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');

  const web='http://127.0.0.1:'+server.address().port;
  const address=await startAgent(t);
  // Headful inside Xvfb in CI: the toolbar action is an actual popup.
  // Chrome's sandbox stays enabled by default; only ephemeral CI opts out.
  const args=['--no-first-run','--disable-background-networking','--disable-sync','--no-proxy-server','--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows'];
  if(process.env.BROWSER_PORT_CHROME_NO_SANDBOX==='1') args.push('--no-sandbox','--disable-setuid-sandbox');
  browser=await puppeteer.launch({
    executablePath:process.env.BROWSER_PORT_CHROME_BINARY || undefined,
    headless:false,enableExtensions:true,userDataDir:join(dir,'profile'),args,
  });

  t.diagnostic(await browser.version());
  const extension=await browser.installExtension(extensionDir);
  assert.ok(extension.id);
  const [initial]=await browser.pages();
  const a=initial || await browser.newPage();
  await a.goto(web+'/A');
  await a.click('#start');
  await a.waitForFunction(()=>{const v=document.querySelector('video');return !v.paused&&v.readyState>=2});
  let popup=await popupFor(browser,extension,a);
  await configure(popup,address);
  await assign(popup,1);
  await closePopup(popup);
  await until(async()=> (await sourceList(address,'video')).sources.some(x=>x.playerId===1), 'A video source',20000);
  const b=await browser.newPage();
  await b.goto(web+'/B');
  await b.click('#start');
  await b.waitForFunction(()=>{const v=document.querySelector('video');return !v.paused&&v.readyState>=2});
  popup=await popupFor(browser,extension,b);
  await assign(popup,2);
  await closePopup(popup);
  await until(async()=> (await sourceList(address,'video')).sources.length===2, 'two video sources',20000);
  await until(async()=> (await sourceList(address,'audio')).sources.length===2, 'two audio sources',20000);
  const w=await Promise.all([watch(address,'video',1),watch(address,'video',2),watch(address,'audio',1),watch(address,'audio',2)]);
  t.after(()=>w.forEach(s=>s.ws.close()));
  const [av,bv,aw,bw]=w;
  assert.ok(aw.source.mediaIdentity&&bw.source.mediaIdentity);
  assert.equal(aw.instance,av.instance); assert.equal(bw.instance,bv.instance);
  assert.equal(aw.source.mediaIdentity,av.source.mediaIdentity);
  assert.equal(bw.source.mediaIdentity,bv.source.mediaIdentity);
  assert.notEqual(aw.source.mediaIdentity,bw.source.mediaIdentity);
  const samples=await Promise.all([
    until(()=>av.drain().some(raw=>videoEvidence(raw,1)),'A keyframe'),
    until(()=>bv.drain().some(raw=>videoEvidence(raw,2)),'B keyframe'),
    until(()=>aw.drain().map(raw=>pcmEvidence(raw,1)).find(Boolean),'A actual PCM'),
    until(()=>bw.drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'B actual PCM'),
  ]);
  const [, , toneA,toneB]=samples;
  assert.ok(toneA.hz>200&&toneA.hz<650,`A tone ${toneA.hz}`);
  assert.ok(toneB.hz>650&&toneB.hz<1150,`B tone ${toneB.hz}`);
  t.diagnostic(`Two real video keyframes and distinct PCM tones ${Math.round(toneA.hz)}/${Math.round(toneB.hz)} Hz`);
  let c=await controls(address);
  assert.equal(c.list.sources.length,0); c.ws.close();
  popup=await popupFor(browser,extension,b);
  await popup.waitForSelector('#allow-native-playback',{visible:true});
  await popup.click('#allow-native-playback');
  await popup.waitForFunction(()=>document.querySelector('#playback-result').textContent.includes('許可しました'));
  await closePopup(popup);
  c=await until(async()=>{
    const candidate=await controls(address);
    if(!candidate.list.sources.length){candidate.ws.close();return null;}
    return candidate;
  },'B native permission');
  assert.deepEqual(c.list.sources.map(x=>x.playerId),[2]);
  const grant=c.list.sources[0];
  const aBefore=await a.$eval('video',v=>v.currentTime);
  c.ws.send(JSON.stringify({type:'video-control-v1',playerId:2,generation:grant.generation,token:grant.token,action:'seek',time:60}));
  assert.equal(JSON.parse((await c.next()).data).status,'accepted'); c.ws.close();
  await b.waitForFunction(()=>document.querySelector('video').currentTime>=59.5,{timeout:6000});
  const aAfter=await a.$eval('video',v=>v.currentTime);
  const drift=Math.abs(aAfter-aBefore);
  assert.ok(Math.min(drift,90-drift)<6,'A must not follow B seek');
  // Revocation is explicit. If seek changed the encoder and retired it
  // earlier, the grant is already empty; this still exercises the button.
  popup=await popupFor(browser,extension,b);
  await popup.waitForSelector('#revoke-native-playback',{visible:true});
  await popup.click('#revoke-native-playback');
  await closePopup(popup);
  await until(async()=>{const x=await controls(address);x.ws.close();return x.list.sources.length===0;},'native grant revoked');
  popup=await popupFor(browser,extension,a);
  const headers=await popup.$$('.bp-deck-card__header');
  await headers[0].click();
  await popup.waitForFunction(()=>!document.querySelectorAll('.bp-deck-card')[0].classList.contains('is-active'));
  await closePopup(popup);
  await until(()=>av.closed()&&aw.closed(),'A watches retired');
  await until(async()=>{const v=await sourceList(address,'video');return v.sources.length===1&&v.sources[0].playerId===2;},'B survives A retirement');
  await until(async()=>{const v=await sourceList(address,'audio');return v.sources.length===1&&v.sources[0].playerId===2;},'B audio survives A retirement');
  const freshB=await Promise.all([watch(address,'video',2),watch(address,'audio',2)]);
  t.after(()=>freshB.forEach(x=>x.ws.close()));
  await Promise.all([
    until(()=>freshB[0].drain().some(raw=>videoEvidence(raw,2)),'continuing B keyframe'),
    until(()=>freshB[1].drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'continuing B PCM'),
  ]);
  t.diagnostic('B-only explicit native seek accepted; permissions revoked and A retired; B video and PCM continued.');
});
