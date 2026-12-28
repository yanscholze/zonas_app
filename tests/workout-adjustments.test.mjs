import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateWorkoutAccuracy,rangeAccuracy} from '../shared/workout-accuracy.ts';
import {relocateWorkout,scheduledDays,weekDaysFrom,orderTrainingDays} from '../shared/schedule-days.ts';
import {paceSegments,measuredPaceEvidence} from '../shared/pace-adherence.ts';
import {buildActivityResult} from '../shared/activity-results.ts';
const base={index:0,label:'Corrida',activity:'run',intensity:'active',zone:'Z2',seconds:1200,meters:null,paceFastSeconds:300,paceSlowSeconds:360};
test('all paces inside the prescribed band earn full credit without penalizing estimated distance',()=>{
 for(const pace of [300,320,360]){
  const metrics={durationSeconds:1200,distanceMeters:1200*1000/pace,paceSeconds:pace};
  assert.equal(calculateWorkoutAccuracy([{...base,metrics}],metrics,{plannedMinutes:20,plannedKm:5}).correct,100);
 }
 assert.equal(rangeAccuracy(320,360,300),100);
 assert.ok(rangeAccuracy(400,300,360)<100);
});
test('distance prescriptions do not penalize estimated time and missing data never earns a measured score',()=>{
 const stage={...base,zone:null,seconds:null,meters:5000,paceFastSeconds:null,paceSlowSeconds:null};
 assert.equal(calculateWorkoutAccuracy([stage],{durationSeconds:2000,distanceMeters:5000},{plannedMinutes:20,plannedKm:5}).correct,100);
 assert.equal(calculateWorkoutAccuracy([base],{}).measured,false);
 assert.equal(calculateWorkoutAccuracy([{...base,paceFastSeconds:null,paceSlowSeconds:null}],{durationSeconds:1200,distanceMeters:3000}).measured,false);
 assert.equal(calculateWorkoutAccuracy([{...base,zone:null,paceFastSeconds:null,paceSlowSeconds:null}],{durationSeconds:1200,distanceMeters:3000}).correct,100);
});
test('five minutes or one hundred metres of total volume deviation are allowed, but never excuse the wrong pace',()=>{
 const timed={...base,seconds:3600,metrics:{durationSeconds:3300,distanceMeters:10000,paceSeconds:330}};
 assert.equal(calculateWorkoutAccuracy([timed],timed.metrics).correct,100);
 const shortWarmup={...base,intensity:'warmup',seconds:600,metrics:{durationSeconds:300,paceSeconds:330}};
 const mainOnTime={...base,index:1,seconds:3000,metrics:{durationSeconds:3000,paceSeconds:330}};
 assert.equal(calculateWorkoutAccuracy([shortWarmup,mainOnTime],{durationSeconds:3300}).correct,100);
 const distance={...base,seconds:null,meters:10000,metrics:{durationSeconds:3267,distanceMeters:9900,paceSeconds:330}};
 assert.equal(calculateWorkoutAccuracy([distance],distance.metrics).correct,100);
 const outside=calculateWorkoutAccuracy([{...timed,metrics:{...timed.metrics,paceSeconds:400}}],timed.metrics);
 assert.equal(outside.classification,'Ritmo médio fora da faixa');
 assert.equal(outside.measured,false);
});
test('wrong main efforts cannot be compensated by exact volume or a long correct warmup',()=>{
 const warmup={...base,intensity:'warmup',seconds:1800,metrics:{durationSeconds:1800,paceSeconds:330}};
 const main={...base,index:1,seconds:120,paceFastSeconds:240,paceSlowSeconds:270,metrics:{durationSeconds:120,paceSeconds:330}};
 const unconfirmed=calculateWorkoutAccuracy([warmup,main],{durationSeconds:1920});
 assert.equal(unconfirmed.measured,false);
 const measuredMain={...main,paceEvidence:{seconds:120,inTargetSeconds:0,source:'samples'}};
 const measuredWarmup={...warmup,paceEvidence:{seconds:1800,inTargetSeconds:1800,source:'samples'}};
 const confirmed=calculateWorkoutAccuracy([measuredWarmup,measuredMain],{durationSeconds:1920});
 assert.equal(confirmed.wrong,100);
 assert.equal(confirmed.measured,true);
});
test('pace samples detect alternating outside-zone running even when the average is perfect',()=>{
 const raw={metricDescriptors:[{key:'sumDuration',metricsIndex:1},{key:'directSpeed',metricsIndex:0}],activityDetailMetrics:[{metrics:[1000/250,0]},{metrics:[1000/410,30]},{metrics:[1000/250,60]}]};
 const evidence=measuredPaceEvidence(paceSegments(raw),[{start:0,end:60}],300,360);
 assert.equal(evidence.seconds,60);assert.equal(evidence.inTargetSeconds,0);
 const s={...base,seconds:60,metrics:{durationSeconds:60,paceSeconds:330},paceEvidence:evidence};
 const score=calculateWorkoutAccuracy([s],{durationSeconds:60});
 assert.equal(score.correct,0);
 assert.equal(score.wrong,100);
 assert.equal(score.precision,'samples');
});
test('unmapped planned work and missing numeric zones cannot produce full credit',()=>{
 const first={...base,seconds:600,metrics:{durationSeconds:600,paceSeconds:330}};
 const missing={...base,index:1,seconds:600,metrics:null};
 const score=calculateWorkoutAccuracy([first,missing],{durationSeconds:1200});
 assert.equal(score.correct,50);assert.equal(score.coverage,50);
 assert.equal(calculateWorkoutAccuracy([{...base,paceFastSeconds:null,paceSlowSeconds:null}],{durationSeconds:1200,paceSeconds:330}).measured,false);
});
test('moving a preferred-day workout to any day survives saving and preserves the preference',()=>{
 const preferred=['TER','QUI'];const workout={title:'Leve'},other={title:'Longão'},removed={removed:true};
 const moved=relocateWorkout({TER:workout,QUI:other},'TER','DOM',removed);
 assert.deepEqual(scheduledDays(preferred,moved),['QUI','DOM']);
 assert.equal(moved.DOM,workout);assert.equal(moved.TER.removed,true);assert.deepEqual(preferred,['TER','QUI']);
 const swapped=relocateWorkout(moved,'DOM','QUI',removed);assert.equal(swapped.QUI,workout);assert.equal(swapped.DOM,other);
 assert.deepEqual(scheduledDays(preferred,JSON.parse(JSON.stringify(swapped))),['QUI','DOM']);
});

test('the training sequence follows the chosen start date across calendar weeks',()=>{
 const start='2026-12-30';
 const calendar=['QUA','QUI','SEX','SÁB','DOM','SEG','TER'];
 assert.deepEqual(weekDaysFrom(start),calendar);
 const preferred=orderTrainingDays(['dom','Sab','SEG','QUA'],start);
 assert.deepEqual(preferred,['QUA','SÁB','DOM','SEG']);
 assert.deepEqual(scheduledDays(preferred,{QUA:{removed:true},TER:{}},calendar),['SÁB','DOM','SEG','TER']);
});

test('a heart-rate sample alone does not become a fully covered pace or volume stage',()=>{
 const libre={...base,zone:null,paceFastSeconds:null,paceSlowSeconds:null,seconds:600};
 const onlyHeartRate={...libre,metrics:{averageHeartRate:140}};
 const timed={...libre,index:1,metrics:{durationSeconds:600}};
 assert.equal(calculateWorkoutAccuracy([onlyHeartRate,timed],{durationSeconds:1200}).correct,50);
});

test('a few out-of-zone GPS seconds do not overrule a 40-minute stage with its mean in Z2',()=>{
 const metrics={durationSeconds:2400,distanceMeters:5000};
 const stage={...base,seconds:2400,paceFastSeconds:460,paceSlowSeconds:500,metrics,
  paceEvidence:{seconds:12,inTargetSeconds:0,source:'samples'}};
 const score=calculateWorkoutAccuracy([stage],metrics);
 assert.equal(score.correct,100);
 assert.equal(score.precision,'averages');
 const outside=calculateWorkoutAccuracy([stage],{durationSeconds:2400,distanceMeters:4750});
 assert.equal(outside.correct,100,'the identified stage is used instead of the activity mean');
 const outsideStage={...stage,metrics:{durationSeconds:2400,distanceMeters:4750}};
 const outsideScore=calculateWorkoutAccuracy([outsideStage],outsideStage.metrics);
 assert.equal(outsideScore.classification,'Ritmo médio fora da faixa');
 assert.equal(outsideScore.wrong,0,'the mean alone cannot establish 100% outside');
});

test('unassigned extra time does not erase the score of completely measured prescribed stages',()=>{
 const metrics={durationSeconds:1200,distanceMeters:3500};
 const stage={...base,metrics,paceEvidence:{seconds:1200,inTargetSeconds:1080,source:'samples'}};
 const score=calculateWorkoutAccuracy([stage],{durationSeconds:2100,distanceMeters:5000});
 assert.equal(score.volumeScore,100);
 assert.equal(score.correct,90);
 assert.equal(score.wrong,10);
});

test('a constant pace target uses whole-workout Garmin samples without inventing stage laps',()=>{
 const plannedSteps=[{label:'Rodagem',seconds:600,zone:'Z2',target:{paceFastSeconds:300,paceSlowSeconds:360}}];
 const charts={metricDescriptors:[{key:'sumDuration',metricsIndex:1},{key:'directSpeed',metricsIndex:0}],
  activityDetailMetrics:Array.from({length:61},(_,index)=>({metrics:[1000/(index<48?330:700),index*10]}))};
 const result=buildActivityResult({provider:'Garmin',activityId:'test',startedAt:1,plannedSteps,workoutMatch:'date',
  raw:{duration:600,distance:1626,charts,splits:{lapDTOs:[{duration:330,distance:1000},{duration:270,distance:626}]}}});
 assert.ok(result.laps.every(lap=>lap.stageIndex===null));
 assert.equal(result.workoutPaceEvidence.inTargetSeconds,480);
 assert.equal(calculateWorkoutAccuracy(result.stages,result.summary).measured,false,'the mean by itself cannot determine the score');
 const score=calculateWorkoutAccuracy(result.stages,result.summary,undefined,result.workoutPaceEvidence);
 assert.equal(score.correct,80);
 assert.equal(score.precision,'samples');
});
