const http=require('http'),fs=require('fs'),path=require('path');
const KEY=process.env.GEMINI_API_KEY,MODEL=process.env.MODEL||'gemini-3.8-flash';
const TRIAL_H=+process.env.TRIAL_HOURS||48,DAILY=+process.env.DAILY_LIMIT||20;
const OVER='Сервер перегружен. Повторите попытку позже.';
class AppErr extends Error{constructor(m,code){super(m);this.code=code}}
const BOOKS={algebra:'Алгебра 11 класс (Арефьева)',geom:'Геометрия 11 класс (Латотин)',fizika:'Физика 11 класс (Жилко)',himiya:'Химия 11 класс (Мічко)',rus:'Русский язык 11 класс (Долбик)',bel:'Белорусский язык 11 класс (Валочка)'};
const chunks={};
for(const id in BOOKS){try{const t=fs.readFileSync(path.join(__dirname,id+'.txt'),'utf8');chunks[id]=t.match(/[\s\S]{1,1800}(\n|$)/g)||[]}catch{chunks[id]=[]}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let think=true;
async function gem1(parts,json,ms){
  const ac=new AbortController(),t=setTimeout(()=>ac.abort(),ms);
  try{
    const gc={};if(json)gc.responseMimeType='application/json';if(think)gc.thinkingConfig={thinkingLevel:'low'};
    const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,{method:'POST',signal:ac.signal,headers:{'content-type':'application/json','x-goog-api-key':KEY},body:JSON.stringify({contents:[{parts}],generationConfig:gc})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){
      if(r.status===400&&think&&/think/i.test(d.error?.message||'')){think=false;const e=new Error('retry without thinking');e.status=503;throw e}
      const e=new Error(d.error?.message||'HTTP '+r.status);e.status=r.status;throw e}
    const txt=(d.candidates?.[0]?.content?.parts||[]).map(p=>p.text||'').join('');
    if(!txt)throw new Error('empty response');
    return txt;
  }finally{clearTimeout(t)}
}
async function gem(parts,json,deadline){
  let err;
  for(let i=0;i<3;i++){
    const left=deadline-Date.now();if(left<8000)break;
    try{return await gem1(parts,json,Math.min(45000,left))}catch(e){
      err=e;const retry=[429,500,502,503,504].includes(e.status)||/demand|overload|unavailable|try again|aborted|fetch failed|empty/i.test(e.message);
      console.error('gemini attempt',i+1,e.message);if(!retry)break;await sleep(1500*(i+1));
    }
  }
  throw err||new Error('timeout');
}
function friendly(e){
  if(e instanceof AppErr)return[e.message,e.code];
  console.error('ERR',e.message);
  if(e.status===400&&/api key/i.test(e.message)||e.status===401||e.status===403)return['Ошибка настройки сервера (ключ API). Сообщите администратору.',500];
  if(e.status===404)return['Модель ИИ недоступна. Сообщите администратору.',500];
  return[OVER,503];
}
const crypto=require('crypto');
const ADMIN=process.env.ADMIN_TOKEN||'',SECRET=process.env.SECRET||ADMIN||crypto.randomBytes(16).toString('hex');
if(!ADMIN)console.warn('ADMIN_TOKEN не задан: выдача ключей отключена');
const FOREVER=Date.UTC(2100,0,1),AL='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const hm=s=>crypto.createHmac('sha256',SECRET).update(s).digest();
const enc=(b,n)=>Array.from(b.slice(0,n),x=>AL[x&31]).join('');
const seq=(a,b)=>{const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&crypto.timingSafeEqual(x,y)};
const ksig=s=>enc(hm('key:'+s),10);
const genKey=days=>{const p=days>0?days+'D':'INF',id=enc(crypto.randomBytes(8),8);return p+'-'+id+'-'+ksig(p+'-'+id)};
function parseKey(k){const m=/^(\d{1,4}D|INF)-([A-Z2-9]{8})-([A-Z2-9]{10})$/.exec(String(k||'').trim().toUpperCase());if(!m||!seq(ksig(m[1]+'-'+m[2]),m[3]))return null;return{id:m[2],days:m[1]==='INF'?0:parseInt(m[1])}}
const mk=o=>{const b=Buffer.from(JSON.stringify(o)).toString('base64url');return b+'.'+hm('tok:'+b).toString('base64url')};
function ver(t){if(typeof t!=='string')return null;const[i,s]=t.split('.');if(!i||!s||!seq(hm('tok:'+i).toString('base64url'),s))return null;try{return JSON.parse(Buffer.from(i,'base64url'))}catch{return null}}
const KF=path.join(__dirname,'keys.json');let used={};try{used=JSON.parse(fs.readFileSync(KF))}catch{}
const saveK=()=>fs.writeFile(KF,JSON.stringify(used),()=>{});
const lim={};function rate(req,max){const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress).split(',')[0].trim(),h=Math.floor(Date.now()/36e5)+ip;lim[h]=(lim[h]||0)+1;if(lim[h]>max)throw new AppErr('Слишком много попыток. Попробуйте позже.',429);for(const k in lim)if(!k.startsWith(Math.floor(Date.now()/36e5)))delete lim[k]}
const info=p=>({tok:mk(p),kind:p.k,exp:p.e});
function session(uid,tok){let p=ver(tok);if(!p||p.u!==uid)p={u:uid,k:'trial',e:Date.now()+TRIAL_H*36e5};return info(p)}
function redeem(uid,tok,key){
  const k=parseKey(key);if(!k)throw new AppErr('Неверный ключ',400);
  const cur=ver(tok);const ok=cur&&cur.u===uid;
  if(used[k.id]){if(used[k.id]===uid)return{...info(ok?cur:{u:uid,k:'trial',e:0}),msg:'Этот ключ уже активирован на вашем устройстве'};throw new AppErr('Ключ уже использован',409)}
  used[k.id]=uid;saveK();
  const now=Date.now(),base=ok&&cur.k==='paid'&&cur.e>now?cur.e:now;
  const e=k.days===0?FOREVER:Math.min(FOREVER,base+k.days*864e5);
  return{...info({u:uid,k:'paid',e}),msg:k.days===0?'Ключ активирован: доступ навсегда':'Ключ активирован: +'+k.days+' дн.'};
}
let cnt={day:'',m:{}};
function access(uid,tok){
  const p=ver(tok);if(!p||p.u!==uid)throw new AppErr('Сессия не найдена. Обновите страницу.',401);
  if(p.e<Date.now())throw new AppErr(p.k==='trial'?'Пробный период закончился. Введите ключ доступа.':'Срок доступа истёк. Введите новый ключ.',402);
  const day=new Date().toISOString().slice(0,10);if(cnt.day!==day)cnt={day,m:{}};
  if((cnt.m[uid]||0)>=DAILY)throw new AppErr('Дневной лимит исчерпан. Попробуйте завтра.',429);cnt.m[uid]=(cnt.m[uid]||0)+1;
}
function pick(book,kw){
  const k=(kw||[]).map(s=>String(s).toLowerCase()).filter(s=>s.length>2);
  return(chunks[book]||[]).map(c=>{const l=c.toLowerCase();return{c,s:k.reduce((a,w)=>a+(l.split(w).length-1),0)}}).sort((a,b)=>b.s-a.s).slice(0,4).filter(x=>x.s>0).map(x=>x.c).join('\n---\n');
}
async function solve(b,stage){
  const dl=Date.now()+150000;
  const img=(b.images||[]).slice(0,6).map(i=>({inlineData:{mimeType:'image/jpeg',data:String(i.data)}}));
  if(!img.length)throw new AppErr('Добавьте фото задания',400);
  stage('Читаю фото');
  const s1=await gem([...img,{text:'Перепиши все задания с фото дословно (формулы в LaTeX). Верни JSON {"tasks":"текст","keywords":["5-10 ключевых терминов/тем на русском для поиска в учебнике"]}'}],true,dl);
  let j;try{j=JSON.parse(s1)}catch{j={tasks:s1,keywords:[]}}
  stage('Ищу правила в учебнике');
  const ctx=pick(b.book,j.keywords);
  const prompt=`Ты школьный репетитор. Учебник: «${BOOKS[b.book]}» (Беларусь).\nЗадания:\n${j.tasks}\n\nФрагменты учебника:\n${ctx||'(не найдено)'}\n\nРеши каждое задание подробно по шагам. Перед решением кратко назови правило/формулу/теорему из учебника, которую применяешь (если есть во фрагментах — используй их формулировки). Формулы пиши в LaTeX: $...$ и $$...$$. В конце — ответ. Отвечай на русском.`;
  stage('Решаю по шагам');
  return{tasks:String(j.tasks||''),answer:await gem([{text:prompt}],false,dl)};
}
const jobs={};
function newJob(fn){const id=crypto.randomBytes(8).toString('hex');const j=jobs[id]={st:'run',stage:'Читаю фото'};
  fn(x=>{j.stage=x}).then(r=>{j.st='ok';j.r=r},e=>{const[m,c]=friendly(e);j.st='err';j.m=m;j.c=c});
  setTimeout(()=>{delete jobs[id]},6e5);return id}
const send=(res,code,obj)=>{res.statusCode=code;res.setHeader('content-type','application/json');res.end(JSON.stringify(obj))};
http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://x');res.setHeader('x-content-type-options','nosniff');
    if(req.method==='GET'&&url.pathname==='/api/books')return send(res,200,BOOKS);
    const body=async()=>{let t='',n=0;for await(const c of req){n+=c.length;if(n>20e6)throw new AppErr('Слишком большие фото. Добавьте меньше снимков.',413);t+=c}try{return JSON.parse(t||'{}')}catch{throw new AppErr('Неверный запрос',400)}};
    if(req.method==='POST'&&url.pathname==='/api/session'){const b=await body();if(!b.uid)throw new AppErr('Неверный запрос',400);return send(res,200,session(String(b.uid).slice(0,64),b.tok))}
    if(req.method==='POST'&&url.pathname==='/api/redeem'){rate(req,15);const b=await body();if(!b.uid)throw new AppErr('Неверный запрос',400);return send(res,200,redeem(String(b.uid).slice(0,64),b.tok,b.key))}
    if(req.method==='POST'&&url.pathname==='/api/admin/gen'){rate(req,15);const b=await body();if(!ADMIN||!seq(b.pw||'',ADMIN))throw new AppErr('Неверный пароль',403);const d=Math.max(0,Math.min(3650,parseInt(b.days)||0)),c=Math.max(1,Math.min(50,parseInt(b.count)||1));return send(res,200,{keys:Array.from({length:c},()=>genKey(d))})}
    if(url.pathname==='/admin'){res.setHeader('content-type','text/html;charset=utf-8');res.setHeader('cache-control','no-store');return res.end(fs.readFileSync(path.join(__dirname,'admin.html')))}
    if(req.method==='GET'&&url.pathname==='/api/job'){const j=jobs[url.searchParams.get('id')];if(!j)return send(res,200,{st:'none'});if(j.st==='ok')return send(res,200,{st:'ok',...j.r});if(j.st==='err')return send(res,200,{st:'err',error:j.m,code:j.c});return send(res,200,{st:'run',stage:j.stage})}
    if(req.method==='POST'&&url.pathname==='/api/solve'){
      const b=await body();
      if(!BOOKS[b.book]||!b.uid)throw new AppErr('Выберите учебник',400);
      if(!KEY)throw new AppErr('Сервер не настроен (нет ключа API).',500);
      access(String(b.uid).slice(0,64),b.tok);
      return send(res,200,{job:newJob(st=>solve(b,st))});
    }
    if(url.pathname==='/'||url.pathname==='/index.html'){res.setHeader('content-type','text/html;charset=utf-8');res.setHeader('cache-control','no-cache');return res.end(fs.readFileSync(path.join(__dirname,'index.html')))}
    res.statusCode=404;res.end('404');
  }catch(e){const[m,c]=friendly(e);send(res,c,{error:m})}
}).listen(process.env.PORT||3000,()=>console.log('OK'));
process.on('unhandledRejection',e=>console.error('unhandled',e&&e.message));
