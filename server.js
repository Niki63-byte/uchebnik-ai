const http=require('http'),fs=require('fs'),path=require('path');
const KEY=process.env.GEMINI_API_KEY,MODEL=process.env.MODEL||'gemini-2.5-flash';
const TRIAL_H=+process.env.TRIAL_HOURS||48,DAILY=+process.env.DAILY_LIMIT||20;
const CODES=(process.env.ACCESS_CODES||'').split(',').map(s=>s.trim()).filter(Boolean);
const BOOKS={algebra:'Алгебра 11 класс (Арефьева)',geom:'Геометрия 11 класс (Латотин)',fizika:'Физика 11 класс (Жилко)',himiya:'Химия 11 класс (Мічко)',rus:'Русский язык 11 класс (Долбик)',bel:'Белорусский язык 11 класс (Валочка)'};
const chunks={};
for(const id in BOOKS){try{const t=fs.readFileSync(path.join(__dirname,id+'.txt'),'utf8');chunks[id]=t.match(/[\s\S]{1,1800}(\n|$)/g)||[]}catch{chunks[id]=[]}}
const UF=path.join(__dirname,'users.json');let users={};try{users=JSON.parse(fs.readFileSync(UF))}catch{}
const save=()=>fs.writeFile(UF,JSON.stringify(users),()=>{});
async function gem(parts,json){
  const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,{method:'POST',headers:{'content-type':'application/json','x-goog-api-key':KEY},body:JSON.stringify({contents:[{parts}],generationConfig:json?{responseMimeType:'application/json'}:{}})});
  const d=await r.json();if(!r.ok)throw new Error(d.error?.message||'Ошибка API');
  return(d.candidates?.[0]?.content?.parts||[]).map(p=>p.text||'').join('');
}
function access(uid,code){
  const now=Date.now(),day=new Date().toISOString().slice(0,10);
  const u=users[uid]=users[uid]||{start:now,day,n:0};
  if(code&&CODES.includes(code))u.paid=true;
  if(!u.paid&&now-u.start>TRIAL_H*36e5)return'Пробный период закончился. Введите код доступа.';
  if(u.day!==day){u.day=day;u.n=0}
  if(u.n>=DAILY)return'Дневной лимит исчерпан. Попробуйте завтра.';
  u.n++;save();return null;
}
function pick(book,kw){
  const k=(kw||[]).map(s=>String(s).toLowerCase()).filter(s=>s.length>2);
  return(chunks[book]||[]).map(c=>{const l=c.toLowerCase();return{c,s:k.reduce((a,w)=>a+(l.split(w).length-1),0)}}).sort((a,b)=>b.s-a.s).slice(0,4).filter(x=>x.s>0).map(x=>x.c).join('\n---\n');
}
async function solve(b){
  const img=(b.images||[]).slice(0,6).map(i=>({inlineData:{mimeType:i.mime,data:i.data}}));
  if(!img.length)throw new Error('Добавьте фото задания');
  const step1=await gem([...img,{text:'Перепиши все задания с фото дословно (формулы в LaTeX). Верни JSON {"tasks":"текст","keywords":["5-10 ключевых терминов/тем на русском для поиска в учебнике"]}'}],true);
  let j;try{j=JSON.parse(step1)}catch{j={tasks:step1,keywords:[]}}
  const ctx=pick(b.book,j.keywords);
  const prompt=`Ты школьный репетитор. Учебник: «${BOOKS[b.book]}» (Беларусь).\nЗадания:\n${j.tasks}\n\nФрагменты учебника:\n${ctx||'(не найдено)'}\n\nРеши каждое задание подробно по шагам. Перед решением кратко назови правило/формулу/теорему из учебника, которую применяешь (если есть во фрагментах — используй их формулировки). Формулы пиши в LaTeX: $...$ и $$...$$. В конце — ответ. Отвечай на русском.`;
  return{tasks:j.tasks,answer:await gem([{text:prompt}])};
}
const MIME={'.html':'text/html;charset=utf-8','.js':'text/javascript','.css':'text/css'};
http.createServer(async(req,res)=>{
  if(req.method==='GET'&&req.url==='/api/books'){res.setHeader('content-type','application/json');return res.end(JSON.stringify(BOOKS))}
  if(req.method==='POST'&&req.url==='/api/solve'){
    let s='';for await(const c of req)s+=c;res.setHeader('content-type','application/json');
    try{const b=JSON.parse(s);if(!KEY)throw new Error('Не задан GEMINI_API_KEY');if(!BOOKS[b.book]||!b.uid)throw new Error('Неверный запрос');
      const e=access(String(b.uid).slice(0,64),b.code);if(e){res.statusCode=402;return res.end(JSON.stringify({error:e}))}
      res.end(JSON.stringify(await solve(b)))}catch(e){res.statusCode=500;res.end(JSON.stringify({error:e.message}))}return}
  if(req.url!=='/'&&req.url!=='/index.html'){res.statusCode=404;return res.end('404')}const f=path.join(__dirname,'index.html');
  fs.readFile(f,(e,d)=>{if(e){res.statusCode=404;return res.end('404')}res.setHeader('content-type',MIME[path.extname(f)]||'application/octet-stream');res.end(d)});
}).listen(process.env.PORT||3000,()=>console.log('OK'));
