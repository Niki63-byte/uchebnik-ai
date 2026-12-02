const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const KEY=process.env.GEMINI_API_KEY;
const MODELS=[...new Set([process.env.MODEL,'gemini-3.8-flash','gemini-flash-latest','gemini-flash-lite-latest'].filter(Boolean))];
const DAILY=+process.env.DAILY_LIMIT||20,TRIAL_H=+process.env.TRIAL_HOURS||48;
const OVER='Сервер перегружен. Повторите попытку позже.';
class AppErr extends Error{constructor(m,code){super(m);this.code=code}}
const BOOKS={algebra:'Алгебра 11 класс (Арефьева)',geom:'Геометрия 11 класс (Латотин)',fizika:'Физика 11 класс (Жилко)',himiya:'Химия 11 класс (Мічко)',rus:'Русский язык 11 класс (Долбик)',bel:'Белорусский язык 11 класс (Валочка)'};
const chunks={};
for(const id in BOOKS){try{const t=fs.readFileSync(path.join(__dirname,id+'.txt'),'utf8');chunks[id]=t.match(/[\s\S]{1,1800}(\n|$)/g)||[]}catch{chunks[id]=[]}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

/* ---------- ключи и сессии ---------- */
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

/* ---------- ИИ ---------- */
const noThink={};
async function gem1(model,parts,o,ms){
  const ac=new AbortController(),t=setTimeout(()=>ac.abort(),ms);
  try{
    const gc={};if(o.json)gc.responseMimeType='application/json';
    if(o.think&&!noThink[model])gc.thinkingConfig={thinkingLevel:o.think};
    const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,{method:'POST',signal:ac.signal,headers:{'content-type':'application/json','x-goog-api-key':KEY},body:JSON.stringify({contents:[{parts}],generationConfig:gc})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){const m=d.error?.message||'HTTP '+r.status;const e=new Error(m);e.status=r.status;
      if(r.status===400&&gc.thinkingConfig&&/think/i.test(m)){noThink[model]=true;e.thinkFix=true}
      throw e}
    const txt=(d.candidates?.[0]?.content?.parts||[]).map(p=>p.text||'').join('');
    if(!txt)throw new Error('empty response '+(d.promptFeedback?.blockReason||d.candidates?.[0]?.finishReason||''));
    return txt;
  }finally{clearTimeout(t)}
}
async function gem(parts,o,deadline){
  const errs=[];
  for(const model of MODELS){
    for(let i=0;i<2;i++){
      const left=deadline-Date.now();if(left<8000)break;
      try{return await gem1(model,parts,o,Math.min(o.ms||60000,left))}catch(e){
        errs.push(model+': '+(e.status||'')+' '+String(e.message).slice(0,90));console.error('gemini',model,i+1,e.status,e.message);
        if(e.thinkFix){i--;continue}
        const transient=[500,502,503,504].includes(e.status)||/demand|overload|unavailable|try again|aborted|fetch failed|empty/i.test(e.message);
        if(!transient)break;await sleep(1500);
      }
    }
  }
  const e=new Error(errs.slice(-3).join(' | ')||'timeout');e.dbg=e.message;throw e;
}
function pick(book,kw){
  const k=(kw||[]).map(s=>String(s).toLowerCase()).filter(s=>s.length>2);
  return(chunks[book]||[]).map(c=>{const l=c.toLowerCase();return{c,s:k.reduce((a,w)=>a+(l.split(w).length-1),0)}}).sort((a,b)=>b.s-a.s).slice(0,4).filter(x=>x.s>0).map(x=>x.c).join('\n---\n');
}
const OCR='Перепиши все задания с фото дословно (формулы в LaTeX). Верни JSON {"tasks":"текст","keywords":["5-10 ключевых терминов/тем на русском для поиска в учебнике"]}';
const PROMPT=String.raw`Ты опытный школьный учитель. Предмет и учебник: «@@BOOK@@» (Беларусь). На фото — контрольная, самостоятельная или домашняя работа. Реши ВСЕ видимые задания по порядку, ничего не пропуская. Если часть текста закрыта (карандаш, тень, палец), восстанови её по смыслу и соседним строкам.

Формат ответа СТРОГО такой (без markdown, без звёздочек, без вступлений):
ТЕМА: <название работы и вариант, как на листе>
### <номер задания>
ДАНО:
<каждая величина с новой строки; единицы переведи в СИ; формулы в $...$>
НАЙТИ: <что найти>
РЕШЕНИЕ:
<формулы и вычисления по шагам, каждая строка отдельно; формулы в $...$; называй закон или формулу из учебника>
ОТВЕТ: <число с единицами; если есть варианты ответа — номер и текст варианта, например: 2) 40 мКл, 0,1 с>

Для теоретического вопроса без расчёта пропусти ДАНО и НАЙТИ: в РЕШЕНИЕ дай объяснение в 1–3 предложения с опорой на учебник, в ОТВЕТ — номер варианта, если он есть. Для заданий по языку в РЕШЕНИЕ покажи разбор по правилу, в ОТВЕТ — итоговый вариант.

Пример оформления (задание 4):
### 4
ДАНО:
$q = 0{,}04\cos 20\pi t$
НАЙТИ: $q_0$, $T$
РЕШЕНИЕ:
$q = q_0\cos\omega t \Rightarrow q_0 = 0{,}04\ \text{Кл} = 40\ \text{мКл}$, $\omega = 20\pi$ рад/с
$T = \dfrac{2\pi}{\omega} = \dfrac{2\pi}{20\pi} = 0{,}1$ с
ОТВЕТ: 2) 40 мКл, 0,1 с

Требования: считай аккуратно, проверяй вычисления (подстановкой и оценкой порядка величины) и сверяй результат с вариантами ответа; если ответ не совпал ни с одним вариантом — перепроверь решение. Пиши только по формату.

Распознанный текст заданий (может содержать ошибки, сверяйся с фото):
@@TXT@@

Фрагменты учебника для опоры:
@@CTX@@`;
async function solve(b,stage){
  const dl=Date.now()+240000;
  const img=(b.images||[]).slice(0,6).map(i=>({inlineData:{mimeType:'image/jpeg',data:String(i.data)}}));
  if(!img.length)throw new AppErr('Добавьте фото задания',400);
  stage('Читаю фото');
  let j={tasks:'',keywords:[]};
  try{const s1=await gem([...img,{text:OCR}],{json:true,think:'low',ms:50000},Math.min(dl,Date.now()+70000));try{j=JSON.parse(s1)}catch{j={tasks:s1,keywords:[]}}}
  catch(e){console.error('OCR step failed, continue:',e.message)}
  stage('Ищу правила в учебнике');
  const ctx=pick(b.book,Array.isArray(j.keywords)?j.keywords:[]);
  const tasks=typeof j.tasks==='string'?j.tasks:JSON.stringify(j.tasks||'');
  const prompt=PROMPT.replace('@@BOOK@@',()=>BOOKS[b.book]).replace('@@TXT@@',()=>tasks||'(не распознан, читай с фото)').replace('@@CTX@@',()=>ctx||'(не найдено)');
  stage('Решаю по шагам');
  const answer=await gem([...img,{text:prompt}],{ms:110000},dl);
  return{tasks,answer};
}
const jobs={};
function friendly(e){
  if(e instanceof AppErr)return[e.message,e.code,''];
  const dbg=String(e.dbg||e.message||'').slice(0,220);console.error('ERR',dbg);
  if(/API key|API_KEY_INVALID|PERMISSION_DENIED/i.test(dbg))return['Ошибка настройки сервера (ключ API). Сообщите администратору.',500,dbg];
  return[OVER,503,dbg];
}
function newJob(fn){const id=crypto.randomBytes(8).toString('hex');const j=jobs[id]={st:'run',stage:'Читаю фото'};
  fn(x=>{j.stage=x}).then(r=>{j.st='ok';j.r=r},e=>{const[m,c,d]=friendly(e);j.st='err';j.m=m;j.c=c;j.d=d});
  setTimeout(()=>{delete jobs[id]},6e5);return id}
const send=(res,code,obj)=>{res.statusCode=code;res.setHeader('content-type','application/json');res.end(JSON.stringify(obj))};
http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://x');res.setHeader('x-content-type-options','nosniff');
    const body=async()=>{let t='',n=0;for await(const c of req){n+=c.length;if(n>20e6)throw new AppErr('Слишком большие фото. Добавьте меньше снимков.',413);t+=c}try{return JSON.parse(t||'{}')}catch{throw new AppErr('Неверный запрос',400)}};
    if(req.method==='GET'&&url.pathname==='/api/books')return send(res,200,BOOKS);
    if(req.method==='POST'&&url.pathname==='/api/session'){const b=await body();if(!b.uid)throw new AppErr('Неверный запрос',400);return send(res,200,session(String(b.uid).slice(0,64),b.tok))}
    if(req.method==='POST'&&url.pathname==='/api/redeem'){rate(req,15);const b=await body();if(!b.uid)throw new AppErr('Неверный запрос',400);return send(res,200,redeem(String(b.uid).slice(0,64),b.tok,b.key))}
    if(req.method==='POST'&&url.pathname==='/api/admin/gen'){rate(req,15);const b=await body();if(!ADMIN||!seq(b.pw||'',ADMIN))throw new AppErr('Неверный пароль',403);const d=Math.max(0,Math.min(3650,parseInt(b.days)||0)),c=Math.max(1,Math.min(50,parseInt(b.count)||1));return send(res,200,{keys:Array.from({length:c},()=>genKey(d))})}
    if(req.method==='POST'&&url.pathname==='/api/admin/diag'){rate(req,15);const b=await body();if(!ADMIN||!seq(b.pw||'',ADMIN))throw new AppErr('Неверный пароль',403);
      const out={key_set:!!KEY,chain:MODELS,tests:[],available:[]};
      for(const m of MODELS){const t0=Date.now();try{const x=await gem1(m,[{text:'Ответь одним словом: ок'}],{},25000);out.tests.push({model:m,ok:true,ms:Date.now()-t0,reply:x.slice(0,30)})}catch(e){out.tests.push({model:m,ok:false,ms:Date.now()-t0,err:(e.status||'')+' '+String(e.message).slice(0,160)})}}
      try{const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',{headers:{'x-goog-api-key':KEY||''}});const d=await r.json();out.available=(d.models||[]).filter(m=>(m.supportedGenerationMethods||[]).includes('generateContent')&&/flash|pro/.test(m.name)&&!/tts|image|live|audio|embed/.test(m.name)).map(m=>m.name.replace('models/',''))}catch(e){out.list_err=e.message}
      return send(res,200,out)}
    if(url.pathname==='/admin'){res.setHeader('content-type','text/html;charset=utf-8');res.setHeader('cache-control','no-store');return res.end(fs.readFileSync(path.join(__dirname,'admin.html')))}
    if(req.method==='GET'&&url.pathname==='/api/job'){const j=jobs[url.searchParams.get('id')];if(!j)return send(res,200,{st:'none'});if(j.st==='ok')return send(res,200,{st:'ok',...j.r});if(j.st==='err')return send(res,200,{st:'err',error:j.m,code:j.c,dbg:j.d});return send(res,200,{st:'run',stage:j.stage})}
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
}).listen(process.env.PORT||3000,()=>console.log('OK, models:',MODELS.join(', ')));
process.on('unhandledRejection',e=>console.error('unhandled',e&&e.message));
