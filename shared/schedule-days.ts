export const WEEK_DAYS=['SEG','TER','QUA','QUI','SEX','SÁB','DOM'];
export function shiftIsoDate(date:string,days:number):string{
  const value=new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate()+days);
  return value.toISOString().slice(0,10);
}
export function weekDaysFrom(start:string):string[]{
  const first=(new Date(`${start}T12:00:00Z`).getUTCDay()+6)%7;
  return [...WEEK_DAYS.slice(first),...WEEK_DAYS.slice(0,first)];
}
export function orderTrainingDays(days:string[],start:string):string[]{
  const preferred=days.map(day=>day.trim().toUpperCase().replace(/^SAB$/,'SÁB'));
  return weekDaysFrom(start).filter(day=>preferred.includes(day));
}
export function scheduledDays(preferred:string[],sessions:Record<string,{removed?:boolean}>,days=WEEK_DAYS):string[]{
  return days.filter(day=>!sessions[day]?.removed&&(preferred.includes(day)||Boolean(sessions[day])));
}
export function relocateWorkout<T extends {removed?:boolean}>(sessions:Record<string,T>,origin:string,destination:string,removed:T):Record<string,T>{
  if(!WEEK_DAYS.includes(origin)||!WEEK_DAYS.includes(destination)||origin===destination||!sessions[origin]||sessions[origin].removed)return sessions;
  return {...sessions,[destination]:sessions[origin],[origin]:sessions[destination]&&!sessions[destination].removed?sessions[destination]:removed};
}
