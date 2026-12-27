import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,writeFile,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {build} from 'esbuild';

const chrome='/usr/bin/google-chrome';
const available=await access(chrome).then(()=>true,()=>false);
test('browser verifies race reviews, manually launched workouts and workout replies',{skip:!available},async()=>{
 const source=await readFile('app/ZonasAppClient.tsx','utf8');
 const save=source.slice(source.indexOf('  const saveRaceRecord=async('),source.indexOf('\n  const saveIntegration=',source.indexOf('  const saveRaceRecord=async(')));
 const racePage=source.slice(source.indexOf('    {tab==="Mais"&&moreView==="races"'),source.indexOf('\n    {tab==="Hoje"&&showTraining'));
 const dir=await mkdtemp(join(tmpdir(),'zonas-races-chat-'));
 const script=`
 import {useState} from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
 import {api,describeError} from './app/api-client';import ZonasAppClient from './app/ZonasAppClient';import StudentRaceList from './app/StudentRaceList';import WorkoutChat from './app/WorkoutChat';import DevDashboard from './app/DevDashboard';
 import {daysUntilRace,nextUpcomingRace,saoPauloDate} from './shared/races';
 let raceDataOnServer=[],messages=[{id:'legacy',author_role:'coach',body:'Controle o ritmo no início.',created_at:1000}],calls=[],failRace=false,failMessage=false,duplicateAck=false,failCard=false,holdMessages=false,resolveOldMessages;
 let resolveOtherRaces,failRaceList=false;
 const athletes=['Aluno Teste','Outro Aluno'].map(name=>({name,initials:'AT',distance:'5 km',saved_plan:'5 km Bronze'}));
 const coach={authenticated:true,role:'coach',name:'Treinador Teste',email:'treinador@example.com',mustChangePassword:false};
 const avise=()=>{};
 window.fetch=async(path,options={})=>{
  calls.push({path,options});
  if(path==='/api/dev/overview')return Response.json({error:'database_unavailable'},{status:503});
  if(path==='/api/dev/coaches'){
   const {email,name}=coach;
   return options.method==='POST'?Response.json({visitando:{email,name,userId:'coach'}}):Response.json({coaches:[{id:'coach',email,name,alunos_ativos:2,status:'Ativo'}],visitando:null});
  }
  if(path==='/api/athletes')return Response.json({athletes});
  if(path.startsWith('/api/training-weeks?'))return Response.json({weeks:[],week:null});
  if(path==='/api/training-weeks'&&options.method==='POST')return Response.json({updatedAt:1000,providers:[{provider:'garmin',status:'sent',message:'Treino enviado'}]},{status:201});
  if(path==='/api/athlete-planning'&&options.method==='POST')return Response.json({saved:true});
  if(path.startsWith('/api/plan-template-overrides?'))return Response.json({override:null});
  if(path.startsWith('/api/athlete-pace-zones?'))return Response.json({zones:[],tempoRuns:[]});
  if(['/api/pain-reports','/api/performance-tests','/api/access-requests'].includes(path))return Response.json({});
  if(path.includes('workout-messages')){
   if(options.method==='POST'){
    if(failMessage)return Response.json({error:'database_unavailable'},{status:503});
    const body=JSON.parse(options.body);messages.push({id:'m'+messages.length,author_role:path.includes('/student/')?'student':'coach',body:body.message,created_at:2000+messages.length});
    if(duplicateAck)return Response.json({error:'duplicate_submission'},{status:409});
   }else if(holdMessages){holdMessages=false;return new Promise(resolve=>resolveOldMessages=()=>resolve(Response.json({messages:[]})))}
   return Response.json({messages:[...messages]});
  }
  if(path.includes('races-records')){
   if(options.method==='POST'){
    const body=JSON.parse(options.body);
    if(body.action==='review_race'){
     const race=raceDataOnServer.find(race=>race.id===body.id);
     if(!race)return Response.json({error:'race_not_found'},{status:404});
     Object.assign(race,{status:body.status,priority:body.priority});
     return Response.json({id:body.id,status:body.status,priority:body.priority});
    }
    if('athleteName' in body||failRace)return Response.json({error:'unexpected_field'},{status:400});
    raceDataOnServer.push({id:'race'+raceDataOnServer.length,athlete_name:'Aluno Teste',name:body.name,race_date:body.raceDate,distance:body.distance,city:body.city,goal:body.goal,status:'Aguardando análise'});
    return Response.json({id:raceDataOnServer.at(-1).id},{status:201});
   }
   const athlete=new URL(path,'https://zonasapp.test').searchParams.get('athlete');
   if(path==='/api/races-records'&&failRaceList)return Response.json({error:'database_unavailable'},{status:503});
   if(athlete==='Outro Aluno')return new Promise(resolve=>resolveOtherRaces=()=>resolve(Response.json({races:[{id:'other',name:'Corrida de março',race_date:'2099-03-20',distance:'5 km'}]})));
   if(athlete==='Aluno Teste'&&failCard){failCard=false;return Response.json({error:'database_unavailable'},{status:503})}
   return Response.json({races:[...raceDataOnServer],records:[]});
  }
  throw new Error('Unexpected route '+path);
 };
 function StudentRacePage(){
  const secureStudentMode=true,athleteName='Aluno Teste',tab='Mais';const [moreView,setMoreView]=useState('races');
  const [raceData,setRaceData]=useState({races:[],records:[]});
  const [raceForm,setRaceForm]=useState({name:'',raceDate:'',distance:'10 km',city:'',goal:''});
  const [recordForm,setRecordForm]=useState({distance:'10 km',resultTime:'',raceDate:'',eventName:''});
  const [raceState,setRaceState]=useState('');const nextRace=nextUpcomingRace(raceData.races,'2026-11-14');
  ${save}
  return <>${racePage}</>;
 }
 const root=createRoot(document.getElementById('app')),wait=()=>new Promise(resolve=>setTimeout(resolve,40));
 const check=(value,message)=>{if(!value)throw new Error(message)};
 const until=async(predicate)=>{for(let i=0;i<100;i++){if(predicate())return;await wait()}throw new Error('UI did not become ready')};
 const mount=element=>flushSync(()=>root.render(element));
 const click=async(element)=>{check(element,'missing action');flushSync(()=>element.click());await wait()};
 const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent===text);
 const set=async(element,value)=>{check(element,'missing input');Object.getOwnPropertyDescriptor(element.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(element,value);flushSync(()=>element.dispatchEvent(new Event('input',{bubbles:true})));await wait()};
 let stage='races';
 (async()=>{try{
  mount(<StudentRacePage/>);
  let fields=document.querySelectorAll('.race-record-form:not(.compact) input');
  await set(fields[0],'Prova de janeiro');await set(fields[1],'2099-01-10');
  await set(fields[2],'Curitiba');await set(fields[3],'Completar em 50 minutos');
  await click(button('Enviar prova ao treinador'));await until(()=>document.querySelectorAll('.student-race-list article').length===1);
  check(fields[0].value===''&&fields[1].value==='','form resets for another race');
  fields=document.querySelectorAll('.race-record-form:not(.compact) input');
  await set(fields[0],'Meia de fevereiro');await set(fields[1],'2099-02-14');
  await click(button('Enviar prova ao treinador'));await until(()=>document.querySelectorAll('.student-race-list article').length===2);
  check(document.querySelector('.student-race-list').textContent.includes('Prova de janeiro')&&document.querySelector('.student-race-list').textContent.includes('Meia de fevereiro'),'both races visible');
  check(document.querySelector('.race-record-head').textContent.includes('Prova de janeiro'),'next race remains nearest date');
  failRace=true;await set(fields[0],'Rascunho preservado');await set(fields[1],'2099-03-10');await click(button('Enviar prova ao treinador'));
  check(fields[0].value==='Rascunho preservado','failed race submit retains fields');failRace=false;
  stage='upcoming race cards in coach calendar';
  raceDataOnServer.push({id:'past',name:'Prova antiga',race_date:'2000-01-01',distance:'5 km'}, {id:'discarded',name:'Descartada',race_date:'2098-12-01',distance:'5 km',status:'Descartada'});
  raceDataOnServer.reverse();
  failCard=true;mount(<ZonasAppClient session={coach}/>);
  await click(button('Calendário'));
  await until(()=>button('Tentar novamente'));await click(button('Tentar novamente'));
  await until(()=>document.querySelector('.weekly-planner .upcoming-race-card h3'));
  const raceSection=document.querySelector('.weekly-planner > .upcoming-races');
  const weekGrid=document.querySelector('.weekly-planner > .week');
  check(raceSection.previousElementSibling.matches('.athlete-week-head'),'race section follows the student selector');
  check(raceSection.getBoundingClientRect().bottom<=weekGrid.getBoundingClientRect().top,'race section is above the workouts');
  const cards=[...raceSection.querySelectorAll('.upcoming-race-card')];
  check(cards.length===2,'one card per upcoming race excludes past and discarded entries');
  check(cards[0].querySelector('h3').textContent==='Prova de janeiro'&&cards[1].querySelector('h3').textContent==='Meia de fevereiro','cards are ordered by date');
  check(cards[0].textContent.includes('10/01/2099')&&cards[1].textContent.includes('14/02/2099'),'each card shows its own race date');
  check(['10 km','Curitiba','Completar em 50 minutos','Aguardando análise'].every(detail=>cards[0].textContent.includes(detail)),'card shows race summary');
  const today=saoPauloDate(new Date());
  check(cards.every(card=>card.querySelector('header b').textContent==='Em '+daysUntilRace(card.querySelector('time').dateTime,today)+' dias'),'each card shows its own countdown');
  check(calls.some(call=>call.path.includes('athlete=Aluno%20Teste')),'cards scoped to selected athlete');
  check(cards.every(card=>card.scrollWidth<=card.clientWidth+1),'race cards fit mobile viewport');
  stage='launch a manually structured week';
  const datePicker=document.querySelector('.week-navigator input[type=date]');
  await set(datePicker,'2099-01-07');
  await until(()=>document.querySelector('.weekly-planner > .week article header small')?.textContent==='QUA');
  check([...document.querySelectorAll('.weekly-planner > .week article header small')].map(day=>day.textContent).join(',')==='QUA,QUI,SEX,SÁB,DOM,SEG,TER','the selected Wednesday starts seven chronological days');
  await click(document.querySelector('.planner-actions .gold'));
  await click(button('Fartlek'));
  await click(document.querySelector('.workout-drawer footer .gold'));
  await click(button('Lançar semana →'));
  await until(()=>button('Liberar para o aluno →'));
  check(document.querySelector('.confirmacao-sistema').textContent.includes('montado manualmente'),'confirmation describes the manual workout');
  await click(button('Liberar para o aluno →'));
  const launch=calls.find(call=>call.path==='/api/training-weeks'&&call.options.method==='POST');
  const launchedWeek=JSON.parse(launch.options.body);
  check(launchedWeek.status==='Liberada'&&launchedWeek.weekStart==='2099-01-07'&&launchedWeek.sessions.QUA.steps[1].recoveryZone==='Z2','the Fartlek launches on the exact chosen date');
  await until(()=>button('Trancar semana'));
  stage='switch athlete and reload race cards';
  const selector=document.querySelector('.athlete-week-head select');
  flushSync(()=>{selector.value='Outro Aluno';selector.dispatchEvent(new Event('change',{bubbles:true}))});
  await until(()=>resolveOtherRaces);
  check(!document.querySelector('.weekly-planner .upcoming-race-card h3'),'prior student cards disappear while the new selection loads');
  resolveOtherRaces();
  await until(()=>document.querySelector('.weekly-planner .upcoming-race-card h3')?.textContent==='Corrida de março');
  check(document.querySelectorAll('.weekly-planner .upcoming-race-card h3').length===1,'only the new student race is displayed');
  stage='coach race list';
  failRaceList=true;
  await click(button('Provas'));
  await until(()=>document.querySelector('[role=alert]')?.textContent.includes('Não foi possível carregar as provas'));
  check(!document.body.textContent.includes('Nenhuma prova cadastrada'),'loading errors do not look like an empty list');
  failRaceList=false;
  await click(button('Tentar novamente'));
  const raceCard=name=>[...document.querySelectorAll('.race-cards article')].find(card=>card.querySelector('h3').textContent===name);
  await until(()=>raceCard('Prova de janeiro'));
  const selectPriority=raceCard('Prova de janeiro').querySelector('select');
  flushSync(()=>{selectPriority.value='Treino';selectPriority.dispatchEvent(new Event('change',{bubbles:true}))});
  await click(raceCard('Prova de janeiro').querySelector('.gold'));
  await until(()=>raceCard('Prova de janeiro').querySelector('.pill').textContent==='Aprovada');
  check(raceDataOnServer.find(race=>race.name==='Prova de janeiro').priority==='Treino','coach approval saves selected race priority');
  await click(button('Calendário'));
  raceDataOnServer.push({id:'newly-registered',athlete_name:'Aluno Teste',name:'Prova de abril',race_date:'2099-04-03',distance:'5 km',status:'Aguardando análise'});
  await click(button('Provas'));
  await until(()=>raceCard('Prova de abril'));
  check(calls.filter(call=>call.path==='/api/races-records'&&call.options.method!=='POST').every(call=>call.options.cache==='no-store'),'coach list requests fresh data');
  stage='workout chat';holdMessages=true;
  mount(<WorkoutChat key="student" executionId="execution-1" student initiallyOpen/>);
  await until(()=>resolveOldMessages&&document.querySelector('.workout-chat textarea'));
  await set(document.querySelector('textarea'),'Consegui controlar o início.');await click(button('Enviar mensagem'));
  await until(()=>document.querySelector('.workout-chat-messages .mine'));
  resolveOldMessages();await wait();
  check(document.querySelector('.workout-chat-messages').textContent.includes('Consegui controlar o início.'),'late GET cannot erase sent reply');
  check(document.querySelector('.workout-chat-messages').textContent.includes('Controle o ritmo no início.'),'original coach feedback retained');
  failMessage=true;await set(document.querySelector('textarea'),'Minha mensagem para tentar de novo');await click(button('Enviar mensagem'));
  await until(()=>document.querySelector('[role=alert]'));
  check(document.querySelector('textarea').value==='Minha mensagem para tentar de novo','failed send keeps draft');
  failMessage=false;duplicateAck=true;await click(button('Enviar mensagem'));await until(()=>document.querySelector('textarea').value==='');
  check(document.querySelector('.workout-chat-messages').textContent.includes('Minha mensagem para tentar de novo'),'duplicate acknowledgement reloads canonical history');duplicateAck=false;
  mount(<WorkoutChat key="coach" executionId="execution-1" initiallyOpen/>);await until(()=>document.querySelectorAll('.workout-chat-messages article').length===3);
  check(document.querySelector('.workout-chat-messages').textContent.includes('Consegui controlar o início.'),'coach sees student replies');
  const before=calls.length;mount(<WorkoutChat key="preview" executionId="execution-1" student enabled={false} initiallyOpen/>);await wait();
  check(!document.querySelector('.workout-chat form')&&document.body.textContent.includes('Entre na conta do aluno'),'preview does not send as student');check(calls.length===before,'preview makes no chat request');
  stage='maintenance opens a trainer when diagnostics fail';
  let visited;
  mount(<DevDashboard session={{...coach,role:'dev'}} onExit={target=>{visited=target}}/>);
  await until(()=>button('Entrar nesta área'));
  await click(button('Escolher treinador →'));
  check(!visited,'the shortcut waits for a selected trainer');
  await click(button('Entrar nesta área'));
  await until(()=>visited?.email===coach.email);
  document.getElementById('results').textContent=JSON.stringify({passed:true});
 }catch(error){document.getElementById('results').textContent=JSON.stringify({passed:false,stage,error:String(error)})}})();
 `;
 try{
  const compiled=await build({stdin:{contents:script,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic'});
  await writeFile(join(dir,'test.js'),compiled.outputFiles[0].text);
  await writeFile(join(dir,'globals.css'),await readFile('app/globals.css'));await writeFile(join(dir,'overrides.css'),await readFile('app/overrides.css'));
  await writeFile(join(dir,'index.html'),'<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="globals.css"><link rel="stylesheet" href="overrides.css"><div id="app"></div><pre id="results"></pre><script src="test.js"></script>');
  const result=spawnSync(chrome,['--headless','--no-sandbox','--disable-gpu','--no-first-run',`--user-data-dir=${join(dir,'profile')}`,'--window-size=390,844','--virtual-time-budget=20000','--dump-dom',`file://${join(dir,'index.html')}`],{encoding:'utf8',timeout:30000,maxBuffer:2*1024*1024});
  const match=result.stdout?.match(/<pre id="results">(.*?)<\/pre>/);assert.ok(match?.[1],`browser did not finish: ${result.error||result.stderr?.slice(-400)}`);
  const outcome=JSON.parse(match[1].replace(/&quot;/g,'"').replace(/&amp;/g,'&'));assert.equal(outcome.passed,true,`${outcome.stage}: ${outcome.error}`);
 }finally{await rm(dir,{recursive:true,force:true})}
});
