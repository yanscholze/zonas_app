import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWrittenWorkout, readEditorSteps, saveEditorSteps, moveEditorStep } from '../shared/workout-editor.ts';
import { expandStages } from '../shared/activity-results.ts';

const mixed = [
  {kind:'simple',label:'Caminhada',seconds:30,zone:null,activity:'walk'},
  {kind:'repeat',label:'Série A',repetitions:2,effortMeters:400,effortZone:'Z4',recoverySeconds:45,recoveryZone:'Z1',recoveryActivity:'walk'},
  {kind:'simple',label:'Aquecimento',meters:1234,distanceUnit:'km',zone:'Z2'},
  {kind:'simple',label:'Desaquecimento',minutes:5,zone:'Z1'},
  {kind:'repeat',label:'Série B',repetitions:3,effortMinutes:2,effortZone:'Z3',recoveryMinutes:0,recoveryZone:null},
  {kind:'simple',label:'Aquecimento',meters:250,distanceUnit:'m',zone:null},
];

test('mixed stages, repeated labels, exact distance, free zones and zero recovery survive JSON save and reopen',()=>{
  const first=readEditorSteps(mixed);
  assert.equal(new Set(first.map(step=>step.id)).size,mixed.length);
  assert.equal(first[2].amount,1.234);
  const saved=saveEditorSteps(first,()=>undefined);
  const reopened=readEditorSteps(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(saveEditorSteps(reopened,()=>undefined),saved);
  assert.deepEqual(expandStages(saved),expandStages(mixed));
  assert.deepEqual(saved.map(step=>step.label),mixed.map(step=>step.label));
  assert.equal(saved[0].zone,null);assert.equal(saved[0].pace,undefined);
  assert.equal(saved[4].recoveryMinutes,0);
});

test('any stage can move across repeat groups without losing or mutating other stages',()=>{
  const original=readEditorSteps(mixed);
  const moved=moveEditorStep(original,original[3].id,0);
  assert.deepEqual(moved.map(step=>step.label),['Desaquecimento','Caminhada','Série A','Aquecimento','Série B','Aquecimento']);
  assert.deepEqual(original.map(step=>step.label),mixed.map(step=>step.label));
  const again=moveEditorStep(moved,original[1].id,5);
  const saved=saveEditorSteps(again,z=>z==='Z4'?'4:30–5:00/km':undefined);
  assert.deepEqual(saved.map(step=>step.label),['Desaquecimento','Caminhada','Aquecimento','Série B','Aquecimento','Série A']);
  assert.equal(saved[5].effortPace,'4:30–5:00/km');
  assert.equal(saved[5].effortMeters,400);assert.equal(saved[5].recoveryActivity,'walk');
  assert.deepEqual(saveEditorSteps(readEditorSteps(saved),()=>undefined).map(step=>step.label),saved.map(step=>step.label));
  for(const position of [-1,6,NaN,1.5])assert.strictEqual(moveEditorStep(original,original[0].id,position),original);
  assert.strictEqual(moveEditorStep(original,'missing',1),original);
});

test('single optional stage and empty editor do not introduce mandatory warmup or cooldown',()=>{
  assert.deepEqual(saveEditorSteps(readEditorSteps([]),()=>undefined),[]);
  assert.equal(saveEditorSteps(readEditorSteps([mixed[3]]),()=>undefined).length,1);
});

test('written Fartlek keeps a grouped effort and recovery between the surrounding stages', () => {
  const text = 'Aquecimento: 10 minutos em z2 + Fartlek: 6 × (1 min z4 + 2 min Z 2) + Desaquecimento: 5 min livre';
  assert.deepEqual(parseWrittenWorkout(text).blocks, [
    { kind: 'simple', amount: 10, unit: 'min', zone: 'Z2', label: 'Aquecimento' },
    { kind: 'repeat', label: 'Fartlek', repetitions: 6, effort: 1, effortUnit: 'min', effortZone: 'Z4',
      recovery: 2, recoveryUnit: 'min', recoveryZone: 'Z2' },
    { kind: 'simple', amount: 5, unit: 'min', zone: 'Livre', label: 'Desaquecimento' },
  ]);
});

test('written workouts handle timed and distance steps with canonical zone names', () => {
  const text = '40 min z2 + 5,5 km Z 3 + 20 min tEMPO   rUN 5Km + 400 m tempo run meia MARATONA + 6 x 1 km Z4 / 45s Z1';
  assert.deepEqual(parseWrittenWorkout(text).blocks, [
    { kind: 'simple', amount: 40, unit: 'min', zone: 'Z2', label: 'Parte principal' },
    { kind: 'simple', amount: 5.5, unit: 'km', zone: 'Z3', label: 'Parte principal' },
    { kind: 'simple', amount: 20, unit: 'min', zone: 'Tempo Run 5 km', label: 'Parte principal' },
    { kind: 'simple', amount: 400, unit: 'm', zone: 'Tempo Run Meia maratona', label: 'Parte principal' },
    { kind: 'repeat', repetitions: 6, effort: 1000, effortUnit: 'm', effortZone: 'Z4',
      recovery: 45, recoveryUnit: 's', recoveryZone: 'Z1' },
  ]);
});

test('malformed repetitions reject the conversion without yielding partial stages', () => {
  for (const text of [
    '10 min Z2 + 6 x (1 min Z4 + 2 min Z2',
    '6x1 min Z4',
    '6 x 1 min Z4 + 2 min Z2)',
    '6 x (1 min Z4 + 2 min Z2 + 1 min Z3)',
    '3,5 x 1 min Z4 / 2 min Z2',
  ]) {
    const result = parseWrittenWorkout(text);
    assert.deepEqual(result.blocks, [], text);
    assert.match(result.error, /Não reconheci a série/, text);
  }
});

test('reopening saved steps normalizes the intensity for selection and pace lookup', () => {
  const saved = saveEditorSteps(readEditorSteps([
    { kind: 'simple', minutes: 40, zone: ' z 2 ' },
    { kind: 'repeat', repetitions: 6, effortMinutes: 1, effortZone: 'tempo   run 10KM',
      recoveryMinutes: 2, recoveryZone: ' livre ' },
  ]), zone => ({ Z2: '8:00/km', 'Tempo Run 10 km': '6:00/km' })[zone]);
  assert.equal(saved[0].zone, 'Z2');
  assert.equal(saved[0].pace, '8:00/km');
  assert.equal(saved[1].effortZone, 'Tempo Run 10 km');
  assert.equal(saved[1].effortPace, '6:00/km');
  assert.equal(saved[1].recoveryZone, null);
});
