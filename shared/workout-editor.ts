/** The array is the execution order; labels never determine position. */
export const FREE_ZONE = "__free__";
export type Activity = "run" | "walk";
export type StepUnit = "s" | "min" | "m" | "km";
export type SimpleEditorStep = {
  id: string; kind: "simple"; label: string; amount: number; unit: StepUnit;
  zone: string; activity: Activity;
};
export type RepeatEditorStep = {
  id: string; kind: "repeat"; label: string; repetitions: number;
  effort: number; effortUnit: "s" | "min" | "m"; effortZone: string; effortActivity: Activity;
  recovery: number; recoveryUnit: "s" | "min"; recoveryZone: string; recoveryActivity: Activity;
};
export type EditorStep = SimpleEditorStep | RepeatEditorStep;
type ParsedWorkoutBlock =
  | Pick<SimpleEditorStep, "kind" | "amount" | "unit" | "zone" | "label">
  | (Pick<RepeatEditorStep, "kind" | "repetitions" | "effort" | "effortUnit" | "effortZone" | "recovery" | "recoveryUnit" | "recoveryZone"> & { label?: string });
type SavedStep = Record<string, unknown>;

const namedZones = new Map([
  ["livre", "Livre"],
  ["temporun5km", "Tempo Run 5 km"],
  ["temporun10km", "Tempo Run 10 km"],
  ["temporunmeiamaratona", "Tempo Run Meia maratona"],
  ["temporunmaratona", "Tempo Run Maratona"],
]);

function canonicalZone(value: string): string {
  const key = value.replace(/\s+/g, "").toLowerCase();
  if (/^z[1-5]$/.test(key)) return key.toUpperCase();
  return namedZones.get(key) ?? value.trim();
}

const zoneForEditor = (value: unknown, fallback: string) => {
  const zone = canonicalZone(String(value || fallback));
  return value === null || zone === "Livre" ? FREE_ZONE : zone;
};
const activity = (value: unknown): Activity => value === "walk" ? "walk" : "run";

function writtenUnit(value: string): StepUnit {
  const unit = value.toLowerCase();
  if (unit === "km") return "km";
  if (unit.startsWith("min")) return "min";
  return unit.startsWith("m") ? "m" : "s";
}

export function parseWrittenWorkout(value: string): { blocks: ParsedWorkoutBlock[]; error?: string } {
  const text = value.replace(/×/g, "x").replace(/(\d),(?=\d)/g, "$1.").replace(/\s+/g, " ").trim();
  if (!text) return { blocks: [], error: "Digite ou cole o treino antes de transformar." };

  const quantity = "(\\d+(?:\\.\\d+)?)";
  const timeUnit = "min(?:utos?)?|s(?:eg(?:undos?)?)?";
  const measure = `(${timeUnit}|km|m(?:etros?)?)`;
  const zone = "(Livre|Tempo\\s+Run\\s+(?:5\\s*km|10\\s*km|Meia\\s+maratona|Maratona)|Z\\s*[1-5])\\b";
  const effort = `${quantity}\\s*${measure}\\s*(?:em\\s*)?${zone}`;
  const recovery = `${quantity}\\s*(${timeUnit})\\s*(?:em\\s*)?${zone}`;
  const repeats = new RegExp(`(?:(Fartlek)\\b\\s*:?\\s*)?(?<![\\d.])(\\d+)\\s*x\\s*(\\()?\\s*${effort}\\s*(?:\\+|/|com\\b)\\s*${recovery}(\\s*\\))?`, "gi");
  const singles = new RegExp(`(?:(aquecimento|desaquecimento|corrida|depois)\\b\\s*:?\\s*)?${effort}`, "gi");
  const repeatError = "Não reconheci a série. Use um formato como 6 × (1 min Z4 + 2 min Z2).";
  const found: Array<{ index: number; block: ParsedWorkoutBlock }> = [];
  const spans: Array<{ start: number; end: number }> = [];

  for (const match of text.matchAll(repeats)) {
    const [, label, count, open, effortAmount, effortMeasure, effortZone, recoveryAmount, recoveryMeasure, recoveryZone, close] = match;
    const index = match.index ?? 0;
    const wrapped = !open && close && text.slice(0, index).trimEnd().endsWith("(");
    if ((!wrapped && Boolean(open) !== Boolean(close)) || Number(count) < 1 || Number(effortAmount) <= 0) {
      return { blocks: [], error: repeatError };
    }
    const effortUnit = writtenUnit(effortMeasure);
    spans.push({ start: index, end: index + match[0].length });
    found.push({ index, block: {
      kind: "repeat", ...(label ? { label: "Fartlek" } : {}), repetitions: Number(count),
      effort: Number(effortAmount) * (effortUnit === "km" ? 1000 : 1),
      effortUnit: effortUnit === "km" ? "m" : effortUnit,
      effortZone: canonicalZone(effortZone),
      recovery: Number(recoveryAmount),
      recoveryUnit: recoveryMeasure.toLowerCase().startsWith("min") ? "min" : "s",
      recoveryZone: canonicalZone(recoveryZone),
    } });
  }

  const insideRepeat = (index: number) => spans.some(({ start, end }) => index >= start && index < end);
  // A série não reconhecida não deve virar apenas um tiro e uma recuperação avulsos.
  for (const match of text.matchAll(/\b\d+(?:\.\d+)?\s*x(?![a-z])/gi)) {
    if (!insideRepeat(match.index ?? 0)) return { blocks: [], error: repeatError };
  }

  for (const match of text.matchAll(singles)) {
    const index = match.index ?? 0;
    if (insideRepeat(index)) continue;
    const [, prefix, amount, unit, intensity] = match;
    const label = prefix?.toLowerCase();
    found.push({ index, block: {
      kind: "simple", amount: Number(amount), unit: writtenUnit(unit), zone: canonicalZone(intensity),
      label: label === "desaquecimento" ? "Desaquecimento" : label === "aquecimento" ? "Aquecimento" : "Parte principal",
    } });
  }

  const blocks = found.sort((a, b) => a.index - b.index).map(item => item.block);
  return blocks.length ? { blocks } : {
    blocks: [], error: "Não reconheci as etapas. Use exemplos como: 30 min Z2, 5 km Z2 ou 20 min Tempo Run 5 km.",
  };
}

export function readEditorSteps(steps: SavedStep[]): EditorStep[] {
  return steps.map((step, index): EditorStep => {
    const id = `saved-${index}`;
    if (step.kind === "repeat") return {
      id, kind: "repeat", label: String(step.label || "Série principal"),
      repetitions: Number(step.repetitions) || 1,
      effort: Number(step.effortMeters ?? step.effortSeconds ?? step.effortMinutes) || 1,
      effortUnit: step.effortMeters != null ? "m" : step.effortSeconds != null ? "s" : "min",
      effortZone: zoneForEditor(step.effortZone, "Z4"), effortActivity: activity(step.effortActivity),
      recovery: Number(step.recoverySeconds ?? step.recoveryMinutes ?? 1),
      recoveryUnit: step.recoverySeconds != null ? "s" : "min",
      recoveryZone: zoneForEditor(step.recoveryZone, "Z1"), recoveryActivity: activity(step.recoveryActivity),
    };
    const meters = Number(step.meters ?? step.distanceMeters);
    const unit: StepUnit = meters > 0 ? step.distanceUnit === "km" ? "km" : "m" : step.seconds != null ? "s" : "min";
    return {
      id, kind: "simple", label: String(step.label || "Passo adicional"), unit,
      amount: meters > 0 ? unit === "km" ? meters / 1000 : meters : Number(step.seconds ?? step.minutes) || 10,
      zone: zoneForEditor(step.zone, "Z2"), activity: activity(step.activity),
    };
  });
}

export function moveEditorStep(steps: EditorStep[], id: string, position: number): EditorStep[] {
  const from = steps.findIndex(step => step.id === id);
  if (from < 0 || !Number.isInteger(position) || position < 0 || position >= steps.length || from === position) return steps;
  const next = [...steps];
  const [step] = next.splice(from, 1);
  next.splice(position, 0, step);
  return next;
}

export function saveEditorSteps(steps: EditorStep[], paceFor: (zone: string) => string | undefined): SavedStep[] {
  const zone = (value: string) => value === FREE_ZONE ? null : value;
  const pace = (value: string) => value === FREE_ZONE ? undefined : paceFor(value);
  return steps.map(step => step.kind === "repeat" ? {
    kind: "repeat", label: step.label, repetitions: step.repetitions,
    ...(step.effortUnit === "m" ? { effortMeters: step.effort } : step.effortUnit === "s" ? { effortSeconds: step.effort } : { effortMinutes: step.effort }),
    effortZone: zone(step.effortZone), effortActivity: step.effortActivity,
    ...(pace(step.effortZone) ? { effortPace: pace(step.effortZone) } : {}),
    ...(step.recoveryUnit === "s" ? { recoverySeconds: step.recovery } : { recoveryMinutes: step.recovery }),
    recoveryZone: zone(step.recoveryZone), recoveryActivity: step.recoveryActivity,
    ...(pace(step.recoveryZone) ? { recoveryPace: pace(step.recoveryZone) } : {}),
  } : {
    kind: "simple", label: step.label, activity: step.activity,
    ...(step.unit === "m" || step.unit === "km" ? { meters: Math.round(step.amount * (step.unit === "km" ? 1000 : 1)), distanceUnit: step.unit } : step.unit === "s" ? { seconds: step.amount } : { minutes: step.amount }),
    zone: zone(step.zone), ...(pace(step.zone) ? { pace: pace(step.zone) } : {}),
  });
}
