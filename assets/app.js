(() => {
'use strict';
const T = window.I18N;
const LANG = T.lang;
const APP_URL = 'https://apps.apple.com/app/puzzle-tales-cozy-jigsaw/id6842017955';
const STORIES = window.STORIES;
const $ = id => document.getElementById(id);
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const GRIDS = [[6,7],[6,7],[7,7],[7,7],[7,7],[7,7],[7,8],[7,8],[7,9],[7,9],[7,10],[7,10]];
let story = null, scene = 0, cols = 6, rows = 7, slots = [], groups = [], groupID = [];
let moves = 0, seconds = 0, combo = 0, bestCombo = 0, completed = false, timer = null;
let drag = null, hintTimer = null, revealTimers = [], soundOn = localStorage.getItem('pt-web-sound') !== 'off';
let audio = null;

function loc(v){ return (v && (v[LANG] || v.en)) || ''; }
function fmt(s){ return Math.floor(s/60) + ':' + String(s%60).padStart(2,'0'); }
function saveKey(){ return 'pt-web-v2-' + story.id; }
function loadSave(id){ try { return JSON.parse(localStorage.getItem('pt-web-v2-' + id)); } catch(e){ return null; } }
function persist(){
  if(!story) return;
  const old = loadSave(story.id) || {};
  const done = new Set(old.done || []);
  if(completed) done.add(scene);
  localStorage.setItem(saveKey(), JSON.stringify({scene, slots, moves, seconds, combo, bestCombo, completed, done:[...done]}));
}
function ensureAudio(){
  if(!soundOn) return null;
  if(!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
  if(audio.state === 'suspended') audio.resume();
  return audio;
}
function tone(type, f0, f1, dur, vol, delay=0){
  const ctx = ensureAudio(); if(!ctx) return;
  const t = ctx.currentTime + delay, o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, t);
  if(f1) o.frequency.exponentialRampToValueAtTime(Math.max(f1,1), t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + dur + 0.03);
}
const sfx = {
  pickup(){ tone('sine',480,680,.10,.09); },
  drop(){ tone('triangle',320,150,.07,.16); },
  bounce(){ tone('sine',210,120,.12,.12); },
  breakApart(){ tone('triangle',900,480,.09,.07); },
  merge(c){ const p = Math.min(1.6, 1 + .07*(Math.max(c,1)-1));
    tone('triangle',523.25*p,784*p,.09,.15); tone('sine',1318.5*p,null,.20,.14,.07); tone('sine',1760*p,null,.14,.07,.15); },
  win(){ [523.25,659.25,783.99,1046.5].forEach((f,i)=>tone('sine',f,null,.18,.14,i*.09)); }
};

function shuffled(n){
  const a = [...Array(n).keys()];
  do { for(let i=n-1;i>0;i--){ const j = Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } }
  while(a.every((v,i)=>v===i));
  return a;
}
function joined(a,b){
  const ra=Math.floor(a/cols), ca=a%cols, rb=Math.floor(b/cols), cb=b%cols, pa=slots[a], pb=slots[b];
  if(rb===ra && cb===ca+1) return pa%cols!==cols-1 && pb===pa+1;
  if(rb===ra && cb===ca-1) return pa%cols!==0 && pb===pa-1;
  if(rb===ra+1 && cb===ca) return pb===pa+cols;
  if(rb===ra-1 && cb===ca) return pb===pa-cols;
  return false;
}
function computeGroups(){
  groupID = Array(slots.length).fill(-1); groups = [];
  for(let s=0;s<slots.length;s++){
    if(groupID[s]!==-1) continue;
    const id=groups.length, comp=[], stack=[s]; groupID[s]=id;
    while(stack.length){
      const p=stack.pop(); comp.push(p);
      const r=Math.floor(p/cols), c=p%cols;
      [[r-1,c],[r+1,c],[r,c-1],[r,c+1]].forEach(([nr,nc])=>{
        if(nr<0||nr>=rows||nc<0||nc>=cols) return;
        const n=nr*cols+nc;
        if(groupID[n]===-1 && joined(p,n)){ groupID[n]=id; stack.push(n); }
      });
    }
    groups.push(comp);
  }
}
function countJoined(){
  let n=0;
  for(let p=0;p<slots.length;p++){
    const r=Math.floor(p/cols), c=p%cols;
    if(c<cols-1 && joined(p,p+1)) n++;
    if(r<rows-1 && joined(p,p+cols)) n++;
  }
  return n;
}
function translateGroup(group, dc, dr){
  if(!dc && !dr) return null;
  const dest=[];
  for(const p of group){
    const r=Math.floor(p/cols)+dr, c=p%cols+dc;
    if(r<0||r>=rows||c<0||c>=cols) return null;
    dest.push(r*cols+c);
  }
  const src=new Set(group), dst=new Set(dest);
  const displaced=dest.filter(p=>!src.has(p)), vacated=group.filter(p=>!dst.has(p));
  if(displaced.length!==vacated.length) return null;
  const before=countJoined(), out=slots.slice(), map=new Map();
  group.forEach((p,i)=>map.set(p,dest[i]));
  displaced.forEach((p,i)=>map.set(p,vacated[i]));
  map.forEach((to,from)=>{ out[to]=slots[from]; });
  const old=slots; slots=out; const after=countJoined(); slots=old;
  return {slots:out, before, after, landed:dest};
}
function stars(){ const n=slots.length; return moves<=n*1.5?3:(moves<=n*2.5?2:1); }
function placed(){ return slots.filter((v,i)=>v===i).length; }

function renderCards(){
  const box=$('stories'); box.innerHTML='';
  STORIES.forEach((s,i)=>{
    const sv=loadSave(s.id), done=(sv&&sv.done)||[];
    const label = done.length>=12 ? T.replayStory : (sv ? T.continueScene.replace('{n}',(sv.scene||0)+1) : T.playFull);
    const d=document.createElement('article'); d.className='card story-card';
    d.innerHTML=`<img src="${s.pages[0].img}" alt="${loc(s.title)}" loading="lazy">
      <div class="story-meta"><span>✦ ${T.full12}</span><span>${done.length}/12</span></div>
      <h3>${loc(s.title)}</h3><p>${loc(s.subtitle)}</p>
      <button class="btn" data-start="${i}">▶ ${label}</button>`;
    box.appendChild(d);
  });
  box.querySelectorAll('[data-start]').forEach(b=>b.onclick=()=>{ sfx.pickup(); startStory(+b.dataset.start); });
}
function startStory(i){
  story=STORIES[i];
  const sv=loadSave(story.id);
  scene = sv && (sv.done||[]).length<12 ? Math.min(sv.scene||0,11) : 0;
  $('stage').hidden=false;
  loadScene(scene, sv && scene===(sv.scene||0) ? sv : null, false);
  $('stage').scrollIntoView({behavior:reduced?'auto':'smooth',block:'start'});
}
function loadScene(n, saved=null, arrival=false){
  scene=n; [cols,rows]=GRIDS[n]; completed=false; drag=null;
  clearReveal();
  if(saved && saved.slots && saved.slots.length===cols*rows && !saved.completed){
    slots=saved.slots.slice(); moves=saved.moves||0; seconds=saved.seconds||0;
    combo=saved.combo||0; bestCombo=saved.bestCombo||0;
  } else {
    slots=shuffled(cols*rows); moves=0; seconds=0; combo=0; bestCombo=0;
  }
  computeGroups(); renderStage();
  if(arrival && !reduced) playArrival();
  preloadNext(); startTimer(); persist();
}
function preloadNext(){ if(story && scene<11){ const im=new Image(); im.src=story.pages[scene+1].img; } }
function startTimer(){
  clearInterval(timer);
  timer=setInterval(()=>{ if(!completed && !document.hidden){ seconds++; updateHUD(); if(seconds%5===0) persist(); } },1000);
}
function renderStage(){
  const page=story.pages[scene];
  $('game-title').textContent=loc(story.title);
  $('game-scene').textContent=T.sceneOf.replace('{n}',scene+1);
  $('sound-btn').textContent=soundOn?'🔊':'🔇';
  $('sound-btn').setAttribute('aria-label',soundOn?T.soundOff:T.soundOn);
  $('progress-dots').innerHTML=story.pages.map((_,i)=>{
    const done=(loadSave(story.id)?.done||[]).includes(i);
    return `<span class="${i===scene?'on':''} ${done?'done':''}"></span>`;
  }).join('');
  $('completion').hidden=true; $('end-screen').hidden=true; $('board-wrap').hidden=false; $('drag-hint').hidden=false;
  $('controls').hidden=false; $('hud').hidden=false;
  buildBoard(); updateHUD();
}
function buildBoard(){
  const board=$('board'), page=story.pages[scene];
  board.innerHTML=''; board.classList.remove('solved');
  const pos=[]; slots.forEach((piece,p)=>pos[piece]=p);
  for(let piece=0;piece<slots.length;piece++){
    const p=pos[piece], el=document.createElement('div');
    el.className='piece'; el.dataset.piece=piece; el.dataset.pos=p;
    el.setAttribute('role','button');
    el.setAttribute('aria-label',T.pieceLabel.replace('{r}',Math.floor(piece/cols)+1).replace('{c}',piece%cols+1));
    el.innerHTML=`<div class="piece-img" style="background-image:url('${page.img}')"></div>`;
    board.appendChild(el);
    el.addEventListener('pointerdown',onPointerDown);
  }
  layoutBoard(false);
}
function boardSize(){ const r=$('board-wrap').getBoundingClientRect(); return {w:r.width,h:r.height}; }
function layoutBoard(animate=true){
  const {w,h}=boardSize(); if(!w) return;
  const pw=w/cols, ph=h/rows, board=$('board');
  board.style.setProperty('--bw',w+'px'); board.style.setProperty('--bh',h+'px');
  board.querySelectorAll('.piece').forEach(el=>{
    const piece=+el.dataset.piece, p=slots.indexOf(piece);
    el.dataset.pos=p;
    const r=Math.floor(p/cols), c=p%cols, pr=Math.floor(piece/cols), pc=piece%cols;
    const dragging=drag && drag.group.includes(p);
    el.classList.toggle('dragging',!!dragging);
    el.style.width=pw+'px'; el.style.height=ph+'px';
    el.style.transition=(!animate||dragging||reduced)?'none':'transform .26s cubic-bezier(.2,1.25,.3,1)';
    const dx=dragging?drag.dx:0, dy=dragging?drag.dy:0;
    el.style.transform=`translate(${c*pw+dx}px,${r*ph+dy}px)`;
    el.style.zIndex=dragging?20:1;
    const img=el.firstElementChild;
    img.style.backgroundSize=`${w}px ${h}px`;
    img.style.backgroundPosition=`${-pc*pw}px ${-pr*ph}px`;
    const id=groupID[p], seam='#e6e0d6', sh=[];
    const diff=(nr,nc)=>nr<0||nr>=rows||nc<0||nc>=cols||groupID[nr*cols+nc]!==id;
    if(diff(r-1,c)) sh.push(`inset 0 2px ${seam}`);
    if(diff(r+1,c)) sh.push(`inset 0 -2px ${seam}`);
    if(diff(r,c-1)) sh.push(`inset 2px 0 ${seam}`);
    if(diff(r,c+1)) sh.push(`inset -2px 0 ${seam}`);
    img.style.boxShadow=sh.join(',');
  });
}
function updateHUD(){
  if(!story) return;
  $('hud-pieces').textContent=`🧩 ${placed()}/${slots.length}`;
  $('hud-moves').textContent=`👣 ${moves}`;
  $('hud-time').textContent=`⏱ ${fmt(seconds)}`;
  $('hud-bar').style.width=(slots.length?placed()/slots.length*100:0)+'%';
}
function onPointerDown(e){
  if(completed || drag) return;
  e.preventDefault(); ensureAudio();
  const pos=+e.currentTarget.dataset.pos;
  drag={pos, group:groups[groupID[pos]].slice(), x0:e.clientX, y0:e.clientY, dx:0, dy:0, id:e.pointerId};
  e.currentTarget.setPointerCapture(e.pointerId);
  e.currentTarget.addEventListener('pointermove',onPointerMove);
  e.currentTarget.addEventListener('pointerup',onPointerUp,{once:true});
  e.currentTarget.addEventListener('pointercancel',onPointerUp,{once:true});
  sfx.pickup(); layoutBoard(false);
}
function onPointerMove(e){
  if(!drag || e.pointerId!==drag.id) return;
  e.preventDefault();
  drag.dx=e.clientX-drag.x0; drag.dy=e.clientY-drag.y0;
  layoutBoard(false);
}
function onPointerUp(e){
  if(!drag) return;
  const d=drag; drag=null;
  e.currentTarget.removeEventListener('pointermove',onPointerMove);
  const {w,h}=boardSize(), pw=w/cols, ph=h/rows;
  if(Math.abs(d.dx)<=3 && Math.abs(d.dy)<=3){ sfx.drop(); layoutBoard(true); return; }
  const dc=Math.round(d.dx/pw), dr=Math.round(d.dy/ph);
  const result=translateGroup(d.group,dc,dr);
  if(!result){ sfx.bounce(); layoutBoard(true); return; }
  slots=result.slots; computeGroups(); moves++;
  document.querySelectorAll('.piece.hinted').forEach(el=>el.classList.remove('hinted'));
  layoutBoard(true); updateHUD();
  if(result.after>result.before){
    combo++; bestCombo=Math.max(bestCombo,combo); sfx.merge(combo);
    mergeEffect(result.landed,combo);
  } else {
    combo=0;
    if(result.after<result.before) sfx.breakApart(); else sfx.drop();
  }
  if(slots.every((v,i)=>v===i)) completeScene(); else persist();
}
function mergeEffect(landed,c){
  if(reduced) return;
  const {w,h}=boardSize(), pw=w/cols, ph=h/rows;
  let cx=0,cy=0; landed.forEach(p=>{cx+=(p%cols+.5)*pw;cy+=(Math.floor(p/cols)+.5)*ph;});
  cx/=landed.length; cy/=landed.length;
  landed.forEach(p=>{
    const el=document.querySelector(`.piece[data-pos="${p}"] .piece-img`);
    if(el){ el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop'); }
  });
  const layer=$('effects'); layer.innerHTML='';
  const colors=['#f0b24a','#e76a3a','#3fae8a','#fff'];
  for(let i=0;i<(groups.length<=2?6:10);i++){
    const s=document.createElement('span'); s.className='particle';
    const a=(i*137.5+landed.length*31)%360*Math.PI/180, dist=Math.min(pw,ph)*(.35+((i*29)%50)/100);
    s.style.background=colors[i%4]; s.style.left=cx+'px'; s.style.top=cy+'px';
    s.style.setProperty('--tx',Math.cos(a)*dist+'px');
    s.style.setProperty('--ty',(Math.sin(a)*dist-12)+'px');
    layer.appendChild(s);
  }
  if(c>=2){
    const b=document.createElement('div'); b.className='combo-badge'; b.textContent='×'+c;
    b.style.left=cx+'px'; b.style.top=cy+'px'; layer.appendChild(b);
  }
  setTimeout(()=>{layer.innerHTML='';},800);
}
function completeScene(){
  completed=true; clearInterval(timer); sfx.win(); persist(); renderCards(); updateHUD();
  const page=story.pages[scene], hs=page.hotspot;
  const box=$('completion'); box.hidden=false; $('board-wrap').hidden=true; $('drag-hint').hidden=true;
  $('controls').hidden=true;
  const img=$('complete-img'); img.src=page.img; img.alt=loc(story.title);
  $('complete-caption').textContent=loc(page.caption);
  $('complete-scene').textContent=T.sceneOf.replace('{n}',scene+1);
  $('complete-stars').innerHTML=[1,2,3].map(i=>`<span class="${i<=stars()?'on':''}">★</span>`).join('');
  $('complete-stats').textContent=`${T.moves} ${moves} · ${T.time} ${fmt(seconds)} · ${T.bestCombo} ×${bestCombo}`;
  const hot=$('hotspot');
  hot.style.left=(hs.x*100)+'%'; hot.style.top=(hs.y*100)+'%';
  hot.querySelector('.hotspot-disc').style.backgroundImage=`url('${page.img}')`;
  hot.querySelector('.hotspot-hint').textContent=loc(hs.hint);
  hot.classList.toggle('hint-below',hs.y<0.22);
  requestAnimationFrame(()=>{ sizeHotspot(); runReveal(); });
}
function sizeHotspot(){
  const r=$('complete-stage').getBoundingClientRect(), w=r.width, h=r.height, hs=story.pages[scene].hotspot, disc=w*hs.radius*2;
  const hot=$('hotspot');
  hot.style.width=disc+'px'; hot.style.height=disc+'px';
  const discEl=hot.querySelector('.hotspot-disc'); discEl.style.backgroundSize=`${w}px ${h}px`;
  discEl.style.backgroundPosition=`${-(w*hs.x-disc/2)}px ${-(h*hs.y-disc/2)}px`;
}
function clearReveal(){ revealTimers.forEach(clearTimeout); revealTimers=[]; }
function later(fn,ms){ revealTimers.push(setTimeout(fn,reduced?0:ms)); }
function runReveal(){
  const stage=$('complete-stage');
  stage.className='complete-stage';
  if(reduced){ stage.classList.add('settled','caption-on'); return; }
  later(()=>stage.classList.add('wave-on'),350);
  later(()=>stage.classList.add('frame-on','breath-on','sweep-on'),970);
  later(()=>stage.classList.add('settled'),1420);
  later(()=>stage.classList.add('caption-on'),1870);
}
function diveNext(){
  if(!completed) return;
  sfx.pickup();
  const stage=$('complete-stage'), hs=story.pages[scene].hotspot;
  stage.style.setProperty('--hx',(hs.x*100)+'%');
  stage.style.setProperty('--hy',(hs.y*100)+'%');
  stage.classList.add('diving');
  const last=scene>=11;
  setTimeout(()=>{
    if(last) showEnd(); else loadScene(scene+1,null,true);
  },reduced?50:1150);
}
function playArrival(){
  const a=$('arrival'), img=$('arrival-img');
  img.src=story.pages[scene].img; a.hidden=false;
  a.classList.remove('go'); void a.offsetWidth; a.classList.add('go');
  setTimeout(()=>{a.hidden=true;a.classList.remove('go');},1450);
}
function showEnd(){
  $('completion').hidden=true; $('controls').hidden=true; $('hud').hidden=true; $('board-wrap').hidden=true; $('drag-hint').hidden=true;
  const end=$('end-screen'); end.hidden=false;
  $('end-title').textContent=loc(story.title);
  $('end-strip').innerHTML=story.pages.map((p,i)=>`<button data-scene="${i}" aria-label="${T.sceneOf.replace('{n}',i+1)}"><img src="${p.img}" alt="" loading="lazy"></button>`).join('');
  end.querySelectorAll('[data-scene]').forEach(b=>b.onclick=()=>{ sfx.pickup(); loadScene(+b.dataset.scene,null,false); });
  end.scrollIntoView({behavior:reduced?'auto':'smooth',block:'center'});
  renderCards();
}
function showHint(){
  if(completed) return; sfx.pickup();
  const p=slots.findIndex((v,i)=>v!==i); if(p<0) return;
  const src=slots.indexOf(p);
  document.querySelectorAll('.piece.hinted').forEach(el=>el.classList.remove('hinted'));
  [p,src].forEach(pos=>document.querySelector(`.piece[data-pos="${pos}"]`)?.classList.add('hinted'));
  clearTimeout(hintTimer);
  hintTimer=setTimeout(()=>document.querySelectorAll('.piece.hinted').forEach(el=>el.classList.remove('hinted')),1100);
}
function shuffle(){
  if(completed) return; sfx.pickup();
  if(moves>0 && !confirm(T.shuffleConfirm)) return;
  loadScene(scene,null,false);
}

document.addEventListener('DOMContentLoaded',()=>{
  $('heroimg').src=window.HERO;
  renderCards();
  $('preview-btn').onclick=()=>{ sfx.pickup(); $('preview-img').src=story.pages[scene].img; $('preview-caption').textContent=loc(story.pages[scene].caption); $('preview').showModal(); };
  $('preview-close').onclick=()=>$('preview').close();
  $('hint-btn').onclick=showHint;
  $('shuffle-btn').onclick=shuffle;
  $('sound-btn').onclick=()=>{
    soundOn=!soundOn; localStorage.setItem('pt-web-sound',soundOn?'on':'off');
    $('sound-btn').textContent=soundOn?'🔊':'🔇';
    if(soundOn) sfx.pickup();
  };
  $('exit-btn').onclick=()=>{ sfx.pickup(); persist(); renderCards(); $('stage').hidden=true; clearInterval(timer); $('play').scrollIntoView({behavior:'smooth'}); };
  $('hotspot').onclick=diveNext;
  $('complete-stage').addEventListener('click',e=>{
    if(e.target.closest('#hotspot')) return;
    const st=$('complete-stage');
    if(!st.classList.contains('caption-on')){ clearReveal(); st.classList.add('wave-on','frame-on','settled','caption-on'); }
  });
  $('replay-btn').onclick=()=>{ sfx.pickup(); loadScene(scene,null,false); };
  $('end-replay').onclick=()=>{ sfx.pickup(); loadScene(0,null,false); };
  $('end-choose').onclick=()=>{ sfx.pickup(); $('stage').hidden=true; $('play').scrollIntoView({behavior:'smooth'}); };
  let rt; addEventListener('resize',()=>{ clearTimeout(rt); rt=setTimeout(()=>{ if(story&&!$('stage').hidden){ layoutBoard(false); if(completed) sizeHotspot(); } },80); });
  document.addEventListener('visibilitychange',()=>{ if(document.hidden) persist(); });
});
})();
