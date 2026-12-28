import type { Metrics, PlannedStage } from './activity-results.ts';
import {commonPaceRange,MIN_PACE_SAMPLE_COVERAGE,PACE_TOLERANCE_SECONDS,type PaceEvidence} from './pace-adherence.ts';
type Stage=PlannedStage & {metrics?:Metrics|null;paceEvidence?:PaceEvidence};
type PaceScore={score:number;weight:number;main:boolean;source:'samples'|'averages'};
const positive=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>0;
const needsPace=(stage:Stage)=>Boolean(stage.zone&&stage.zone.toLowerCase()!=='livre')||positive(stage.paceFastSeconds);
export const ACCURACY_TOLERANCE={timeSeconds:300,distanceMeters:100,paceSeconds:PACE_TOLERANCE_SECONDS};
/** A measured pace is either in the prescribed band (plus GPS margin) or outside. */
export function rangeAccuracy(actual:number,fast:number,slow:number):number{
 return positive(actual)&&actual>=Math.min(fast,slow)-PACE_TOLERANCE_SECONDS&&actual<=Math.max(fast,slow)+PACE_TOLERANCE_SECONDS?100:0;
}
function volumeAccuracy(actual:number,planned:number,tolerance:number):number{
 if(!Number.isFinite(actual)||actual<=0)return 0;
 const excess=Math.max(0,Math.abs(actual-planned)-tolerance);
 return Math.max(0,100-excess/Math.max(tolerance,planned*.1,1)*100);
}
const durationOf=(m:Metrics)=>positive(m.durationSeconds)?m.durationSeconds:m.movingSeconds;
const paceOf=(m:Metrics)=>{
 const duration=durationOf(m);
 return positive(m.paceSeconds)?m.paceSeconds:positive(duration)&&positive(m.distanceMeters)?duration*1000/m.distanceMeters:undefined;
};

function paceAssessment(metrics:Metrics,evidence:PaceEvidence|undefined,fast:number,slow:number):Pick<PaceScore,'score'|'source'>|null{
 const duration=durationOf(metrics);
 if(evidence&&positive(evidence.seconds)&&positive(duration)&&evidence.seconds>=duration*MIN_PACE_SAMPLE_COVERAGE){
  return {score:Math.max(0,Math.min(100,100*evidence.inTargetSeconds/evidence.seconds)),source:'samples'};
 }
 const pace=paceOf(metrics);
 return positive(pace)?{score:rangeAccuracy(pace,fast,slow),source:'averages'}:null;
}

export function calculateWorkoutAccuracy(stages:Stage[],summary:Metrics,fallback?:{plannedMinutes:number|null;plannedKm:number|null},workoutPaceEvidence?:PaceEvidence){
 const totalTime=stages.reduce((s,v)=>s+(v.seconds||0),0),totalDistance=stages.reduce((s,v)=>s+(v.meters||0),0);
 const weight=(s:Stage)=>s.seconds||s.metrics?.durationSeconds||(s.meters?(s.meters/1000*(s.paceSlowSeconds||300)):1);
 const totalWeight=stages.reduce((sum,s)=>sum+weight(s),0);
 const paceScores:PaceScore[]=[],volumeScores:Array<{score:number;weight:number}>=[];
 let totalVolume:number|null=null,timeError=0,distanceError=0,timeMeasured=0,distanceMeasured=0;
 let mappedWeight=0,missingPace=false;
 const mapped=stages.filter(s=>s.metrics&&(positive(durationOf(s.metrics))||positive(s.metrics.distanceMeters)||positive(paceOf(s.metrics))||positive(s.paceEvidence?.seconds)));
 for(const stage of mapped){
  const metrics=stage.metrics!,w=weight(stage);mappedWeight+=w;
  const duration=durationOf(metrics);
  if(positive(stage.meters)&&positive(metrics.distanceMeters)){distanceError+=Math.abs(metrics.distanceMeters-stage.meters);distanceMeasured++}
  else if(!positive(stage.meters)&&positive(stage.seconds)&&positive(duration)){timeError+=Math.abs(duration-stage.seconds);timeMeasured++}
  if(!needsPace(stage))continue;
  if(!positive(stage.paceFastSeconds)||!positive(stage.paceSlowSeconds)){missingPace=true;continue}
  const assessment=paceAssessment(metrics,stage.paceEvidence,stage.paceFastSeconds,stage.paceSlowSeconds);
  if(assessment)paceScores.push({...assessment,weight:w,main:stage.intensity==='active'});
  else missingPace=true;
 }
 const allTime=stages.length>0&&stages.every(s=>!positive(s.meters)&&positive(s.seconds));
 const allDistance=stages.length>0&&stages.every(s=>positive(s.meters));
 const summaryDuration=durationOf(summary);
 // Quando todas as etapas foram medidas, voltas adicionais ficam fora do volume prescrito.
 if(allTime&&timeMeasured<stages.length&&positive(summaryDuration))totalVolume=volumeAccuracy(summaryDuration,totalTime,ACCURACY_TOLERANCE.timeSeconds);
 else if(allDistance&&distanceMeasured<stages.length&&positive(summary.distanceMeters))totalVolume=volumeAccuracy(summary.distanceMeters,totalDistance,ACCURACY_TOLERANCE.distanceMeters);
 if(!mapped.length&&stages.length){
  const range=commonPaceRange(stages);
  const assessment=range&&paceAssessment(summary,workoutPaceEvidence,range.fast,range.slow);
  if(assessment)paceScores.push({...assessment,weight:1,main:true});
  else if(stages.some(needsPace))missingPace=true;
  if((allTime||allDistance)&&totalVolume!==null&&!missingPace)mappedWeight=totalWeight;
 }
 if(!stages.length&&fallback){
  if(positive(fallback.plannedMinutes)&&positive(summaryDuration))volumeScores.push({score:volumeAccuracy(summaryDuration,fallback.plannedMinutes*60,ACCURACY_TOLERANCE.timeSeconds),weight:1});
  if(positive(fallback.plannedKm)&&positive(summary.distanceMeters))volumeScores.push({score:volumeAccuracy(summary.distanceMeters,fallback.plannedKm*1000,ACCURACY_TOLERANCE.distanceMeters),weight:1});
 }
 const average=(rows:Array<{score:number;weight:number}>)=>{const weight=rows.reduce((s,v)=>s+v.weight,0);return weight?rows.reduce((s,v)=>s+v.score*v.weight,0)/weight:null};
 const stageTime=timeMeasured?volumeAccuracy(totalTime+timeError,totalTime,ACCURACY_TOLERANCE.timeSeconds):null;
 const stageDistance=distanceMeasured?volumeAccuracy(totalDistance+distanceError,totalDistance,ACCURACY_TOLERANCE.distanceMeters):null;
 const volumes=[totalVolume,stageTime,stageDistance,average(volumeScores)].filter((v):v is number=>v!==null);
 const mainScores=paceScores.filter(s=>s.main);
 const fromAverage=(score:PaceScore)=>score.source==='averages';
 const volume=volumes.length?Math.min(...volumes):null,overallPace=average(paceScores),mainPace=average(mainScores);
 const pace=overallPace===null?null:Math.min(overallPace,mainPace??overallPace);
 const coverage=totalWeight?Math.min(1,mappedWeight/totalWeight):1;
 // Uma média fora da faixa pode conter vários minutos dentro dela.
 const estimatedZero=(overallPace===0&&paceScores.some(fromAverage))||(mainPace===0&&mainScores.some(fromAverage));
 const measured=!missingPace&&!estimatedZero&&coverage>0&&(volume!==null||pace!==null);
 const correct=measured?Math.round((volume??100)*(pace??100)/100*coverage):0;
 const precision=!measured?'none':pace===null?'volume':paceScores.some(fromAverage)?'averages':'samples';
 const classification=!measured?(estimatedZero?'Ritmo médio fora da faixa':mapped.length||Object.values(summary).some(positive)?'Dados insuficientes para avaliar':'Concluído sem medição'):coverage<.995?'Avaliação parcial':correct>=80?'Dentro do planejado':correct>=60?'Parcialmente correto':'Fora do planejado';
 const details=[pace===null?null:`Ritmo ${Math.round(pace)}%`,volume===null?null:`volume ${Math.round(volume)}%`].filter(Boolean).join(' · ');
 const method=precision==='samples'?'Ritmo avaliado pelos pontos registrados':precision==='averages'?'Estimativa pelo ritmo médio disponível':'Volume do treino livre';
 const note=estimatedZero?'O ritmo médio ficou fora da faixa. Faltam amostras suficientes para calcular o tempo dentro dela.':!measured?'Não foi possível verificar as zonas ou os ritmos prescritos com os dados disponíveis.':`${method}. ${details}. Cobertura da prescrição de ${Math.round(coverage*100)}%. Margens de 5 min ou 100 m no volume e ±${PACE_TOLERANCE_SECONDS} s/km no ritmo.`;
 return {correct,wrong:measured?100-correct:0,classification,measured,precision,coverage:Math.round(coverage*100),volumeScore:volume,paceScore:pace,note};
}
