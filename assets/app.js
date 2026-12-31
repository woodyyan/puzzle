
const T=window.I18N,DATA=T.stories.map(s=>({id:s[0],title:s[1],desc:s[2],imgs:window.IMGS[s[0]]}));
document.getElementById('heroimg').src=window.HERO;
let cur=null,scene=0,tiles=[],sel=-1;const box=document.getElementById('stories');
DATA.forEach((s,i)=>{let d=document.createElement('div');d.className='card';d.innerHTML=`<img src="${s.imgs[0]}" alt="${s.title}" loading="lazy"><h3>${s.title}</h3><p>${s.desc}</p><button class="btn" onclick="start(${i})">${T.tryb}</button>`;box.appendChild(d)});
function start(i){cur=DATA[i];scene=0;render();document.getElementById('stage').scrollIntoView({behavior:'smooth'})}
function render(){tiles=[...Array(9).keys()];do{tiles.sort(()=>Math.random()-.5)}while(tiles.every((v,i)=>v===i));sel=-1;draw()}
function draw(){let img=cur.imgs[scene];document.getElementById('stage').innerHTML=`<h3 style="text-align:center">${cur.title} · ${T.scene_t.replace('{n}',scene+1)}</h3><div id="board">${tiles.map((t,i)=>`<div class="tile ${i===sel?'sel':''}" onclick="tap(${i})" style="background-image:url(${img});background-position:${(t%3)*50}% ${Math.floor(t/3)*50}%"></div>`).join('')}</div><p style="text-align:center;color:#cbbf9f">${T.tap}</p>`}
function tap(i){if(sel<0){sel=i;draw();return}[tiles[sel],tiles[i]]=[tiles[i],tiles[sel]];sel=-1;draw();if(tiles.every((v,j)=>v===j)){setTimeout(()=>{scene++;if(scene<4)render();else document.getElementById('stage').innerHTML=`<div style="text-align:center;padding:30px"><h3>${T.end}</h3><p>${T.endp}</p><a class="btn" href="https://apps.apple.com/app/puzzle-tales-cozy-jigsaw/id6842017955">${T.cta}</a><p>${T.android}</p></div>`},400)}}
