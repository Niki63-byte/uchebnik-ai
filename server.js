const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const KEY=process.env.GEMINI_API_KEY;
const MODELS=[...new Set([process.env.MODEL,'gemini-2.5-flash','gemini-2.0-flash','gemini-flash-latest'].filter(Boolean))];
const DAILY=+process.env.DAILY_LIMIT||20,TRIAL_H=+process.env.TRIAL_HOURS||48;
const OCR_MS=+process.env.OCR_MS||20000,SOLVE_MS=+process.env.SOLVE_MS||45000,VERIFY_MS=+process.env.VERIFY_MS||12000,TOTAL_MS=+process.env.TOTAL_MS||80000,FAST_MS=+process.env.FAST_MS||12000;
const MAX_PAR=+process.env.MAX_PAR||2,MAX_Q=+process.env.MAX_Q||6,VERIFY=process.env.VERIFY!=='0',CACHE_H=+process.env.CACHE_HOURS||6;
const OVER='Сервер перегружен. Повторите попытку позже.';
class AppErr extends Error{constructor(m,code){super(m);this.code=code}}
const BOOKS={algebra:'Алгебра 11 класс (Арефьева)',geom:'Геометрия 11 класс (Латотин)',fizika:'Физика 11 класс (Жилко)',himiya:'Химия 11 класс (Мічко)',rus:'Русский язык 11 класс (Долбик)',bel:'Белорусский язык 11 класс (Валочка)'};
const chunks={};
for(const id in BOOKS){try{const t=fs.readFileSync(path.join(__dirname,id+'.txt'),'utf8');chunks[id]=t.match(/[\s\S]{1,1800}(\n|$)/g)||[]}catch{chunks[id]=[]}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
/* ---------- ключи и сессии ---------- */
const DATA=process.env.DATA_DIR||__dirname;
const ADMIN=process.env.ADMIN_TOKEN||'',SECRET=process.env.SECRET||ADMIN||crypto.randomBytes(16).toString('hex');
if(!ADMIN)console.warn('ADMIN_TOKEN не задан: выдача ключей отключена');
if(!process.env.SECRET)console.warn('SECRET не задан: после рестарта токены сбросятся в триал');
const FOREVER=Date.UTC(2100,0,1),AL='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const hm=s=>crypto.createHmac('sha256',SECRET).update(s).digest();
const enc=(b,n)=>Array.from(b.slice(0,n),x=>AL[x&31]).join('');
const seq=(a,b)=>{const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&crypto.timingSafeEqual(x,y)};
const ksig=s=>enc(hm('key:'+s),10);
const genKey=days=>{const p=days>0?days+'D':'INF',id=enc(crypto.randomBytes(8),8);return p+'-'+id+'-'+ksig(p+'-'+id)};
function parseKey(k){const m=/^(\d{1,4}D|INF)-([A-Z2-9]{8})-([A-Z2-9]{10})$/.exec(String(k||'').trim().toUpperCase());if(!m||!seq(ksig(m[1]+'-'+m[2]),m[3]))return null;return{id:m[2],days:m[1]==='INF'?0:parseInt(m[1])}}
const mk=o=>{const b=Buffer.from(JSON.stringify(o)).toString('base64url');return b+'.'+hm('tok:'+b).toString('base64url')};
function ver(t){if(typeof t!=='string')return null;const[i,s]=t.split('.');if(!i||!s||!seq(hm('tok:'+i).toString('base64url'),s))return null;try{return JSON.parse(Buffer.from(i,'base64url'))}catch{return null}}
const KF=path.join(DATA,'keys.json');let used={};try{used=JSON.parse(fs.readFileSync(KF))}catch{}
const saveK=()=>fs.writeFile(KF,JSON.stringify(used),e=>{if(e)console.error('keys.json write failed:',e.message)});
const lim={};
function rate(req,max){const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress).split(',')[0].trim(),h=Math.floor(Date.now()/36e5)+ip;lim[h]=(lim[h]||0)+1;if(lim[h]>max)throw new AppErr('Слишком много попыток. Попробуйте позже.',429);for(const k in lim)if(!k.startsWith(String(Math.floor(Date.now()/36e5))))delete lim[k]}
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
function dayKey(){const d=new Date().toISOString().slice(0,10);if(cnt.day!==d)cnt={day:d,m:{}};return d}
function access(uid,tok){
const p=ver(tok);if(!p||p.u!==uid)throw new AppErr('Сессия не найдена. Обновите страницу.',401);
if(p.e<Date.now())throw new AppErr(p.k==='trial'?'Пробный период закончился. Введите ключ доступа.':'Срок доступа истёк. Введите новый ключ.',402);
dayKey();
if((cnt.m[uid]||0)>=DAILY)throw new AppErr('Дневной лимит исчерпан. Попробуйте завтра.',429);
cnt.m[uid]=(cnt.m[uid]||0)+1;
}
function refund(uid){dayKey();if(cnt.m[uid]>0)cnt.m[uid]--}
/* ---------- ИИ ---------- */
const noThink={},altThink={},dead={};
function thinkCfg(model,think){
if(!think||noThink[model])return null;
const three=(/^gemini-3/.test(model))!==!!altThink[model];
if(think==='off')return three?{thinkingLevel:'low'}:{thinkingBudget:0};
return three?{thinkingLevel:think}:{thinkingBudget:think==='low'?2048:8192};
}
async function gem1(model,parts,o,ms,onDelta){
const ac=new AbortController(),t=setTimeout(()=>ac.abort(),ms);
try{
const gc={temperature:o.temp==null?0.2:o.temp,maxOutputTokens:o.max||4096};
if(o.json)gc.responseMimeType='application/json';
const tc=thinkCfg(model,o.think);if(tc)gc.thinkingConfig=tc;
const stream=!!onDelta;
const url=`https://generativelanguage.googleapis.com/v1beta/models/${model}:${stream?'streamGenerateContent?alt=sse':'generateContent'}`;
const r=await fetch(url,{method:'POST',signal:ac.signal,headers:{'content-type':'application/json','x-goog-api-key':KEY},body:JSON.stringify({contents:[{parts}],generationConfig:gc})});
if(!r.ok){
const d=await r.json().catch(()=>({}));const m=d.error?.message||'HTTP '+r.status;const e=new Error(m);e.status=r.status;
if(r.status===400&&gc.thinkingConfig&&/think/i.test(m)){if(altThink[model])noThink[model]=1;else altThink[model]=1;e.thinkFix=true}
if(r.status===404||/not found|not supported/i.test(m))dead[model]=1;
throw e;
}
let txt='';
if(stream){
const rd=r.body.getReader(),dec=new TextDecoder();let buf='';
for(;;){const{done,value}=await rd.read();if(done)break;buf+=dec.decode(value,{stream:true});
let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);
if(!line.startsWith('data:'))continue;const p=line.slice(5).trim();if(!p||p==='[DONE]')continue;
let d;try{d=JSON.parse(p)}catch{continue}
const s=(d.candidates?.[0]?.content?.parts||[]).map(x=>x.text||'').join('');
if(s){txt+=s;onDelta(txt)}
}}
}else{
const d=await r.json().catch(()=>({}));
txt=(d.candidates?.[0]?.content?.parts||[]).map(p=>p.text||'').join('');
if(!txt)throw new Error('empty response '+(d.promptFeedback?.blockReason||d.candidates?.[0]?.finishReason||''));
}
if(!txt)throw new Error('empty response');
return txt;
}finally{clearTimeout(t)}
}
async function gem(parts,o,deadline,onDelta){
const errs=[];
let chain=MODELS.filter(m=>!dead[m]);
if(!chain.length){for(const k in dead)delete dead[k];chain=MODELS}
for(const model of chain.slice(0,3)){
let stream=!!onDelta;
for(let i=0;i<2;i++){
const left=deadline-Date.now();if(left<5000)break;
try{return await gem1(model,parts,o,Math.min(o.ms||SOLVE_MS,left),stream?onDelta:null)}catch(e){
errs.push(model+': '+(e.status||'')+' '+String(e.message).slice(0,90));
console.error('gemini',model,i+1,e.status||'',String(e.message).slice(0,120));
if(e.thinkFix){i--;continue}
if(stream&&e.status===400){stream=false;i--;continue}
if(dead[model])break;
const transient=[429,500,502,503,504].includes(e.status)||/demand|overload|unavailable|try again|aborted|fetch failed|empty/i.test(e.message);
if(!transient)break;
await sleep(500+Math.random()*400);
}
}
}
const e=new Error(errs.slice(-3).join(' | ')||'timeout');e.dbg=e.message;throw e;
}
/* ---------- поиск по учебнику ---------- */
const STOP=new Set(['задача','задание','найдите','решите','ответ','класс','физика','химия','алгебра','геометрия','русский','белорусский','язык','вариант','работа']);
function pick(book,kw){
const words=[...new Set((kw||[]).map(s=>String(s).toLowerCase().trim()).filter(s=>s.length>3&&!STOP.has(s)))].slice(0,10);
if(!words.length)return '';
const stems=words.map(w=>w.slice(0,Math.max(4,w.length-3)));
const seen=new Set();
return (chunks[book]||[]).map(c=>{
const l=c.toLowerCase();let hits=0,occ=0;
for(const s of stems){const n=l.split(s).length-1;if(n>0){hits++;occ+=n}}
return {c,s:hits*3+occ};
}).filter(x=>x.s>0).sort((a,b)=>b.s-a.s).filter(x=>{const k=x.c.slice(0,80);if(seen.has(k))return false;seen.add(k);return true}).slice(0,5).map(x=>x.c).join('\n---\n');
}
const OCR='Перепиши все задания с фото дословно (формулы в LaTeX). Нечитаемое помечай [?]. Верни JSON {"tasks":"текст","keywords":["5-10 терминов/тем на русском для поиска в учебнике"]}';
const FASTP=String.raw`Ты опытный школьный учитель. Предмет и учебник: «@@BOOK@@» (Беларусь). На фото — контрольная, самостоятельная или домашняя работа. Дай ТОЛЬКО ответы на ВСЕ видимые задания по порядку: без решений, без ДАНО, без пояснений.
Формат: одна строка на задание — "<номер> — <ответ>". Если есть варианты ответа — "<номер> — <номер варианта>) <текст варианта>".
Для заданий по языку — итоговый вариант. Для теории — одно короткое предложение.
Если условие закрыто или не читается — "<номер> — НЕ ЧИТАЕТСЯ: <что именно не видно>". Числа и слова не выдумывай.
Единицы в СИ, округление как в условии. Никакого markdown, никаких вступлений и итогов.`;
const PROMPT=String.raw`Ты опытный школьный учитель. Предмет и учебник: «@@BOOK@@» (Беларусь). На фото — контрольная, самостоятельная или домашняя работа. Реши ВСЕ видимые задания по порядку, ничего не пропуская.
Если условие закрыто (палец, тень, карандаш) или не читается: НЕ выдумывай числа и слова. Восстанавливай только то, что однозначно следует из соседних строк или из стандартной формулировки учебника. Если восстановить нельзя — напиши «НЕ ЧИТАЕТСЯ: <что именно не видно>», реши в общем виде через обозначения и укажи, какое данное нужно подставить.
Формат ответа СТРОГО такой (без markdown, без звёздочек, без вступлений):
ТЕМА: <название работы и вариант, как на листе>
<номер задания>
ДАНО:
<каждая величина с новой строки; единицы переведи в СИ; формулы в $...$>
НАЙТИ: <что найти>
РЕШЕНИЕ:
<формулы и вычисления по шагам, каждая строка отдельно; формулы в $...$; называй закон или формулу из учебника>
ОТВЕТ: <число с единицами; если есть варианты ответа — номер и текст варианта, например: 2) 40 мКл, 0,1 с>
Для теоретического вопроса без расчёта пропусти ДАНО и НАЙТИ: в РЕШЕНИЕ дай объяснение в 1–3 предложения с опорой на учебник, в ОТВЕТ — номер варианта, если он есть. Для заданий по языку в РЕШЕНИЕ покажи разбор по правилу, в ОТВЕТ — итоговый вариант.
Пример оформления (задание 4):
4
ДАНО:
$q = 0{,}04\cos 20\pi t$
НАЙТИ: $q_0$, $T$
РЕШЕНИЕ:
$q = q_0\cos\omega t \Rightarrow q_0 = 0{,}04\ \text{Кл} = 40\ \text{мКл}$, $\omega = 20\pi$ рад/с
$T = \dfrac{2\pi}{\omega} = \dfrac{2\pi}{20\pi} = 0{,}1$ с
ОТВЕТ: 2) 40 мКл, 0,1 с
Требования: считай аккуратно, единицы переводи в СИ, проверяй результат подстановкой и оценкой порядка величины. Сверяй с вариантами ответа, но НЕ подгоняй ответ под вариант, если вычисление устойчиво. Пиши только по формату.
Черновые ответы предыдущего прохода (могут быть неверны, проверь каждый и исправь при расхождении):
@@FAST@@
Распознанный текст заданий (может содержать ошибки, сверяйся с фото):
@@TXT@@
Фрагменты учебника для опоры:
@@CTX@@`;
const CHECK='Проверь только арифметику, единицы и перевод в СИ в готовом решении. Условия не пересказывай, решение не переписывай. Верни JSON {"fixes":[{"n":"номер задания","answer":"исправленный ОТВЕТ","why":"что было не так, до 12 слов"}]}. Если всё верно — {"fixes":[]}.';
/* ---------- кэш ---------- */
const cache=new Map();
function ckey(b,mode){const h=crypto.createHash('sha256').update(String(b.book)).update(mode).update('v4');for(const i of (b.images||[]).slice(0,4))h.update(String(i.data||''));return h.digest('hex')}
function cget(k){const v=cache.get(k);if(!v)return null;if(Date.now()-v.t>CACHE_H*36e5){cache.delete(k);return null}return v.r}
function cset(k,r){if(cache.size>300)cache.delete(cache.keys().next().value);cache.set(k,{t:Date.now(),r})}
const tcache=[];
const toks=s=>new Set(String(s||'').toLowerCase().replace(/[^\wа-яё0-9]+/gi,' ').split(' ').filter(w=>w.length>1));
function tfind(book,set){
if(set.size<8)return null;
const now=Date.now();let best=null,bs=0;
for(const e of tcache){
if(e.book!==book||now-e.t>CACHE_H*36e5)continue;
let inter=0;for(const w of set)if(e.set.has(w))inter++;
const j=inter/(set.size+e.set.size-inter);
if(j>bs){bs=j;best=e}
}
return bs>=0.92?best.r:null;
}
function tput(book,set,r){if(set.size<8)return;if(tcache.length>300)tcache.shift();tcache.push({book,set,r,t:Date.now()})}
/* ---------- очередь ---------- */
let running=0;const queue=[];
function slot(){if(running<MAX_PAR){running++;return Promise.resolve()}return new Promise((res,rej)=>{if(queue.length>=MAX_Q)return rej(new AppErr('Сервер занят. Повторите через минуту.',429));queue.push({res,rej})})}
function release(){running--;const n=queue.shift();if(n){running++;n.res()}}
/* ---------- пайплайн ---------- */
async function solve(b,stage,part){
const mode=b.mode==='full'?'full':'fast';
const uid=String(b.uid||'').slice(0,64);
const img=(b.images||[]).slice(0,4).map(i=>({inlineData:{mimeType:'image/jpeg',data:String(i.data||'').replace(/^data:[^,]+,/,'')}}));
if(!img.length)throw new AppErr('Добавьте фото задания',400);
const key=ckey(b,mode);
if(mode==='fast'){
stage('Считаю ответы');
const fp=FASTP.replace('@@BOOK@@',()=>BOOKS[b.book]);
const answer=await gem([...img,{text:fp}],{think:'off',temp:0.1,max:1200,ms:FAST_MS},Date.now()+FAST_MS+6000,part);
const r={answer,fast:true};cset(key,r);return r;
}
const dl=Date.now()+TOTAL_MS;
stage('Читаю фото');
let j={tasks:'',keywords:[]};
try{
const s1=await gem([...img,{text:OCR}],{json:true,think:'off',temp:0,max:900,ms:OCR_MS},Math.min(dl,Date.now()+OCR_MS+4000));
try{j=JSON.parse(s1)}catch{j={tasks:s1,keywords:[]}}
}catch(e){console.error('OCR step failed, continue:',String(e.message).slice(0,120))}
const tasks=typeof j.tasks==='string'?j.tasks:JSON.stringify(j.tasks||'');
const set=toks(tasks);
const th=tfind(b.book,set);
if(th){stage('Из кэша');if(part)part(th.answer);if(uid)refund(uid);cset(key,th);return th}
stage('Ищу правила в учебнике');
const ctx=pick(b.book,Array.isArray(j.keywords)?j.keywords:[]);
const hint=typeof b.fast_answer==='string'&&b.fast_answer.trim()?b.fast_answer.trim().slice(0,2000):'';
const prompt=PROMPT.replace('@@BOOK@@',()=>BOOKS[b.book]).replace('@@FAST@@',()=>hint||'(нет)').replace('@@TXT@@',()=>tasks||'(не распознан, читай с фото)').replace('@@CTX@@',()=>ctx||'(не найдено)');
stage('Решаю по шагам');
let answer=await gem([...img,{text:prompt}],{think:'low',temp:0.2,max:8192,ms:SOLVE_MS},dl,part);
if(VERIFY&&/ОТВЕТ/.test(answer)&&Date.now()+8000<dl){
stage('Проверяю вычисления');
try{
const v=await gem([{text:CHECK+'\n\nЗАДАНИЯ:\n'+(tasks||'(нет)')+'\n\nРЕШЕНИЕ:\n'+answer}],{json:true,think:'off',temp:0,max:900,ms:VERIFY_MS},Math.min(dl,Date.now()+VERIFY_MS+3000));
const f=JSON.parse(v).fixes;
if(Array.isArray(f)&&f.length)answer+='\n\nПРОВЕРКА:\n'+f.map(x=>x.n+' — '+x.answer+' ('+x.why+')').join('\n');
}catch(e){console.error('verify skipped:',String(e.message).slice(0,100))}
}
const r={tasks,answer};cset(key,r);tput(b.book,set,r);return r;
}
const jobs={};
function friendly(e){
if(e instanceof AppErr)return[e.message,e.code,''];
const dbg=String(e.dbg||e.message||'').slice(0,220);console.error('ERR',dbg);
if(/API key|API_KEY_INVALID|PERMISSION_DENIED/i.test(dbg))return['Ошибка настройки сервера (ключ API). Сообщите администратору.',500,dbg];
return[OVER,503,dbg];
}
function newJob(uid,fn){
const id=crypto.randomBytes(8).toString('hex'),j=jobs[id]={st:'run',stage:'В очереди',part:''};
(async()=>{
try{await slot()}catch(e){const[m,c]=friendly(e);j.st='err';j.m=m;j.c=c;return}
try{const r=await fn(x=>{j.stage=x},t=>{j.part=t});j.st='ok';j.r=r}
catch(e){const[m,c,d]=friendly(e);j.st='err';j.m=m;j.c=c;j.d=d;if(c>=500||c===429)refund(uid)}
finally{release()}
})();
setTimeout(()=>{delete jobs[id]},6e5);return id;
}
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
const out={key_set:!!KEY,chain:MODELS,tests:[],available:[],dead:Object.keys(dead),no_think:Object.keys(noThink),alt_think:Object.keys(altThink),queue:{running:running,waiting:queue.length},cache:{images:cache.size,texts:tcache.length},keys_file:KF,budget_ms:{fast:FAST_MS,ocr:OCR_MS,solve:SOLVE_MS,verify:VERIFY_MS,total:TOTAL_MS}};
for(const m of MODELS){const t0=Date.now();try{const x=await gem1(m,[{text:'Ответь одним словом: ок'}],{think:'off',temp:0,max:256},25000);out.tests.push({model:m,ok:true,ms:Date.now()-t0,reply:x.slice(0,30)})}catch(e){out.tests.push({model:m,ok:false,ms:Date.now()-t0,err:(e.status||'')+' '+String(e.message).slice(0,160)})}}
try{const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',{headers:{'x-goog-api-key':KEY||''}});const d=await r.json();out.available=(d.models||[]).filter(m=>(m.supportedGenerationMethods||[]).includes('generateContent')&&/flash|pro/.test(m.name)&&!/tts|image|live|audio|embed/.test(m.name)).map(m=>m.name.replace('models/',''))}catch(e){out.list_err=e.message}
return send(res,200,out)}
if(url.pathname==='/admin'){res.setHeader('content-type','text/html;charset=utf-8');res.setHeader('cache-control','no-store');return res.end(fs.readFileSync(path.join(__dirname,'admin.html')))}
if(req.method==='GET'&&url.pathname==='/api/job'){const j=jobs[url.searchParams.get('id')];if(!j)return send(res,200,{st:'none'});if(j.st==='ok')return send(res,200,{st:'ok',...j.r});if(j.st==='err')return send(res,200,{st:'err',error:j.m,code:j.c,dbg:j.d});return send(res,200,{st:'run',stage:j.stage,part:j.part})}
if(req.method==='POST'&&url.pathname==='/api/solve'){
const b=await body();
if(!BOOKS[b.book]||!b.uid)throw new AppErr('Выберите учебник',400);
if(!KEY)throw new AppErr('Сервер не настроен (нет ключа API).',500);
const uid=String(b.uid).slice(0,64),mode=b.mode==='full'?'full':'fast';
const k=ckey(b,mode),hit=cget(k);
if(hit){const id=crypto.randomBytes(8).toString('hex');jobs[id]={st:'ok',r:hit};setTimeout(()=>{delete jobs[id]},6e5);return send(res,200,{job:id,cached:true})}
access(uid,b.tok);
return send(res,200,{job:newJob(uid,(st,part)=>solve({...b,mode},st,part))});
}
if(url.pathname==='/'||url.pathname==='/index.html'){res.setHeader('content-type','text/html;charset=utf-8');res.setHeader('cache-control','no-cache');return res.end(fs.readFileSync(path.join(__dirname,'index.html')))}
res.statusCode=404;res.end('404');
}catch(e){const[m,c]=friendly(e);send(res,c,{error:m})}
}).listen(process.env.PORT||3000,()=>console.log('OK, models:',MODELS.join(', '),'| par:',MAX_PAR,'| fast:',FAST_MS,'| budget:',TOTAL_MS));
process.on('unhandledRejection',e=>console.error('unhandled',e&&e.message));
