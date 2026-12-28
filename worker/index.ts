/** Cloudflare Worker entry point for the vinext-starter template. */
import { handleImageOptimization, DEFAULT_DEVICE_SIZES, DEFAULT_IMAGE_SIZES } from "vinext/server/image-optimization";
import handler from "vinext/server/app-router-entry";
import { treinoParaGarmin } from "./garmin-treino";
import { entrar as entrarNoGarmin, renovar as renovarGarmin, subirTreino as subirTreinoNoGarmin, agendarTreino as agendarTreinoNoGarmin, listarAtividades as listarAtividadesGarmin, lerAtividade as lerAtividadeGarmin, type Sessao as GarminSessao } from "./garmin-conexao";
import { effectivePaceZones, parsePaceZones, validPaceZone } from "../shared/training-zones";
import { calculateWorkoutAccuracy } from "../shared/workout-accuracy";
import { shiftIsoDate, weekDaysFrom } from "../shared/schedule-days";
import { expandStages, estimateWorkoutVolume, buildActivityResult, parseActivityResult, remoteWorkoutId, stepsFromGarminWorkout, object, type ActivityResult } from "../shared/activity-results";
import { calculateFiveMinuteTest } from "../shared/five-minute-test";
import {
  MIN_PASSWORD_LENGTH,
  accountByEmail,
  createAccount,
  constantTimeEquals,
  createSession,
  destroySession,
  destroySessionsForUser,
  ensureCoachAccount,
  ensureDevAccount,
  expiredSessionCookie,
  generateTemporaryPassword,
  hashPassword,
  identityFromRequest,
  isLockedOut,
  isValidDevLogin,
  isValidEmail,
  passwordProblem,
  readSessionToken,
  registerFailedAttempt,
  registerSuccessfulLogin,
  sessionCookie,
  setImpersonation,
  setPassword,
  verifyPassword,
} from "./auth";
import {
  PROVIDERS,
  toGarminWorkout,
  SUPPORTED_PROVIDER_LABELS,
  averagePaceSeconds,
  dateInSaoPaulo,
  normalizeActivity,
  providerById,
  weekStartOf,
  workoutDayOf,
  type ProviderDefinition,
  type ProviderId,
} from "./integrations";
import * as schema from "../db/schema";
import { trainingPlans, planWeekTemplates } from "../db/planilhas-de-fabrica";
import { createIndexesSql, createTableSql, tableColumns, tableSql } from "../db/sql";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  COACH_EMAIL?: string;
  DEV_LOGIN?: string;
  DEV_INITIAL_PASSWORD?: string;
  COACH_INITIAL_PASSWORD?: string;
  STRAVA_TOKEN_ENCRYPTION_KEY?: string;
  ZEPP_APP_ID?: string;
  ZEPP_APP_SECRET?: string;
  ZEPP_WEBHOOK_SECRET?: string;
  IMAGES: {
    input(stream: ReadableStream): {
      transform(options: Record<string, unknown>): {
        output(options: { format: string; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

interface ScheduledController {
  cron: string;
  scheduledTime: number;
}

/**
 * E-mail da conta do treinador, vindo de `COACH_EMAIL`. Não há endereço padrão:
 * um e-mail fixo no código, somado a uma senha inicial também fixa, seria uma
 * porta conhecida em toda instalação onde as variáveis fossem esquecidas.
 * Enquanto não estiver configurado, nenhuma conta de treinador é criada.
 */
const coachEmailOf = (env: Env) => env.COACH_EMAIL?.trim().toLowerCase() || null;
const JSON_BODY_LIMIT = 64 * 1024;
const TRAINING_BODY_LIMIT = 256 * 1024;
/* Comprovante de pagamento vai no corpo como imagem já reduzida no navegador.
   Nos 64 KB gerais só caberia uma foto ilegível: a base64 infla um terço, e
   sobrariam menos de 45 KB de JPEG. O teto do que é gravado continua menor que
   este, em `save_receipt`, e bem abaixo do limite de uma linha do D1. */
const FINANCIAL_BODY_LIMIT = 512 * 1024;
/* Importar a biblioteca inteira é um corpo grande por natureza: as dez de
   fábrica dão 619 KB com as 155 semanas e os 790 treinos dentro. O teto vale só
   para esta rota — as outras seguem no limite apertado, porque nenhuma delas tem
   motivo para receber tanto. */
const PLAN_IMPORT_BODY_LIMIT = 2 * 1024 * 1024;
const SECURITY_LOG_RETENTION_DAYS = 90;
const SECURITY_LOG_RETENTION_MS = SECURITY_LOG_RETENTION_DAYS * 86_400_000;

const allowedBodyKeys: Record<string, Set<string>> = {
  "/api/athletes": new Set(["name","initials","distance","phase","week","nextWorkout","status","phone","email","trainingDays","integration","action","reason","confirmName"]),
  "/api/plans": new Set(["action","planId","name","distance","weeks","frequency","level","goal","phases","plans"]),
  "/api/athlete-profile": new Set(["athleteName","phone","birthDate","objective","integration","trainingDays","noTargetRace"]),
  "/api/training-zone-defaults": new Set(["zones"]),
  "/api/athlete-planning": new Set(["athleteName","plan","phase","weekNumber","totalWeeks"]),
  "/api/performance-tests": new Set(["athleteName","testDate","testType","distanceKm","resultDistanceMeters","minutes","seconds","age","id","action","zones","tempoRuns","executionType","effortClassification","completionStatus","elapsedSeconds","coachNote"]),
  "/api/athlete-pace-zones": new Set(["athleteName","zones"]),
  "/api/training-weeks": new Set(["action","athleteName","weekStart","plan","phase","weekLabel","trainingDays","sessions","status","auditDifferences","expectedUpdatedAt"]),
  "/api/pain-reports": new Set(["athleteName","bodyArea","intensity","trainingImpact","note","action","id","weekStart","status","conduct"]),
  "/api/races-records": new Set(["kind","athleteName","name","raceDate","distance","city","goal","priority","resultTime","eventName","action","id","status"]),
  "/api/athlete-access": new Set(["athleteName","email","status"]),
  "/api/access-request": new Set(["name","phone","objective","distance","trainingDays","integration","invite"]),
  "/api/access-requests": new Set(["id","action"]),
  "/api/backups": new Set(["action","id","label"]),
  "/api/student/pain-reports": new Set(["bodyArea","intensity","trainingImpact","note"]),
  "/api/student/feedbacks": new Set(["feeling","note","weekStart","workoutDay"]),
  "/api/student/workout-executions": new Set(["weekStart","workoutDay","actualMinutes","actualKm","action","note"]),
  "/api/student/integration-preference": new Set(["integration"]),
  "/api/student/performance-tests": new Set(["id","minutes","seconds","distanceKm","resultDistanceMeters","effort","note","sourceFormat","sourceKm","executionType","effortClassification","completionStatus","elapsedSeconds","testDate"]),
  "/api/financial": new Set(["action","pixKey","pixName","defaultAmount","dueDay","athleteName","referenceMonth","amount","status","dueDate","classId","name","scope","className","athletes","image","note"]),
  "/api/feedbacks": new Set(["id","status"]),
  "/api/workout-messages": new Set(["executionId","message"]),
  "/api/student/workout-messages": new Set(["executionId","message"]),
  "/api/workout-executions": new Set(["id","action","coachNote"]),
  "/api/student/races-records": new Set(["kind","name","raceDate","distance","city","goal","priority","resultTime","eventName"]),
  "/api/plan-template-overrides": new Set(["plan","weekNumber","sessions"]),
  "/api/auth/login": new Set(["email","password"]),
  "/api/auth/register": new Set(["name","email","password"]),
  "/api/auth/password": new Set(["currentPassword","newPassword"]),
  "/api/accounts": new Set(["action","email","name","athleteName","password"]),
  "/api/integrations": new Set(["action","provider","athleteName","payload","weekStart","workoutDay"]),
  "/api/strava-settings": new Set(["clientId","clientSecret"]),
  "/api/integrations/strava/subscription": new Set(["action","id"]),
  "/api/dev/coaches": new Set(["action","email","name","password","role","athleteName"]),
  "/api/equipe": new Set(["action","email","name","password","role","athleteName"]),
  "/api/convite": new Set(["action","code","days","maxUses"]),
  "/api/dev/accounts": new Set(["action","email","role"]),
  /* `externalEmail`/`externalPassword` só existem no caminho "senha", em que o
     ATLETA entra com a conta dele. A senha atravessa esta porta e morre no
     handler: o que se guarda é o token. Esquecer de declará-las aqui fez o login
     do Garmin ser recusado na validação sem nunca sair do nosso servidor. */
  "/api/student/integrations": new Set(["action","provider","externalEmail","externalPassword"]),
};

function boundedText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * Dias de treino aceitos, sempre no mesmo vocabulário.
 *
 * Os dias são comparados como texto no calendário, na semana gravada e no
 * perfil. Havia quatro leituras diferentes do mesmo campo: umas aceitavam
 * qualquer texto, outra descartava em silêncio o que não estivesse em
 * maiúsculas. Guardar "Seg" onde o resto guarda "SEG" faz o dia nunca casar, e
 * o aluno acaba sem nenhum dia disponível.
 */
const DIAS_DA_SEMANA = ["SEG","TER","QUA","QUI","SEX","SÁB","DOM"];

function diasDeTreino(valor: unknown): string[] {
  if (!Array.isArray(valor)) return [];
  const normalizados = valor
    .map(dia => boundedText(dia, 12).toLocaleUpperCase("pt-BR"))
    .filter(dia => DIAS_DA_SEMANA.includes(dia));
  return [...new Set(normalizados)].slice(0, 7);
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Campos que podem exceder o teto geral de texto, por rota.
 *
 * O limite de 12 mil caracteres protege todo campo de texto do produto, e vale
 * a pena mantê-lo. O comprovante é a exceção legítima: chega como imagem em
 * base64, já reduzida no navegador, e tem validação própria em `save_receipt`
 * — precisa ser `data:image/` e caber em 420 mil caracteres.
 */
const longBodyFields: Record<string, Set<string>> = {
  "/api/financial": new Set(["image"]),
};

const LONG_FIELD_LIMIT = 420_000;

function validStructuredValue(value: unknown, depth = 0, longKeys?: Set<string>): boolean {
  if (depth > 8) return false;
  if (typeof value === "string") return value.length <= 12_000;
  if (value === null || typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.length <= 200 && value.every(item => validStructuredValue(item, depth + 1, longKeys));
  if (typeof value !== "object") return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.length <= 200 && entries.every(([key, item]) => {
    if (["__proto__","prototype","constructor"].includes(key)) return false;
    if (depth === 0 && longKeys?.has(key) && typeof item === "string") return item.length <= LONG_FIELD_LIMIT;
    return validStructuredValue(item, depth + 1, longKeys);
  });
}

/**
 * Recusa no envelope, registrada.
 *
 * Estas checagens rodam antes do handler, e por isso a falha não passava por
 * `applicationFailure`: a requisição era barrada na porta e não aparecia em
 * lugar nenhum do diagnóstico. Foi o que escondeu um cadastro de aluno que
 * vinha sendo recusado por campo desconhecido. Só rota, método e código são
 * gravados — nunca o corpo.
 */
async function recusaNaPorta(
  env: Env,
  request: Request,
  url: URL,
  codigo: string,
  status: number,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  try {
    /* Passa pelo registro único. Havia um INSERT próprio aqui, escrito à mão, e
       ele não ganhou os campos novos quando o log foi detalhado: as recusas na
       porta apareciam sem rota, sem mensagem e sem quem chamou, enquanto as
       falhas de dentro apareciam completas. A mesma gravação em dois lugares
       diverge na primeira mudança. */
    await recordApplicationError(env, request, `envelope ${url.pathname}`, codigo, status,
      new Error(`${codigo}: recusado na validação do envelope${Object.keys(extra).length ? ` · ${JSON.stringify(extra)}` : ""}`));
  } catch {
    // Registrar é importante, responder é mais: seguir mesmo sem o registro.
  }
  return Response.json({ error: codigo, ...extra }, { status });
}

async function validateApiEnvelope(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (["GET","HEAD","OPTIONS"].includes(request.method.toUpperCase())) return null;
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return await recusaNaPorta(env, request, url, "json_content_type_required", 415);
  }
  const limit = url.pathname.includes("training-weeks") ? TRAINING_BODY_LIMIT
    : url.pathname === "/api/plans" ? PLAN_IMPORT_BODY_LIMIT
    : url.pathname === "/api/financial" ? FINANCIAL_BODY_LIMIT
    : JSON_BODY_LIMIT;
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > limit) return await recusaNaPorta(env, request, url, "payload_too_large", 413, { maxBytes: limit });
  const raw = await request.clone().text();
  if (new TextEncoder().encode(raw).byteLength > limit) return await recusaNaPorta(env, request, url, "payload_too_large", 413, { maxBytes: limit });
  let input: unknown;
  try { input = JSON.parse(raw); }
  catch { return await recusaNaPorta(env, request, url, "invalid_json", 400); }
  if (!input || Array.isArray(input) || typeof input !== "object" || !validStructuredValue(input, 0, longBodyFields[url.pathname])) {
    return await recusaNaPorta(env, request, url, "invalid_payload", 400);
  }
  const allowed = allowedBodyKeys[url.pathname];
  if (allowed && Object.keys(input as Record<string, unknown>).some(key => !allowed.has(key))) {
    return await recusaNaPorta(env, request, url, "unexpected_field", 400);
  }
  return null;
}

/**
 * A identidade é resolvida uma única vez por requisição, no início de
 * `routeRequest`, e guardada aqui. As dezenas de chamadas espalhadas pelos
 * handlers continuam podendo ler o ator de forma síncrona, sem repetir a
 * consulta da sessão a cada uso.
 */
const resolvedIdentities = new WeakMap<Request, ApiIdentity | null>();

function normalizedAuthenticatedEmail(request: Request): string | null {
  return resolvedIdentities.get(request)?.email ?? null;
}

function isLocalDevelopmentHost(url: URL): boolean {
  return url.hostname === "terminal.local" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

function requireCoachApiAccess(request: Request): Response | null {
  const identity = resolvedIdentities.get(request) ?? null;
  if (!identity) {
    return Response.json({ error: "authentication_required" }, { status: 401 });
  }
  if (!isCoachLevel(identity)) {
    return Response.json({ error: "coach_access_required" }, { status: 403 });
  }
  return null;
}

/**
 * De quem é a carteira que esta requisição enxerga.
 *
 * Um treinador vê os próprios alunos. O proprietário também, porque é um
 * treinador — e vê a carteira de quem estiver visitando. A conta de manutenção
 * vê a carteira do treinador que estiver visitando e, sem visita nenhuma, vê
 * tudo: é o modo de diagnóstico. `null` significa "sem recorte".
 */
function carteiraDe(request: Request): string | null {
  const identity = resolvedIdentities.get(request) ?? null;
  if (identity?.role === "coach") return identity.email;
  /* O proprietário é treinador antes de ser proprietário: sem visita ele vê a
     própria carteira, não a de todo mundo. Ver tudo somado seria misturar os
     alunos da equipe com os dele, e não é isso que supervisão quer dizer —
     para olhar a carteira de alguém ele entra na área daquela pessoa. */
  if (identity?.role === "owner") return identity.visitandoEmail ?? identity.email;
  if (identity?.role === "dev") return identity.visitandoEmail ?? null;
  return null;
}

/**
 * Recorte SQL dos alunos de um treinador.
 *
 * O recorte é estrito. Um primeiro rascunho incluía também os alunos sem dono,
 * para não esconder os que existiam antes desta separação — mas com mais de um
 * treinador isso fazia os mesmos alunos aparecerem em todas as carteiras. Os
 * alunos antigos são atribuídos ao treinador principal uma única vez, por
 * `atribuiAlunosSemDono`, e a partir daí cada um vê só os seus.
 */
function recorteDeAlunos(carteira: string | null, coluna = "athletes.coach_email"): { clausula: string; valores: string[] } {
  if (!carteira) return { clausula: "", valores: [] };
  return { clausula: `${coluna} = ?`, valores: [carteira] };
}

/**
 * Recorte por carteira para as tabelas que guardam só o nome do aluno.
 *
 * `recorteDeAlunos` serve a consultas que já cruzam `athletes`. A maioria das
 * tabelas do treinador — relatos de dor, semanas, feedbacks, execuções, provas —
 * guarda apenas `athlete_name`, e cada handler teria de lembrar de cruzar por
 * conta própria. Sete deles não lembraram, e devolviam a base inteira: na área
 * de um treinador apareciam os alunos de todos.
 *
 * Devolver "1=1" quando não há carteira mantém a composição do WHERE igual nos
 * dois casos, para o handler não precisar de dois caminhos de SQL — foi essa
 * bifurcação que fez o recorte ser esquecido nos que erraram.
 */
function recorteDaCarteira(carteira: string | null, coluna = "athlete_name"): { clausula: string; valores: string[] } {
  if (!carteira) return { clausula: "1=1", valores: [] };
  return { clausula: `${coluna} IN (SELECT name FROM athletes WHERE coach_email = ?)`, valores: [carteira] };
}

/**
 * Recusa quando o aluno não é da carteira de quem pede.
 *
 * O par do `recorteDaCarteira`: aquele filtra o que se lê, este barra o que se
 * escreve. Ter só o primeiro deixaria o treinador gravar sobre o aluno de
 * outro — o recorte valeria para olhar e não para agir.
 */
async function foraDaCarteira(env: Env, request: Request, athleteName: string): Promise<Response | null> {
  const carteira = carteiraDe(request);
  if (!carteira) return null;
  const dono = await env.DB.prepare("SELECT coach_email FROM athletes WHERE name = ? LIMIT 1").bind(athleteName).first() as { coach_email?: string } | null;
  if (dono?.coach_email !== carteira) return Response.json({ error: "athlete_not_in_portfolio" }, { status: 403 });
  return null;
}

let bibliotecasSeparadas = false;

/**
 * Dá dono às planilhas e semeia a biblioteca do treinador principal.
 *
 * As planilhas nasceram globais: `custom_plans` e `plan_template_overrides` não
 * tinham dono, e as dez de fábrica eram constantes do cliente. Com a equipe,
 * cada treinador tem a própria biblioteca e um treinador novo começa sem
 * nenhuma — o que obriga a três coisas nesta ordem:
 *
 * 1. As planilhas e semanas que já existem passam a ser do treinador principal,
 *    porque foi ele quem as criou.
 * 2. Os índices únicos deixam de ser por nome e passam a ser por dono + nome.
 *    Sem isso, o segundo treinador a criar uma "Base Inverno" tomaria 409, e
 *    dois treinadores editando a semana 3 de planilhas homônimas gravariam na
 *    mesma linha — um apagando o treino do outro em silêncio.
 * 3. As dez de fábrica viram linhas do treinador principal. Elas eram o que ele
 *    já usava; virar dado é o que permite ao treinador novo não recebê-las.
 *
 * Roda uma vez por instância e é idempotente: só toca em linha sem dono e só
 * semeia planilha que ainda não existe.
 */
async function separaBibliotecasDePlanilhas(env: Env): Promise<void> {
  if (bibliotecasSeparadas) return;
  await ensureTables(env, schema.customPlans, schema.planTemplateOverrides);
  await ensureColumns(env, "custom_plans", { coach_email: "TEXT" });
  await ensureColumns(env, "plan_template_overrides", { coach_email: "TEXT" });

  const principal = coachEmailOf(env);
  if (!principal) return;

  await env.DB.batch([
    env.DB.prepare("UPDATE custom_plans SET coach_email = ? WHERE coach_email IS NULL").bind(principal),
    env.DB.prepare("UPDATE plan_template_overrides SET coach_email = ? WHERE coach_email IS NULL").bind(principal),
    env.DB.prepare("DROP INDEX IF EXISTS custom_plans_name_idx"),
    env.DB.prepare("DROP INDEX IF EXISTS plan_template_overrides_plan_week_idx"),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS custom_plans_coach_name_idx ON custom_plans (coach_email, name)"),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS plan_template_overrides_coach_plan_week_idx ON plan_template_overrides (coach_email, plan_name, week_number)"),
  ]);

  /* A pergunta certa é "já foi semeado?", não "tem alguma planilha?". A primeira
     versão perguntava a segunda, e como o passo acima acabara de dar dono às
     planilhas que o treinador já tinha criado, a contagem nunca era zero e as
     dez nunca chegavam. Perguntar pelas dez pelo nome também respeita quem
     apagar alguma depois: com pelo menos uma presente, não se semeia de novo e
     nada ressuscita. */
  const nomesDeFabrica = trainingPlans.map(plano => plano.name);
  const marcadores = nomesDeFabrica.map(() => "?").join(",");
  const jaSemeado = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM custom_plans WHERE coach_email = ? AND name IN (${marcadores})`,
  ).bind(principal, ...nomesDeFabrica).first() as { total?: number } | null;
  if (!Number(jaSemeado?.total ?? 0)) await semeiaPlanilhasDeFabrica(env, principal);
  bibliotecasSeparadas = true;
}

/**
 * Escreve as dez planilhas de fábrica na biblioteca de um treinador.
 *
 * Usada só na migração do treinador principal. Um treinador criado depois não
 * passa por aqui: ele começa com a biblioteca vazia, que foi o combinado.
 */
async function semeiaPlanilhasDeFabrica(env: Env, dono: string): Promise<void> {
  const agora = Date.now();
  const comandos = [];
  for (const plano of trainingPlans) {
    comandos.push(env.DB.prepare(
      `INSERT INTO custom_plans (id,name,distance,weeks,frequency,level,goal,phases,created_by,coach_email,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    ).bind(crypto.randomUUID(), plano.name, plano.distance, plano.weeks, plano.frequency, plano.level, plano.goal, JSON.stringify(plano.phases), dono, dono, agora));
    for (const [semana, sessoes] of Object.entries(planWeekTemplates[plano.name] ?? {})) {
      comandos.push(env.DB.prepare(
        `INSERT INTO plan_template_overrides (id,plan_name,week_number,sessions_json,updated_by,coach_email,updated_at)
         VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      ).bind(crypto.randomUUID(), plano.name, Number(semana), JSON.stringify(sessoes), dono, dono, agora));
    }
  }
  await env.DB.batch(comandos);
}

let alunosAtribuidos = false;

/**
 * Dá dono aos alunos cadastrados antes de existir separação por treinador.
 *
 * Roda uma vez por instância e só age sobre linhas sem dono, então repetir é
 * inofensivo e nenhum vínculo já definido é sobrescrito.
 */
async function atribuiAlunosSemDono(env: Env): Promise<void> {
  if (alunosAtribuidos) return;
  const principal = coachEmailOf(env);
  if (!principal) return;
  await env.DB.prepare("UPDATE athletes SET coach_email = ? WHERE coach_email IS NULL").bind(principal).run();
  alunosAtribuidos = true;
}

/** Só a conta de manutenção alcança o diagnóstico. */
function requireDevApiAccess(request: Request): Response | null {
  const identity = resolvedIdentities.get(request) ?? null;
  if (!identity) return Response.json({ error: "authentication_required" }, { status: 401 });
  if (identity.role !== "dev") return Response.json({ error: "dev_access_required" }, { status: 403 });
  return null;
}

/**
 * Anota um ato no log de segurança.
 *
 * A mesma inserção estava repetida em cada lugar que precisava deixar rastro,
 * cada uma com a rota escrita à mão — e uma delas ficou apontando para o
 * caminho antigo depois de um renome. Aqui é um lugar só.
 */
async function registraNaSeguranca(env: Env, request: Request, evento: string, detalhe: string, rota: string) {
  await ensureTables(env, schema.securityEvents);
  await env.DB.prepare(
    "INSERT INTO security_events (id, actor_email, event_type, route, details, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), normalizedAuthenticatedEmail(request) ?? "desconhecido", evento, rota, detalhe, Date.now()).run();
}

/**
 * A equipe é assunto do proprietário para cima.
 *
 * O proprietário cria e confere os treinadores dele; a manutenção alcança o
 * mesmo porque alcança tudo. Um treinador comum não passa daqui — quem pode
 * criar conta pode criar acesso, e isso não desce na hierarquia.
 */
function requireOwnerApiAccess(request: Request): Response | null {
  const identity = resolvedIdentities.get(request) ?? null;
  if (!identity) return Response.json({ error: "authentication_required" }, { status: 401 });
  if (identity.role !== "dev" && identity.role !== "owner") return Response.json({ error: "owner_access_required" }, { status: 403 });
  return null;
}

type ApiIdentity =
  | { role: "dev"; email: string; visitandoEmail?: string }
  | { role: "owner"; email: string; visitandoEmail?: string }
  | { role: "coach"; email: string }
  | { role: "student"; email: string; athleteName: string };

/** Manutenção e proprietário alcançam tudo o que o treinador alcança, e mais. */
function isCoachLevel(identity: ApiIdentity | null): boolean {
  return identity?.role === "coach" || identity?.role === "dev" || identity?.role === "owner";
}



const recoverableTables = ["athletes", "athlete_profiles", "athlete_planning", "performance_tests", "athlete_pace_zones", "training_weeks", "pain_reports", "training_feedbacks", "workout_executions", "workout_messages", "coach_pace_defaults", "athlete_races", "personal_records", "financial_settings", "student_payments"] as const;


/**
 * Garante que as tabelas existam, a partir do schema Drizzle.
 *
 * Antes cada uma destas instruções era uma constante SQL escrita à mão aqui,
 * paralela à declaração em `db/schema.ts`. As duas podiam divergir em silêncio
 * — e divergiam: `pain_reports` e `workout_executions` ganharam colunas no
 * schema que nunca chegaram ao SQL do Worker. Agora há uma fonte só.
 */
/**
 * Tabelas já conferidas nesta instância do Worker.
 *
 * O esquema não muda enquanto o processo vive, então conferir uma vez basta.
 * Sem esta memória, cada requisição repetiria um `PRAGMA table_info` por
 * tabela — trabalho inútil no caminho quente de toda chamada de API.
 */
const tabelasConferidas = new Set<string>();

/**
 * Garante o esquema inteiro, uma vez por instância.
 *
 * Cada handler vinha declarando as tabelas que toca. Funcionava porque o banco
 * de desenvolvimento já tinha tudo criado por outros caminhos — mas num banco
 * novo, o primeiro handler a consultar uma tabela que ele não declarou responde
 * 503. Foi o que aconteceu na estreia: `equipeApi` conta planilhas por
 * treinador e não declarava `custom_plans`, então o painel do dev abria e
 * falhava com "no such table: custom_plans".
 *
 * O problema não é o handler que esqueceu; é ter de lembrar. Isto roda uma vez
 * por instância e sai barato: `tabelasConferidas` corta a repetição, e o custo
 * é um lote de CREATE TABLE IF NOT EXISTS numa ida ao D1 — I/O, não CPU, o que
 * importa no limite de tempo de processador dos Workers.
 */
/* O predicado de tipo não serve aqui: `Parameters<typeof tableSql>[0]` é a
   união de todas as tabelas concretas, e o TypeScript não aceita estreitar para
   ela a partir de `unknown`. A conversão é segura porque o filtro é o marcador
   que o próprio Drizzle põe em cada tabela. */
const TODAS_AS_TABELAS = Object.values(schema).filter(
  valor => typeof valor === "object" && valor !== null && Symbol.for("drizzle:Name") in valor,
) as Array<Parameters<typeof tableSql>[0]>;

/* Assinatura do esquema: muda quando qualquer tabela, coluna ou índice muda.
   Sai do próprio SQL gerado, então não há lista à parte para alguém esquecer de
   atualizar — mudou o schema, muda a assinatura. */
let assinaturaDoEsquema = "";
function assinaturaDasTabelas(): string {
  if (assinaturaDoEsquema) return assinaturaDoEsquema;
  const sql = TODAS_AS_TABELAS.map(tabela => tableSql(tabela).join("")).sort().join("");
  let hash = 5381;
  for (let i = 0; i < sql.length; i += 1) hash = (hash * 33) ^ sql.charCodeAt(i);
  assinaturaDoEsquema = `${(hash >>> 0).toString(36)}-${TODAS_AS_TABELAS.length}`;
  return assinaturaDoEsquema;
}

let esquemaConferidoNestaInstancia = false;

async function garanteEsquema(env: Env): Promise<void> {
  if (esquemaConferidoNestaInstancia) return;

  /* Antes isto rodava o `ensureTables` inteiro em toda instância nova: 31
     PRAGMA table_info SEQUENCIAIS mais 33 lotes, cerca de 64 idas ao D1. Cada
     ida é rede, e no Workers instância nova acontece o tempo todo — era isso
     que fazia a primeira requisição de cada uma demorar.
     Agora uma consulta responde "o esquema já está na versão que este código
     espera?". Quando está, e é o caso quase sempre, o custo é essa consulta. */
  const assinatura = assinaturaDasTabelas();
  const [, gravado] = await env.DB.batch([
    // O SQL vem do schema, como o de toda tabela: uma fonte só.
    env.DB.prepare(createTableSql(schema.schemaState)),
    env.DB.prepare("SELECT signature FROM schema_state WHERE id = 1 LIMIT 1"),
  ]);
  const atual = (gravado?.results as Array<{ signature?: string }> | undefined)?.[0]?.signature;
  if (atual === assinatura) {
    /* A assinatura confere: o banco tem exatamente o que este código espera.
       Marcar tudo como conferido é o que faz os `ensureTables` espalhados pelos
       handlers virarem no-op — sem isto eles refazem o PRAGMA de cada tabela
       que tocam, e a economia se perde no primeiro handler que roda. */
    for (const tabela of TODAS_AS_TABELAS) tabelasConferidas.add(nomeDaTabela(tabela));
    await migrarInicioDaSemanaParaSegunda(env);
    await migrarIndiceUnicoDosConvites(env);
    esquemaConferidoNestaInstancia = true;
    return;
  }

  await ensureTables(env, ...TODAS_AS_TABELAS);
  await migrarInicioDaSemanaParaSegunda(env);
  await migrarIndiceUnicoDosConvites(env);
  await env.DB.prepare("INSERT INTO schema_state (id, signature) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET signature = excluded.signature")
    .bind(assinatura).run();
  esquemaConferidoNestaInstancia = true;
}

/**
 * Bancos antigos chegaram a criar `coach_invites_coach_idx` como UNIQUE.
 * Isso impedia gerar um segundo convite e até fazia o GET do link padrão
 * responder 503 quando o único link existente havia expirado. O índice atual
 * é propositalmente comum: um treinador pode manter histórico e vários links.
 */
async function migrarIndiceUnicoDosConvites(env: Env): Promise<void> {
  await ensureTables(env, schema.dataMigrations);
  const id = "coach-invites-coach-index-nonunique-v1";
  const aplicada = await env.DB.prepare("SELECT id FROM data_migrations WHERE id = ? LIMIT 1").bind(id).first();
  if (aplicada) return;
  await env.DB.batch([
    env.DB.prepare("DROP INDEX IF EXISTS coach_invites_coach_idx"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS coach_invites_coach_idx ON coach_invites (coach_email)"),
    env.DB.prepare("INSERT OR IGNORE INTO data_migrations (id, applied_at) VALUES (?, ?)").bind(id, Date.now()),
  ]);
}

/**
 * Converte as chaves semanais de domingo para segunda-feira e mantém
 * históricos, auditorias e integrações alinhados com a mesma semana.
 * A migração roda uma vez por banco e permanece segura entre instâncias do Worker.
 */
async function migrarInicioDaSemanaParaSegunda(env: Env): Promise<void> {
  await ensureTables(env, schema.dataMigrations);
  const id = "training-week-start-monday-v1";
  const aplicada = await env.DB.prepare("SELECT id FROM data_migrations WHERE id = ? LIMIT 1").bind(id).first();
  if (aplicada) return;
  const agora = Date.now();
  const deslocar = (tabela: string, coluna: string) => env.DB.prepare(
    `UPDATE OR IGNORE ${tabela} SET ${coluna} = date(${coluna}, '+1 day') WHERE strftime('%w', ${coluna}) = '0'`,
  );
  await env.DB.batch([
    deslocar("training_weeks", "week_start"),
    deslocar("training_week_audit", "week_start"),
    deslocar("training_week_publications", "week_start"),
    deslocar("workout_executions", "week_start"),
    deslocar("training_feedbacks", "week_start"),
    deslocar("external_activities", "matched_week_start"),
    deslocar("pain_reports", "linked_week_start"),
    env.DB.prepare("INSERT OR IGNORE INTO data_migrations (id, applied_at) VALUES (?, ?)").bind(id, agora),
  ]);
}

async function ensureTables(env: Env, ...tabelas: Array<Parameters<typeof tableSql>[0]>): Promise<void> {
  const pendentes = tabelas.filter(tabela => !tabelasConferidas.has(nomeDaTabela(tabela)));
  if (!pendentes.length) return;

  /* A ordem aqui importa e custou um 503 para ficar clara: criar tabela,
     completar as colunas e só então criar os índices. Antes o `tableSql` vinha
     inteiro num batch só, então um índice novo sobre uma coluna nova era criado
     antes de a coluna existir — e o batch inteiro falhava num banco que já vinha
     de uma versão anterior. */
  await env.DB.batch(pendentes.map(tabela => env.DB.prepare(createTableSql(tabela))));

  // Um banco criado por uma versão anterior não ganha colunas novas com
  // `CREATE TABLE IF NOT EXISTS`; este passo completa o que falta sem tocar
  // no que já está gravado.
  for (const tabela of pendentes) {
    await ensureColumns(env, nomeDaTabela(tabela), tableColumns(tabela));
    tabelasConferidas.add(nomeDaTabela(tabela));
  }

  const indices = pendentes.flatMap(tabela => createIndexesSql(tabela));
  if (indices.length) await env.DB.batch(indices.map(sql => env.DB.prepare(sql)));
}

function nomeDaTabela(tabela: Parameters<typeof tableSql>[0]): string {
  return tableSql(tabela)[0].match(/EXISTS (\w+)/)?.[1] ?? "";
}

async function ensureRecoverableData(env: Env) {
  await ensureTables(env, schema.athletes, schema.athleteProfiles, schema.athletePlanning, schema.performanceTests, schema.athletePaceZones, schema.trainingWeeks, schema.painReports, schema.trainingFeedbacks, schema.workoutExecutions, schema.workoutMessages, schema.coachPaceDefaults, schema.athleteRaces, schema.personalRecords, schema.financialSettings, schema.studentPayments, schema.dataBackups);
}

async function ensureTrafficProtection(env: Env) {
  await ensureTables(env, schema.requestRateLimits, schema.securityEvents);
}

/**
 * Rotas cuja gravação é um UPSERT sobre uma chave estável — salvar duas vezes o
 * mesmo conteúdo produz exatamente o mesmo estado final. Elas são idempotentes
 * por construção e não precisam da proteção contra reenvio.
 *
 * Aplicar a deduplicação aqui era ativamente prejudicial: o treinador que
 * conferia a ficha e clicava em salvar de novo recebia `409` e uma mensagem de
 * falha, embora os dados já estivessem gravados. A proteção continua valendo
 * para as rotas que criam registros novos a cada envio, que é onde um duplo
 * clique realmente duplicaria dados.
 */
const idempotentWriteRoutes = new Set([
  "/api/athlete-profile",
  "/api/athlete-planning",
  "/api/athlete-access",
  "/api/plan-template-overrides",
  "/api/training-weeks",
  "/api/student/integration-preference",
]);

async function preventDuplicateSubmission(request: Request, url: URL, env: Env, actorEmail: string): Promise<Response | null> {
  if (["GET","HEAD","OPTIONS"].includes(request.method.toUpperCase())) return null;
  if (idempotentWriteRoutes.has(url.pathname)) return null;
  const body = await request.clone().text();
  if (url.pathname === "/api/dev/coaches" || url.pathname === "/api/equipe") {
    const action = object(JSON.parse(body)).action;
    if (action === "visit" || action === "stop") return null;
  }
  await ensureTables(env, schema.requestDeduplication);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${request.method}|${url.pathname}|${body}`));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const id = `${actorEmail}|${hash}`;
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM request_deduplication WHERE expires_at <= ?").bind(now),
    env.DB.prepare("INSERT OR IGNORE INTO request_deduplication (id, request_token, actor_email, route, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, token, actorEmail, url.pathname, now + 30_000, now),
  ]);
  const reservation = await env.DB.prepare("SELECT request_token FROM request_deduplication WHERE id = ? LIMIT 1").bind(id).first() as { request_token?: string } | null;
  if (!reservation?.request_token) return null;
  if (reservation?.request_token === token) return null;
  return Response.json({ error: "duplicate_submission", message: "Esta ação já foi recebida e não será repetida." }, { status: 409 });
}

function trafficRule(url: URL, method: string) {
  if (url.pathname === "/api/backups" && method !== "GET") return { max: 10, windowMs: 10 * 60_000 };
  if (url.pathname === "/api/access-request" && method !== "GET") return { max: 6, windowMs: 10 * 60_000 };
  if (url.pathname === "/api/athlete-access" && method !== "GET") return { max: 30, windowMs: 60_000 };
  if (url.pathname.startsWith("/api/student/") && method !== "GET") return { max: 20, windowMs: 60_000 };
  if (method !== "GET") return { max: 60, windowMs: 60_000 };
  return { max: 120, windowMs: 60_000 };
}

/**
 * Freia tentativas de login e de cadastro por origem, antes de qualquer
 * identidade existir. Sem isso, `/api/auth/login` seria a única rota da
 * aplicação sem nenhum limite de tentativas.
 */
async function enforceAuthThrottle(request: Request, url: URL, env: Env): Promise<Response | null> {
  if (request.method.toUpperCase() !== "POST") return null;
  if (isLocalDevelopmentHost(url)) return null;
  await ensureTrafficProtection(env);
  const origin = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "desconhecido";
  const windowMs = 10 * 60_000;
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const id = `auth|${origin}|${url.pathname}|${windowStart}`;
  await env.DB.prepare(`INSERT INTO request_rate_limits (id, actor_email, route, method, window_start, request_count, updated_at)
    VALUES (?, ?, ?, 'POST', ?, 1, ?)
    ON CONFLICT(id) DO UPDATE SET request_count = request_count + 1, updated_at = excluded.updated_at`)
    .bind(id, `origem:${origin}`, url.pathname, windowStart, now).run();
  const row = await env.DB.prepare("SELECT request_count FROM request_rate_limits WHERE id = ? LIMIT 1").bind(id).first() as { request_count?: number } | null;
  if (Number(row?.request_count ?? 0) <= 20) return null;
  const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  await env.DB.prepare("INSERT INTO security_events (id, actor_email, event_type, route, details, created_at) VALUES (?, ?, 'Excesso de tentativas de acesso', ?, ?, ?)")
    .bind(crypto.randomUUID(), `origem:${origin}`, url.pathname, "POST bloqueado temporariamente", now).run();
  return Response.json({ error: "too_many_requests", retryAfter }, { status: 429, headers: { "retry-after": String(retryAfter) } });
}

async function enforceTrafficProtection(request: Request, url: URL, env: Env, actorEmail: string): Promise<Response | null> {
  if (isLocalDevelopmentHost(url)) return null;
  await ensureTrafficProtection(env);
  const method = request.method.toUpperCase();
  const rule = trafficRule(url, method);
  const now = Date.now();
  const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
  const id = `${actorEmail}|${method}|${url.pathname}|${windowStart}`;
  await env.DB.prepare(`INSERT INTO request_rate_limits (id, actor_email, route, method, window_start, request_count, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(id) DO UPDATE SET request_count=request_count+1, updated_at=excluded.updated_at`)
    .bind(id, actorEmail, url.pathname, method, windowStart, now).run();
  const row = await env.DB.prepare("SELECT request_count FROM request_rate_limits WHERE id = ? LIMIT 1").bind(id).first() as { request_count?: number } | null;
  if (Number(row?.request_count ?? 0) <= rule.max) return null;
  const retryAfter = Math.max(1, Math.ceil((windowStart + rule.windowMs - now) / 1000));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO security_events (id, actor_email, event_type, route, details, created_at) VALUES (?, ?, 'Limite de uso acionado', ?, ?, ?)").bind(crypto.randomUUID(), actorEmail, url.pathname, `${method} bloqueado temporariamente`, now),
    env.DB.prepare("DELETE FROM request_rate_limits WHERE window_start < ?").bind(now - 86_400_000),
  ]);
  return Response.json({ error: "too_many_requests", retryAfter }, { status: 429, headers: { "retry-after": String(retryAfter) } });
}

async function securityEventsApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureTrafficProtection(env);
  await env.DB.prepare("DELETE FROM security_events WHERE created_at < ?").bind(Date.now() - SECURITY_LOG_RETENTION_MS).run();
  const events = await env.DB.prepare("SELECT id, actor_email, event_type, route, details, created_at FROM security_events ORDER BY created_at DESC LIMIT 20").all();
  return Response.json({ events: events.results, retentionDays: SECURITY_LOG_RETENTION_DAYS });
}

/** Limites do que se grava por erro. Um log ilegível por tamanho não é log. */
const LIMITE_DA_MENSAGEM = 500;
const LIMITE_DA_PILHA = 4000;

async function recordApplicationError(env: Env, request: Request, area: string, errorCode: string, statusCode = 503, falha?: unknown): Promise<void> {
  try {
    await ensureTables(env, schema.applicationErrors);
    await ensureColumns(env, "application_errors", { route: "TEXT", message: "TEXT", stack: "TEXT", actor_role: "TEXT" });
    const now = Date.now();
    /* A exceção era descartada nos 29 `catch` que chamam este registro, e o log
       ficava com "algo falhou em planilhas-base" e mais nada. Agora vem junto a
       mensagem e a pilha, que são o que permite achar a linha. */
    const erro = falha instanceof Error ? falha : falha === undefined ? null : new Error(String(falha));
    const identidade = resolvedIdentities.get(request) ?? null;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM application_errors WHERE created_at < ?").bind(now - SECURITY_LOG_RETENTION_MS),
      env.DB.prepare("INSERT INTO application_errors (id, area, error_code, method, status_code, route, message, stack, actor_role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), area, errorCode, request.method.toUpperCase(), statusCode,
          new URL(request.url).pathname,
          erro ? `${erro.name}: ${erro.message}`.slice(0, LIMITE_DA_MENSAGEM) : null,
          erro?.stack ? erro.stack.slice(0, LIMITE_DA_PILHA) : null,
          identidade?.role ?? "anônimo", now),
    ]);
  } catch { /* Monitoring must never hide the original failure. */ }
}

async function applicationFailure(env: Env, request: Request, area: string, errorCode: string, falha?: unknown): Promise<Response> {
  await recordApplicationError(env, request, area, errorCode, 503, falha);
  return Response.json({ error: errorCode }, { status: 503 });
}

async function applicationErrorsApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureTables(env, schema.applicationErrors);
  await ensureColumns(env, "application_errors", { route: "TEXT", message: "TEXT", stack: "TEXT", actor_role: "TEXT" });
  const now = Date.now();
  await env.DB.prepare("DELETE FROM application_errors WHERE created_at < ?").bind(now - SECURITY_LOG_RETENTION_MS).run();
  const since = now - 86_400_000;
  const [recent, summary] = await Promise.all([
    env.DB.prepare("SELECT id, area, error_code, method, status_code, route, message, stack, actor_role, created_at FROM application_errors ORDER BY created_at DESC LIMIT 80").all(),
    env.DB.prepare("SELECT COUNT(*) AS total FROM application_errors WHERE created_at >= ?").bind(since).first() as Promise<{ total?: number } | null>,
  ]);
  return Response.json({ errors: recent.results, last24Hours: Number(summary?.total ?? 0), healthy: Number(summary?.total ?? 0) === 0, retentionDays: SECURITY_LOG_RETENTION_DAYS });
}

async function createDataSnapshot(env: Env, label: string, actor: string) {
  await ensureRecoverableData(env);
  const results = await Promise.all(recoverableTables.map(table => env.DB.prepare(`SELECT * FROM ${table}`).all()));
  const data = Object.fromEntries(recoverableTables.map((table, index) => [table, results[index].results]));
  const recordCount = results.reduce((sum, result) => sum + result.results.length, 0);
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  await env.DB.prepare("INSERT INTO data_backups (id, label, payload, record_count, created_by, created_at, restored_by, restored_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)")
    .bind(id, label, JSON.stringify(data), recordCount, actor, createdAt).run();
  return { id, label, recordCount, createdAt };
}

async function backupsApi(request: Request, env: Env): Promise<Response> {
  await ensureRecoverableData(env);
  const actor = normalizedAuthenticatedEmail(request) || "preview@zonasapp.local";
  if (request.method === "GET") {
    const downloadId = boundedText(new URL(request.url).searchParams.get("download"), 80);
    if (downloadId) {
      const backup = await env.DB.prepare("SELECT id, label, payload, created_at FROM data_backups WHERE id = ? LIMIT 1").bind(downloadId).first() as {id?:string;label?:string;payload?:string;created_at?:number}|null;
      if (!backup?.payload) return Response.json({ error: "backup_not_found" }, { status: 404 });
      return new Response(JSON.stringify({format:"zonasapp-backup-v1",label:backup.label,created_at:backup.created_at,data:JSON.parse(backup.payload)},null,2),{headers:{"content-type":"application/json; charset=utf-8","content-disposition":`attachment; filename="zonasapp-backup-${new Date(Number(backup.created_at)).toISOString().slice(0,10)}.json"`,"cache-control":"no-store"}});
    }
    const backups = await env.DB.prepare("SELECT id, label, record_count, created_by, created_at, restored_by, restored_at FROM data_backups ORDER BY created_at DESC LIMIT 20").all();
    return Response.json({ backups: backups.results });
  }
  if (request.method === "POST") {
    const input = await request.json().catch(() => ({})) as Record<string, unknown>;
    if (input.action !== "restore") {
      const label = boundedText(input.label ?? "Backup manual", 80) || "Backup manual";
      return Response.json(await createDataSnapshot(env, label, actor), { status: 201 });
    }
    const id = boundedText(input.id, 80);
    if (!id) return Response.json({ error: "backup_required" }, { status: 400 });
    const backup = await env.DB.prepare("SELECT payload FROM data_backups WHERE id = ? LIMIT 1").bind(id).first() as { payload?: string } | null;
    if (!backup?.payload) return Response.json({ error: "backup_not_found" }, { status: 404 });
    await createDataSnapshot(env, "Automático antes da restauração", actor);
    const data = JSON.parse(backup.payload) as Record<string, Array<Record<string, unknown>>>;
    const statements: D1PreparedStatement[] = [];
    for (const table of recoverableTables) {
      statements.push(env.DB.prepare(`DELETE FROM ${table}`));
      for (const row of Array.isArray(data[table]) ? data[table] : []) {
        const columns = Object.keys(row);
        if (!columns.length) continue;
        statements.push(env.DB.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).bind(...columns.map(column => row[column])));
      }
    }
    statements.push(env.DB.prepare("UPDATE data_backups SET restored_by = ?, restored_at = ? WHERE id = ?").bind(actor, Date.now(), id));
    await env.DB.batch(statements);
    return Response.json({ restored: true, id });
  }
  return new Response("Method not allowed", { status: 405 });
}

async function ensureAthleteAccess(env: Env) {
  await ensureTables(env, schema.athleteAccess, schema.accessAuditLog);
}

/**
 * Traduz a sessão em cookie para o formato de identidade usado pelos handlers.
 * Um aluno só é aceito se a conta continuar vinculada a um `athlete_access`
 * ativo, para que bloquear o acesso pelo painel encerre o uso de imediato.
 */
async function resolveApiIdentity(request: Request, env: Env): Promise<ApiIdentity | null> {
  const session = await identityFromRequest(env.DB, request);
  if (!session) return null;
  if (session.role === "dev") return { role: "dev", email: session.email, visitandoEmail: session.visitando?.email };
  if (session.role === "owner") return { role: "owner", email: session.email, visitandoEmail: session.visitando?.email };
  if (session.role === "coach") return { role: "coach", email: session.email };
  /* Conta criada e atleta ainda não vinculado: não é identidade de aluno, e as
     rotas de /api/student/* devem recusá-la. Ela só serve para pedir acesso, e
     esse pedido resolve a sessão por conta própria, sem passar por aqui. */
  if (session.role === "pendente") return null;
  await ensureAthleteAccess(env);
  const row = await env.DB.prepare(
    "SELECT athlete_name FROM athlete_access WHERE athlete_name = ? AND status = 'Ativo' LIMIT 1",
  ).bind(session.athleteName).first() as { athlete_name?: string } | null;
  return row?.athlete_name ? { role: "student", email: session.email, athleteName: row.athlete_name } : null;
}

async function sessionApi(request: Request, env: Env): Promise<Response> {
  const session = await identityFromRequest(env.DB, request);
  if (!session) return Response.json({ error: "authentication_required" }, { status: 401 });
  if (session.role === "student") {
    await ensureAthleteAccess(env);
    const row = await env.DB.prepare(
      "SELECT status FROM athlete_access WHERE athlete_name = ? LIMIT 1",
    ).bind(session.athleteName).first() as { status?: string } | null;
    if (row?.status !== "Ativo") return Response.json({ error: "access_not_active" }, { status: 403 });
  }
  return Response.json({ authenticated: true, ...session });
}

/* -------------------------------------------------------------------------- */
/* Autenticação própria                                                        */
/* -------------------------------------------------------------------------- */

function isSecureRequest(url: URL): boolean {
  return url.protocol === "https:";
}

/** Falhas de login não dizem se foi o e-mail ou a senha que não bateu. */
const invalidCredentials = () => Response.json({ error: "invalid_credentials" }, { status: 401 });

async function authLoginApi(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  // A conta de manutenção entra por um identificador curto, não por e-mail.
  const email = boundedText(input.email, 254).toLowerCase();
  const password = typeof input.password === "string" ? input.password : "";
  if (!email || !password) return invalidCredentials();

  const account = await accountByEmail(env.DB, email);
  if (!account) {
    // Gasta um tempo parecido com o de uma verificação real para que a
    // ausência da conta não seja detectável pela latência da resposta.
    await hashPassword(password);
    return invalidCredentials();
  }
  if (isLockedOut(account)) {
    return Response.json({ error: "account_temporarily_locked" }, { status: 429 });
  }
  if (account.status === "Bloqueado") {
    return Response.json({ error: "account_blocked" }, { status: 403 });
  }
  if (!await verifyPassword(password, account)) {
    await registerFailedAttempt(env.DB, account);
    return invalidCredentials();
  }

  await registerSuccessfulLogin(env.DB, account);
  const token = await createSession(env.DB, account);
  return Response.json(
    {
      authenticated: true,
      role: account.role,
      email: account.email,
      name: account.name,
      athleteName: account.athlete_name,
      mustChangePassword: Number(account.must_change_password) === 1,
    },
    { headers: { "set-cookie": sessionCookie(token, isSecureRequest(url)) } },
  );
}

async function authLogoutApi(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = readSessionToken(request);
  if (token) await destroySession(env.DB, token);
  return Response.json({ signedOut: true }, { headers: { "set-cookie": expiredSessionCookie(isSecureRequest(url)) } });
}

/**
 * Autocadastro do atleta: cria a conta já com senha, mas sem vínculo a um
 * aluno. Ela só vira acesso de verdade quando o treinador aprova a solicitação,
 * que é o momento em que `athlete_name` e `athlete_access` são preenchidos.
 */
async function authRegisterApi(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const email = boundedText(input.email, 254).toLowerCase();
  const name = boundedText(input.name, 120);
  const password = typeof input.password === "string" ? input.password : "";
  if (!isValidEmail(email)) return Response.json({ error: "invalid_email" }, { status: 400 });
  if (name.length < 3) return Response.json({ error: "name_too_short" }, { status: 400 });
  const problem = passwordProblem(password);
  if (problem) return Response.json({ error: problem, minLength: MIN_PASSWORD_LENGTH }, { status: 400 });

  const existing = await accountByEmail(env.DB, email);
  if (existing) return Response.json({ error: "email_already_registered" }, { status: 409 });

  await createAccount(env.DB, { email, name, role: "student", password, status: "Aguardando aprovação" });
  const account = await accountByEmail(env.DB, email);
  if (!account) return Response.json({ error: "registration_failed" }, { status: 503 });
  const token = await createSession(env.DB, account);
  return Response.json(
    { registered: true, email, name },
    { status: 201, headers: { "set-cookie": sessionCookie(token, isSecureRequest(url)) } },
  );
}

async function authPasswordApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const session = await identityFromRequest(env.DB, request);
  if (!session) return Response.json({ error: "authentication_required" }, { status: 401 });
  const input = await request.json() as Record<string, unknown>;
  const currentPassword = typeof input.currentPassword === "string" ? input.currentPassword : "";
  const newPassword = typeof input.newPassword === "string" ? input.newPassword : "";
  const problem = passwordProblem(newPassword);
  if (problem) return Response.json({ error: problem, minLength: MIN_PASSWORD_LENGTH }, { status: 400 });

  const account = await accountByEmail(env.DB, session.email);
  if (!account || !await verifyPassword(currentPassword, account)) return invalidCredentials();

  await setPassword(env.DB, account.id, newPassword, false);
  // Trocar a senha derruba as outras sessões; a atual continua válida.
  const token = readSessionToken(request);
  await destroySessionsForUser(env.DB, account.id);
  const refreshed = await accountByEmail(env.DB, session.email);
  if (!refreshed) return Response.json({ error: "password_change_failed" }, { status: 503 });
  const newToken = await createSession(env.DB, refreshed);
  void token;
  return Response.json(
    { passwordChanged: true },
    { headers: { "set-cookie": sessionCookie(newToken, isSecureRequest(new URL(request.url))) } },
  );
}

/** Contas de aluno vistas e administradas pelo treinador. */
/**
 * Contas de acesso vistas pelo treinador.
 *
 * A consulta não tinha recorte nenhum: cada treinador via todas as contas do
 * sistema — as de manutenção, as dos outros treinadores e os alunos de todas as
 * carteiras. E `reset_password` não conferia o papel do alvo, então bastava
 * pedir por outro e-mail para redefinir a senha de uma conta de manutenção.
 *
 * A cadeia é dev acima de treinador, treinador acima de aluno: aqui o
 * treinador alcança apenas os alunos da própria carteira, nunca um par nem
 * quem está acima dele.
 */
/**
 * Recusa quando o alvo não é um aluno da carteira de quem está pedindo.
 *
 * Sem esta checagem bastava trocar o e-mail no corpo da requisição para agir
 * sobre a conta de outro treinador ou sobre a manutenção — inclusive para
 * redefinir a senha dela.
 */
async function foraDaCarteiraDoTreinador(
  env: Env,
  conta: { role?: string; athlete_name?: string | null },
  carteira: string | null,
): Promise<Response | null> {
  if (conta.role !== "student") return Response.json({ error: "student_accounts_only" }, { status: 403 });
  if (!carteira) return null;
  const dono = await env.DB.prepare("SELECT coach_email FROM athletes WHERE name = ? LIMIT 1").bind(conta.athlete_name ?? "").first() as { coach_email?: string } | null;
  if (dono?.coach_email !== carteira) return Response.json({ error: "athlete_not_in_portfolio" }, { status: 403 });
  return null;
}

/**
 * Cria a conta de acesso de um aluno, com o vínculo que a torna utilizável.
 *
 * Uma conta de aluno é três coisas, não uma: a linha em `user_accounts`, o
 * `athlete_name` que a liga ao atleta, e o `athlete_access` ativo. Sem o nome,
 * `identityFromRequest` devolve null e a pessoa fica presa numa sessão que não
 * resolve; sem o acesso, ela é recusada na porta com a senha certa.
 *
 * Existia só dentro do cadastro do treinador. Quando o painel de manutenção
 * passou a criar contas de qualquer papel, copiar essas três linhas para lá
 * daria duas maneiras de criar aluno — e é assim que uma delas fica para trás
 * na primeira mudança.
 */
async function criaContaDeAluno(
  env: Env,
  request: Request,
  dados: { email: string; name: string; athleteName: string; senha: string },
): Promise<Response | null> {
  const problema = passwordProblem(dados.senha);
  if (problema) return Response.json({ error: problema, minLength: MIN_PASSWORD_LENGTH }, { status: 400 });
  await createAccount(env.DB, {
    email: dados.email, name: dados.name, role: "student", athleteName: dados.athleteName,
    password: dados.senha, mustChangePassword: true, status: "Ativo",
  });
  await linkAthleteAccess(env, dados.athleteName, dados.email, "Ativo", normalizedAuthenticatedEmail(request) ?? "sistema");
  return null;
}

async function coachAccountsApi(request: Request, env: Env): Promise<Response> {
  const carteira = carteiraDe(request);
  const recorte = carteira
    ? { clausula: " AND athletes.coach_email = ?", valores: [carteira] }
    : { clausula: "", valores: [] as string[] };

  if (request.method === "GET") {
    /* Reconcile legacy accounts only when the exact login email already has
       active access to the same athlete. Never infer identity from name alone. */
    const now = Date.now();
    await env.DB.prepare(`UPDATE user_accounts
      SET status='Ativo', updated_at=?
      WHERE role='student' AND status='Aguardando aprovação'
        AND EXISTS (SELECT 1 FROM athlete_access aa
                    WHERE aa.athlete_name=user_accounts.athlete_name
                      AND lower(aa.email)=lower(user_accounts.email)
                      AND aa.status='Ativo')
        AND EXISTS (SELECT 1 FROM athletes
                    WHERE athletes.name=user_accounts.athlete_name${carteira ? " AND athletes.coach_email=?" : ""})`)
      .bind(...(carteira ? [now, carteira] : [now])).run();
    const accounts = await env.DB.prepare(
      `SELECT user_accounts.id, user_accounts.email, user_accounts.name, user_accounts.role,
              user_accounts.athlete_name, user_accounts.status, user_accounts.must_change_password,
              user_accounts.last_login_at, user_accounts.created_at
         FROM user_accounts
         JOIN athletes ON athletes.name = user_accounts.athlete_name
        WHERE user_accounts.role = 'student'${recorte.clausula}
        ORDER BY user_accounts.name`,
    ).bind(...recorte.valores).all();
    return Response.json({ accounts: accounts.results });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const input = await request.json() as Record<string, unknown>;
  const action = boundedText(input.action, 30) || "create";
  const email = boundedText(input.email, 254).toLowerCase();

  if (action === "create") {
    const name = boundedText(input.name, 120);
    const athleteName = boundedText(input.athleteName, 120);
    if (!isValidEmail(email)) return Response.json({ error: "invalid_email" }, { status: 400 });
    if (name.length < 3) return Response.json({ error: "name_too_short" }, { status: 400 });
    if (!athleteName) return Response.json({ error: "athlete_required" }, { status: 400 });
    const existing = await accountByEmail(env.DB, email);
    if (existing && existing.athlete_name !== athleteName) {
      return Response.json({ error: "email_already_registered" }, { status: 409 });
    }
    const temporaryPassword = boundedText(input.password, 200) || generateTemporaryPassword();
    const criado = await criaContaDeAluno(env, request, { email, name, athleteName, senha: temporaryPassword });
    if (criado instanceof Response) return criado;
    // A senha temporária aparece uma única vez, no retorno desta chamada.
    return Response.json({ created: true, email, athleteName, temporaryPassword }, { status: 201 });
  }

  if (action === "reset_password") {
    const account = await accountByEmail(env.DB, email);
    if (!account) return Response.json({ error: "account_not_found" }, { status: 404 });
    const impedido = await foraDaCarteiraDoTreinador(env, account, carteira);
    if (impedido) return impedido;
    const temporaryPassword = generateTemporaryPassword();
    await setPassword(env.DB, account.id, temporaryPassword, true);
    await destroySessionsForUser(env.DB, account.id);
    return Response.json({ reset: true, email, temporaryPassword });
  }

  if (action === "block" || action === "unblock") {
    const account = await accountByEmail(env.DB, email);
    if (!account) return Response.json({ error: "account_not_found" }, { status: 404 });
    const impedido = await foraDaCarteiraDoTreinador(env, account, carteira);
    if (impedido) return impedido;
    const status = action === "block" ? "Bloqueado" : "Ativo";
    await env.DB.prepare("UPDATE user_accounts SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, Date.now(), account.id).run();
    if (action === "block") await destroySessionsForUser(env.DB, account.id);
    if (account.athlete_name) {
      await linkAthleteAccess(env, account.athlete_name, account.email, status === "Bloqueado" ? "Bloqueado" : "Ativo", normalizedAuthenticatedEmail(request) ?? "sistema");
    }
    return Response.json({ status });
  }

  return Response.json({ error: "unknown_action" }, { status: 400 });
}

/**
 * O vínculo da CONTA DE LOGIN com o atleta.
 *
 * `athlete_access` diz quem pode entrar; `user_accounts.athlete_name` é o que
 * `resolveVisita` lê para decidir se a pessoa é aluno ou ainda é "pendente".
 * São duas gravações do mesmo fato, e é por isso que esta função existe: as três
 * rotas que ativam um acesso escreviam só a primeira, e a conta ficava presa na
 * tela de "Solicite seu cadastro" para sempre — com o aluno já criado, já
 * aprovado e já dono de uma planilha.
 *
 * Devolve o comando em vez de executá-lo porque um dos chamadores monta um lote
 * atômico: aprovar precisa gravar tudo ou nada, e uma função que roda por conta
 * própria deixaria o vínculo de fora quando o resto falhasse.
 */
function vinculaContaAoAtleta(env: Env, email: string, athleteName: string, accessStatus = "Convite preparado") {
  return env.DB
    .prepare("UPDATE user_accounts SET athlete_name = ?, status = CASE WHEN ? = 'Ativo' THEN 'Ativo' WHEN ? = 'Bloqueado' THEN 'Bloqueado' ELSE status END, updated_at = ? WHERE email = ? AND role = 'student'")
    .bind(athleteName, accessStatus, accessStatus, Date.now(), email);
}

/** Mantém `athlete_access` em sincronia com a conta de login do aluno. */
async function linkAthleteAccess(env: Env, athleteName: string, email: string, status: string, actorEmail: string): Promise<void> {
  await ensureAthleteAccess(env);
  const now = Date.now();
  const existing = await env.DB.prepare("SELECT email, status FROM athlete_access WHERE athlete_name = ? LIMIT 1")
    .bind(athleteName).first() as { email?: string; status?: string } | null;
  await env.DB.prepare(`INSERT INTO athlete_access (id, athlete_name, email, status, invited_at, activated_at, last_access_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT(athlete_name) DO UPDATE SET
      email = excluded.email, status = excluded.status,
      invited_at = COALESCE(athlete_access.invited_at, excluded.invited_at),
      activated_at = CASE WHEN excluded.status = 'Ativo' THEN excluded.updated_at ELSE athlete_access.activated_at END,
      updated_at = excluded.updated_at`)
    .bind(crypto.randomUUID(), athleteName, email, status, now, status === "Ativo" ? now : null, now).run();
  await vinculaContaAoAtleta(env, email, athleteName, status).run();
  await env.DB.prepare(`INSERT INTO access_audit_log (id, athlete_name, actor_email, action, previous_status, new_status, previous_email, new_email, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), athleteName, actorEmail, "Conta de acesso atualizada", existing?.status ?? null, status, existing?.email ?? null, email, now).run();
}

async function athleteAccessApi(request: Request, env: Env): Promise<Response> {
  await ensureAthleteAccess(env);
  const url = new URL(request.url);
  if (request.method === "GET") {
    const athleteName = String(url.searchParams.get("athlete") ?? "").trim();
    if (!athleteName) return Response.json({ error: "athlete_required" }, { status: 400 });
    const fora = await foraDaCarteira(env, request, athleteName);
    if (fora) return fora;
    const [access, history] = await Promise.all([
      env.DB.prepare("SELECT * FROM athlete_access WHERE athlete_name = ? LIMIT 1").bind(athleteName).first(),
      env.DB.prepare("SELECT id, action, actor_email, previous_status, new_status, previous_email, new_email, created_at FROM access_audit_log WHERE athlete_name = ? ORDER BY created_at DESC LIMIT 20").bind(athleteName).all(),
    ]);
    return Response.json({ access: access ?? null, history: history.results });
  }
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    const athleteName = boundedText(input.athleteName, 120);
    const email = boundedText(input.email, 254).toLowerCase();
    const status = boundedText(input.status ?? "Convite preparado", 30);
    if (!athleteName || !email) return Response.json({ error: "athlete_and_email_required" }, { status: 400 });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Response.json({ error: "invalid_email" }, { status: 400 });
    if (!["Convite preparado", "Ativo", "Bloqueado"].includes(status)) return Response.json({ error: "invalid_status" }, { status: 400 });
    /* Liberar ou bloquear o acesso de um aluno de outro treinador é pior que
       apenas vê-lo: muda quem entra no sistema. */
    const foraNoAcesso = await foraDaCarteira(env, request, athleteName);
    if (foraNoAcesso) return foraNoAcesso;
    const existing = await env.DB.prepare("SELECT email, status FROM athlete_access WHERE athlete_name = ? LIMIT 1").bind(athleteName).first() as { email?: string; status?: string } | null;
    const existingEmail = await env.DB.prepare("SELECT athlete_name FROM athlete_access WHERE email = ? AND athlete_name <> ? LIMIT 1").bind(email, athleteName).first();
    if (existingEmail) return Response.json({ error: "email_already_linked" }, { status: 409 });
    const id = crypto.randomUUID();
    const now = Date.now();
    const activatedAt = status === "Ativo" ? now : null;
    await env.DB.prepare(`INSERT INTO athlete_access (id, athlete_name, email, status, invited_at, activated_at, last_access_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(athlete_name) DO UPDATE SET
        email=excluded.email, status=excluded.status,
        invited_at=COALESCE(athlete_access.invited_at, excluded.invited_at),
        activated_at=CASE WHEN excluded.status='Ativo' THEN excluded.updated_at ELSE athlete_access.activated_at END,
        updated_at=excluded.updated_at`)
      .bind(id, athleteName, email, status, now, activatedAt, now).run();
    await vinculaContaAoAtleta(env, email, athleteName, status).run();
    const emailChanged = Boolean(existing?.email && existing.email !== email);
    const action = emailChanged ? "E-mail de acesso alterado" : status === "Bloqueado" && existing?.status === "Ativo" ? "Sessões e acesso encerrados" : status === "Bloqueado" ? "Acesso bloqueado" : status === "Ativo" && existing?.status === "Bloqueado" ? "Acesso reativado" : status === "Ativo" ? "Acesso ativado" : "Vínculo preparado";
    const actorEmail = normalizedAuthenticatedEmail(request) || "preview@zonasapp.local";
    await env.DB.prepare(`INSERT INTO access_audit_log (id, athlete_name, actor_email, action, previous_status, new_status, previous_email, new_email, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), athleteName, actorEmail, action, existing?.status ?? null, status, existing?.email ?? null, email, now).run();
    return Response.json({ athleteName, email, status, action, invitedAt: now, activatedAt, updatedAt: now }, { status: 201 });
  }
  return new Response("Method not allowed", { status: 405 });
}

async function ensureAccessRequests(env: Env) {
  await ensureTables(env, schema.accessRequests);
}

/**
 * O código de convite de um treinador, criado na primeira vez que ele pede.
 *
 * Um por treinador, e estável: se mudasse a cada visita, os links já enviados
 * parariam de amarrar e o aluno voltaria a chegar sem dono.
 */
const DIA_EM_MS = 86_400_000;

/** Emite um convite novo para o treinador, com prazo e limite escolhidos. */
async function emiteConvite(env: Env, carteira: string, dias: number | null, usos: number | null): Promise<Record<string, unknown>> {
  const codigo = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const agora = Date.now();
  /* `dias` nulo é convite sem prazo — o link padrão do treinador. */
  const expira = dias === null ? null : agora + dias * DIA_EM_MS;
  await env.DB.prepare("INSERT INTO coach_invites (code, coach_email, expires_at, max_uses, uses, revoked_at, created_at) VALUES (?, ?, ?, ?, 0, NULL, ?)")
    .bind(codigo, carteira, expira, usos, agora).run();
  return { code: codigo, expiresAt: expira, maxUses: usos, uses: 0 };
}

/**
 * O link padrão do treinador — o endereço que ele divulga para novos alunos.
 *
 * Nasce sozinho na primeira vez que a tela é aberta. Antes, enquanto o treinador
 * não gerasse um convite, a tela mostrava a URL nua do site: um endereço SEM
 * código, que abre o cadastro mas não amarra ninguém a ninguém. O aluno se
 * inscrevia órfão e caía na carteira de quem aprovasse — e o treinador não tinha
 * como perceber, porque o link parecia certo.
 *
 * Sem prazo e sem limite de uso, de propósito. O link não dá acesso: quem entra
 * por ele vira solicitação pendente, e o treinador ainda aprova. Contra
 * vazamento existe a rotação, logo abaixo.
 */
async function convitePadrao(env: Env, carteira: string): Promise<Record<string, unknown>> {
  const existente = await env.DB.prepare(
    `SELECT code, expires_at, max_uses, uses FROM coach_invites
      WHERE coach_email = ? AND revoked_at IS NULL AND expires_at IS NULL AND max_uses IS NULL
      ORDER BY created_at DESC LIMIT 1`,
  ).bind(carteira).first() as { code?: string; expires_at?: number | null; max_uses?: number | null; uses?: number } | null;

  if (existente?.code) {
    return { code: existente.code, expiresAt: null, maxUses: null, uses: Number(existente.uses ?? 0) };
  }
  /* Se o código já divulgado tinha prazo/limite, atualiza o mesmo registro
     para o link permanente. Abrir a tela renova o convite sem trocar a URL. */
  const anterior = await env.DB.prepare(
    "SELECT code, uses FROM coach_invites WHERE coach_email = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1",
  ).bind(carteira).first() as { code?: string; uses?: number } | null;
  if (anterior?.code) {
    await env.DB.prepare("UPDATE coach_invites SET expires_at = NULL, max_uses = NULL WHERE code = ? AND coach_email = ? AND revoked_at IS NULL")
      .bind(anterior.code, carteira).run();
    return { code: anterior.code, expiresAt: null, maxUses: null, uses: Number(anterior.uses ?? 0) };
  }
  return await emiteConvite(env, carteira, null, null);
}

/**
 * Convites do treinador: lista, emite e revoga.
 *
 * Um convite não é mais eterno. Link sem validade é link que vaza depois — fica
 * num grupo, num print, num e-mail encaminhado — e continua abrindo cadastro
 * meses adiante, na carteira de quem já nem lembra de tê-lo enviado.
 */
async function conviteApi(request: Request, env: Env): Promise<Response> {
  const carteira = carteiraDe(request);
  if (!carteira) return Response.json({ error: "coach_scope_required" }, { status: 403 });
  const agora = Date.now();

  if (request.method === "GET") {
    /* O padrão vem primeiro e sempre existe: a tela nunca mais cai no endereço
       sem código. */
    const padrao = await convitePadrao(env, carteira);
    const linhas = await env.DB.prepare(
      "SELECT code, expires_at, max_uses, uses, revoked_at, created_at FROM coach_invites WHERE coach_email = ? ORDER BY created_at DESC LIMIT 20",
    ).bind(carteira).all();
    return Response.json({ padrao, convites: linhas.results, agora });
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const acao = boundedText(input.action, 20) || "create";

  if (acao === "revoke") {
    const codigo = boundedText(input.code, 40);
    if (!codigo) return Response.json({ error: "code_required" }, { status: 400 });
    const r = await env.DB.prepare("UPDATE coach_invites SET revoked_at = ? WHERE code = ? AND coach_email = ? AND revoked_at IS NULL")
      .bind(agora, codigo, carteira).run() as { meta?: { changes?: number } };
    if (!Number(r?.meta?.changes ?? 0)) return Response.json({ error: "invite_not_found" }, { status: 404 });
    return Response.json({ revoked: true, code: codigo });
  }

  /* Troca o link padrão por um novo, encerrando o antigo no mesmo ato.
     É a resposta a vazamento: quem tiver o endereço velho para de conseguir se
     cadastrar, e o treinador divulga o novo. Deixar os dois valendo seria não
     ter encerrado nada. */
  if (acao === "rotate") {
    await env.DB.prepare(
      "UPDATE coach_invites SET revoked_at = ? WHERE coach_email = ? AND revoked_at IS NULL AND expires_at IS NULL AND max_uses IS NULL",
    ).bind(agora, carteira).run();
    return Response.json(await emiteConvite(env, carteira, null, null), { status: 201 });
  }

  /* Convite temporário, para quando o treinador quiser um link com prazo além do
     padrão. `dias` nulo cria outro sem prazo; `usos` nulo é sem limite. */
  const diasBrutos = input.days;
  const dias = diasBrutos === null || diasBrutos === undefined ? null : Number(diasBrutos);
  if (dias !== null && (!Number.isInteger(dias) || dias < 1 || dias > 90)) return Response.json({ error: "invalid_expiry" }, { status: 400 });
  const usosBrutos = input.maxUses;
  const usos = usosBrutos === null || usosBrutos === undefined ? null : Number(usosBrutos);
  /* O mínimo é 2. Link de uso único foi retirado: o treinador mandava um por
     aluno e tinha de gerar outro a cada cadastro, e o link padrão cobre o caso
     comum sem esse trabalho. */
  if (usos !== null && (!Number.isInteger(usos) || usos < 2 || usos > 500)) return Response.json({ error: "invalid_max_uses" }, { status: 400 });

  return Response.json(await emiteConvite(env, carteira, dias, usos), { status: 201 });
}

/**
 * Resolve o código para um treinador, se o convite ainda vale.
 *
 * Expirado, revogado ou esgotado devolve null — e o cadastro segue sem dono, em
 * vez de ser recusado: negar o acesso puniria o aluno por um link velho, que não
 * é escolha dele.
 */
async function donoDoConvite(env: Env, codigo: string): Promise<string | null> {
  if (!codigo) return null;
  const linha = await env.DB.prepare(
    "SELECT coach_email, expires_at, max_uses, uses, revoked_at FROM coach_invites WHERE code = ? LIMIT 1",
  ).bind(codigo).first() as { coach_email?: string; expires_at?: number; max_uses?: number | null; uses?: number; revoked_at?: number | null } | null;
  if (!linha?.coach_email) return null;
  if (linha.revoked_at) return null;
  if (linha.expires_at && Number(linha.expires_at) <= Date.now()) return null;
  if (linha.max_uses !== null && linha.max_uses !== undefined && Number(linha.uses ?? 0) >= Number(linha.max_uses)) return null;
  /* O uso é contado aqui, na hora em que o convite de fato amarra alguém. */
  await env.DB.prepare("UPDATE coach_invites SET uses = uses + 1 WHERE code = ?").bind(codigo).run();
  return linha.coach_email;
}

async function accessRequestApi(request: Request, env: Env, sessionEmail: string, sessionName: string): Promise<Response> {
  const email = sessionEmail;
  if (email === coachEmailOf(env)) return Response.json({ error: "student_request_only" }, { status: 403 });
  void sessionName;
  await ensureAccessRequests(env);
  if (request.method === "GET") {
    const requestRow = await env.DB.prepare("SELECT id, email, name, phone, objective, distance, training_days, integration, status, created_at, updated_at FROM access_requests WHERE email = ? LIMIT 1").bind(email).first();
    return Response.json({ request: requestRow ?? null });
  }
  if (request.method === "POST") {
    let input: Record<string, unknown>;
    try { input = await request.json() as Record<string, unknown>; }
    catch {
      await recordApplicationError(env, request, "cadastro do aluno", "invalid_json", 400);
      return Response.json({ error: "invalid_json", message: "Não conseguimos ler os dados enviados. Atualize a página e tente novamente." }, { status: 400 });
    }
    const name = boundedText(input.name, 120);
    const phone = boundedText(input.phone, 30);
    const objective = boundedText(input.objective, 240);
    const distance = boundedText(input.distance, 30);
    const integrationInput = boundedText(input.integration, 30) || "Sem integração";
    /* Versões antigas do formulário enviavam "Amazfit"; a API passou a usar
       o nome canônico "Amazfit / Zepp" e recusava o valor antigo como inválido. */
    const integration = ["Amazfit", "Zepp"].includes(integrationInput) ? "Amazfit / Zepp" : integrationInput;
    const allowedDistances = ["Iniciantes", "5 km", "10 km", "Meia", "Maratona"];
    const allowedIntegrations = [...SUPPORTED_PROVIDER_LABELS, "Sem integração"];
    const trainingDays = diasDeTreino(input.trainingDays);
    const campos: Array<[boolean, string, string, string]> = [
      [name.length >= 3, "invalid_name", "name", "Informe seu nome completo com pelo menos 3 caracteres."],
      [allowedDistances.includes(distance), "invalid_distance", "distance", "Escolha uma das opções de distância disponíveis."],
      [Array.isArray(input.trainingDays) && trainingDays.length > 0 && input.trainingDays.every(dia => typeof dia === "string" && DIAS_DA_SEMANA.includes(dia.trim().toLocaleUpperCase("pt-BR"))), "invalid_training_days", "trainingDays", "Escolha pelo menos um dia da semana para treinar."],
      [allowedIntegrations.includes(integration), "invalid_integration", "integration", "Escolha um relógio ou aplicativo da lista, ou selecione “Sem integração”."],
    ];
    const invalido = campos.find(([valido]) => !valido);
    if (invalido) {
      const [, codigo, campo, mensagem] = invalido;
      await recordApplicationError(env, request, "validação de cadastro", codigo, 400);
      return Response.json({ error: codigo, field: campo, message: mensagem }, { status: 400 });
    }
    const existing = await env.DB.prepare("SELECT status FROM access_requests WHERE email = ? LIMIT 1").bind(email).first() as {status?:string}|null;
    if (existing?.status === "Aprovado") return Response.json({ error: "already_approved" }, { status: 409 });
    /* O código vem do link que o treinador enviou. Sem ele o pedido chega sem
       dono e cai na lista de todos — o comportamento antigo, mantido para quem
       já tinha o link genérico salvo. Código inválido não vira erro: vira
       pedido sem dono, porque recusar o cadastro por causa de um link velho
       puniria o aluno por algo que não é dele. */
    const convite = boundedText(input.invite, 40);
    const dono = await donoDoConvite(env, convite);
    if (convite && !dono) await recordApplicationError(env, request, "link de cadastro", "invalid_or_expired_invite", 400);
    const id = crypto.randomUUID(); const now = Date.now();
    await env.DB.prepare(`INSERT INTO access_requests (id,email,name,phone,objective,distance,training_days,integration,status,coach_email,reviewed_by,reviewed_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)
      ON CONFLICT(email) DO UPDATE SET name=excluded.name,phone=excluded.phone,objective=excluded.objective,distance=excluded.distance,training_days=excluded.training_days,integration=excluded.integration,status='Pendente',coach_email=COALESCE(excluded.coach_email,access_requests.coach_email),reviewed_by=NULL,reviewed_at=NULL,updated_at=excluded.updated_at`)
      .bind(id,email,name,phone||null,objective||null,distance,JSON.stringify(trainingDays),integration,"Pendente",dono,now,now).run();
    return Response.json({ id, email, status:"Pendente", createdAt:now, inviteValid: !convite || Boolean(dono) }, { status: 201 });
  }
  return new Response("Method not allowed", { status: 405 });
}

async function accessRequestsCoachApi(request: Request, env: Env): Promise<Response> {
  await Promise.all([ensureAccessRequests(env), ensureAthleteAccess(env)]);
  await ensureTables(env, schema.athletes, schema.athleteProfiles, schema.athletePlanning);
  if (request.method === "GET") {
    /* Agora que o pedido carrega o treinador, a lista pode ser recortada. Os
       sem dono aparecem para todos de propósito: vieram do link genérico, e
       esconder seria perder o aluno em vez de protegê-lo. */
    const meus = carteiraDe(request);
    const result = meus
      ? await env.DB.prepare("SELECT * FROM access_requests WHERE coach_email = ? OR coach_email IS NULL ORDER BY CASE status WHEN 'Pendente' THEN 0 ELSE 1 END, created_at DESC LIMIT 100").bind(meus).all()
      : await env.DB.prepare("SELECT * FROM access_requests ORDER BY CASE status WHEN 'Pendente' THEN 0 ELSE 1 END, created_at DESC LIMIT 100").all();
    return Response.json({ requests: result.results });
  }
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    const id = boundedText(input.id, 80); const action = boundedText(input.action, 20);
    if (!id || !["approve","reject"].includes(action)) return Response.json({ error:"invalid_decision" }, { status:400 });
    const row = await env.DB.prepare("SELECT * FROM access_requests WHERE id = ? LIMIT 1").bind(id).first() as Record<string,unknown>|null;
    if (!row || row.status !== "Pendente") return Response.json({ error:"request_not_pending" }, { status:409 });
    const now=Date.now(); const actor=normalizedAuthenticatedEmail(request) ?? "sistema";
    if(action==="reject"){
      await env.DB.prepare("UPDATE access_requests SET status='Recusado', reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=?").bind(actor,now,now,id).run();
      return Response.json({id,status:"Recusado"});
    }
    const name=String(row.name); const email=String(row.email); const distance=String(row.distance); const days=JSON.stringify(diasDeTreino((()=>{try{return JSON.parse(String(row.training_days||"[]"))}catch{return[]}})())); const integration=String(row.integration||"Sem integração");
    const initials=name.split(/\s+/).filter(Boolean).slice(0,2).map(part=>part[0]?.toUpperCase()).join("")||"AL";
    const plan=distance==="Iniciantes"?"Iniciantes":distance==="5 km"?"5 km Bronze":distance==="10 km"?"10 km Lion":distance==="Meia"?"Meia Start":"One Marathon";
    const totalWeeks=distance==="Iniciantes"?10:distance==="5 km"?10:distance==="10 km"?16:distance==="Meia"?14:20;
    const phase=distance==="Iniciantes"?"Adaptação":"Base"; const athleteId=crypto.randomUUID();
    const existingName=await env.DB.prepare("SELECT id FROM athletes WHERE name = ? LIMIT 1").bind(name).first() as {id?:string}|null;
    const existingEmail=await env.DB.prepare("SELECT athlete_name FROM athlete_access WHERE email = ? LIMIT 1").bind(email).first() as {athlete_name?:string}|null;
    if(existingEmail?.athlete_name&&existingEmail.athlete_name!==name)return Response.json({error:"email_already_linked"},{status:409});
    const statements=[];
    /* O aluno nascia sem `coach_email`: quem aprovava o pedido não virava dono
       dele. Ficava órfão até `atribuiAlunosSemDono` entregá-lo ao treinador
       principal — então um aluno aprovado por outro treinador caía na carteira
       errada, e era assim que a separação furava na origem. */
    /* O dono é o treinador do CONVITE, não quem clicou em aprovar: o aluno
       chegou pelo link de alguém, e é essa pessoa que ele espera ter do outro
       lado. Só quando o pedido não tem convite — link antigo, genérico — é que
       quem aprova assume. */
    if(!existingName?.id) statements.push(env.DB.prepare("INSERT INTO athletes (id,name,initials,distance,phase,week,next_workout,status,phone,email,training_days,integration,coach_email,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(athleteId,name,initials,distance,phase,`1 de ${totalWeeks}`,"Aguardando programação",null,row.phone||null,email,days,integration,row.coach_email||carteiraDe(request),now));
    statements.push(
      env.DB.prepare("INSERT INTO athlete_profiles (athlete_name,phone,birth_date,objective,integration,training_days,updated_at) VALUES (?,?,NULL,?,?,?,?) ON CONFLICT(athlete_name) DO UPDATE SET phone=excluded.phone,objective=excluded.objective,integration=excluded.integration,training_days=excluded.training_days,updated_at=excluded.updated_at").bind(name,row.phone||null,row.objective||null,integration,days,now),
      env.DB.prepare("INSERT INTO athlete_planning (athlete_name,plan,phase,week_number,total_weeks,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(athlete_name) DO UPDATE SET plan=excluded.plan,phase=excluded.phase,week_number=excluded.week_number,total_weeks=excluded.total_weeks,updated_at=excluded.updated_at").bind(name,plan,phase,1,totalWeeks,now),
      env.DB.prepare("INSERT INTO athlete_access (id,athlete_name,email,status,invited_at,activated_at,last_access_at,updated_at) VALUES (?,?,?,?,?,?,NULL,?) ON CONFLICT(athlete_name) DO UPDATE SET email=excluded.email,status='Ativo',activated_at=excluded.activated_at,updated_at=excluded.updated_at").bind(crypto.randomUUID(),name,email,"Ativo",Number(row.created_at)||now,now,now),
      env.DB.prepare("INSERT INTO access_audit_log (id,athlete_name,actor_email,action,previous_status,new_status,previous_email,new_email,created_at) VALUES (?,?,?,?,NULL,?,?,?,?)").bind(crypto.randomUUID(),name,actor,"Cadastro solicitado aprovado","Ativo",null,email,now),
      env.DB.prepare("UPDATE access_requests SET status='Aprovado', reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=?").bind(actor,now,now,id),
      /* Sem esta linha o aluno era aprovado, ganhava ficha, planilha e acesso —
         e continuava caindo na tela de "Solicite seu cadastro" a cada login,
         porque a conta dele seguia sem atleta. */
      vinculaContaAoAtleta(env, email, name, "Ativo"),
    );
    await env.DB.batch(statements);
    return Response.json({id,status:"Aprovado",athleteName:name});
  }
  return new Response("Method not allowed", { status:405 });
}

async function studentDashboardApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureTables(env, schema.trainingWeeks, schema.athleteProfiles, schema.athleteRaces, schema.personalRecords);
  const now = Date.now();
  const [week, profile, races, records] = await Promise.all([
    releasedWeekOn(env, athleteName, dateInSaoPaulo(now)),
    env.DB.prepare("SELECT integration FROM athlete_profiles WHERE athlete_name = ? LIMIT 1").bind(athleteName).first(),
    env.DB.prepare("SELECT * FROM athlete_races WHERE athlete_name = ? ORDER BY race_date ASC").bind(athleteName).all(),
    env.DB.prepare("SELECT * FROM personal_records WHERE athlete_name = ? ORDER BY updated_at DESC").bind(athleteName).all(),
  ]);
  return Response.json({ athleteName, currentWeekStart: week?.week_start ?? weekStartOf(now), week: week ?? null, profile: profile ?? null, races: races.results, records: records.results });
}

function releasedWeekOn(env:Env,athlete:string,date:string){
  return env.DB.prepare("SELECT * FROM training_weeks WHERE athlete_name = ? AND week_start BETWEEN ? AND ? AND status = 'Liberada' ORDER BY week_start DESC LIMIT 1")
    .bind(athlete,shiftIsoDate(date,-6),date).first<{week_start:string;sessions:string}>();
}

async function studentProfileApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureTables(env, schema.athletes, schema.athleteProfiles, schema.athletePlanning);
  const [athlete, profile, planning] = await Promise.all([
    env.DB.prepare("SELECT name,distance,phase,email FROM athletes WHERE name = ? LIMIT 1").bind(athleteName).first(),
    env.DB.prepare("SELECT phone,birth_date,objective,integration,training_days,updated_at FROM athlete_profiles WHERE athlete_name = ? LIMIT 1").bind(athleteName).first(),
    env.DB.prepare("SELECT plan,phase,week_number,total_weeks FROM athlete_planning WHERE athlete_name = ? LIMIT 1").bind(athleteName).first(),
  ]);
  return Response.json({ athlete: athlete ?? { name: athleteName }, profile: profile ?? null, planning: planning ?? null });
}

async function studentPerformanceTestsApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  await ensureTables(env, schema.performanceTests);

  /* O aluno devolve só o que ele mede: o tempo. As zonas continuam saindo do
     cálculo do treinador na revisão — é ele quem responde pelos ritmos. */
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    const id = boundedText(input.id, 80);
    const minutes = Number(input.minutes);
    const seconds = Number(input.seconds);
    /* Mesmo vocabulário da conclusão de treino: o treinador lê a mesma palavra
       nos dois lugares em vez de comparar duas escalas para a mesma coisa. */
    const esforcosAceitos = ["Muito bem", "Cansado", "Sentiu dor"];
    const effort = boundedText(input.effort, 20);
    if (effort && !esforcosAceitos.includes(effort)) return Response.json({ error: "invalid_effort" }, { status: 400 });
    const athleteNote = boundedText(input.note, 500);
    const sourceFormat = boundedText(input.sourceFormat, 10);
    const sourceKm = Number(input.sourceKm);
    if (!id) return Response.json({ error: "test_required" }, { status: 400 });
    const resultado = await env.DB.prepare("SELECT id,test_type,distance_km FROM performance_tests WHERE id = ? AND athlete_name = ? AND status = 'Solicitado' LIMIT 1").bind(id, athleteName).first() as {id?:string;test_type?:string;distance_km?:number}|null;
    if (!resultado) return Response.json({ error: "test_not_found" }, { status: 404 });
    const durationMinutes = resultado.test_type === "5min" ? 5 : resultado.test_type === "cooper12" ? 12 : null;
    let total:number;
    let distanceKm=Number(resultado.distance_km)||0;
    let resultDistanceMeters:number|null=null;
    let executionType:string|null=null;
    let effortClassification:string|null=null;
    let completionStatus:string|null=null;
    let elapsedSeconds:number|null=null;
    let fiveMinuteResult:ReturnType<typeof calculateFiveMinuteTest>|null=null;
    const testDate=boundedText(input.testDate,10);
    if(testDate&&!isIsoDate(testDate))return Response.json({error:"invalid_test_date"},{status:400});
    if(durationMinutes){
      const meters=Number(input.resultDistanceMeters??(Number(input.distanceKm)*1000));
      if(!Number.isFinite(meters)||meters<=0||meters>100_000)return Response.json({error:"invalid_test_distance_result",motivo:"Informe uma distância maior que zero em metros.",saida:"Confira a distância percorrida durante o teste."},{status:400});
      total=durationMinutes*60;
      resultDistanceMeters=meters;
      distanceKm=meters/1000;
      if(resultado.test_type === "5min"){
        executionType=boundedText(input.executionType,20);
        effortClassification=boundedText(input.effortClassification,30);
        completionStatus=input.completionStatus === "incomplete" ? "incomplete" : "complete";
        elapsedSeconds=input.elapsedSeconds === undefined ? 300 : Number(input.elapsedSeconds);
        if(!["continuous","run_walk"].includes(executionType)||!["maximum_sustainable","submaximal"].includes(effortClassification))return Response.json({error:"invalid_five_minute_execution"},{status:400});
        if(completionStatus==="complete"){
          if(elapsedSeconds!==300)return Response.json({error:"invalid_five_minute_duration"},{status:400});
        }else if(!Number.isInteger(elapsedSeconds)||elapsedSeconds<1||elapsedSeconds>=300){
          return Response.json({error:"invalid_five_minute_duration",motivo:"O teste incompleto precisa registrar quanto tempo foi realizado, antes de 5 minutos."},{status:400});
        }
        fiveMinuteResult=calculateFiveMinuteTest({distanceMeters:meters,completed:completionStatus==="complete",executionType:executionType as "continuous"|"run_walk",effortClassification:effortClassification as "maximum_sustainable"|"submaximal"});
      }
    }else{
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 120 || !Number.isFinite(seconds) || seconds < 0 || seconds > 59) return Response.json({ error: "invalid_test_time" }, { status: 400 });
      total=Math.round(minutes*60+seconds);
      if (total < 240) return Response.json({ error: "test_time_too_short", motivo: "O tempo informado é curto demais para um teste.", saida: "Confira os minutos e os segundos." }, { status: 400 });
    }
    /* O arquivo não sobe: é lido no navegador e só o que ele mede segue, como já
       acontece no registro de treino. O que fica gravado é a origem do número. */
    await ensureColumns(env, "performance_tests", { test_type: "TEXT NOT NULL DEFAULT 'distance'", result_distance_meters: "INTEGER", effort: "TEXT", athlete_note: "TEXT", source_format: "TEXT", source_km: "TEXT", execution_type: "TEXT", effort_classification: "TEXT", completion_status: "TEXT", elapsed_seconds: "INTEGER", mean_speed_kmh: "TEXT", mean_pace_seconds: "TEXT", estimated_vam_kmh: "TEXT", coach_note: "TEXT" });
    if(resultado.test_type === "5min"){
      await env.DB.prepare(`UPDATE performance_tests
        SET total_seconds = ?, test_date = COALESCE(?,test_date), distance_km = ?, result_distance_meters = ?, effort = ?, athlete_note = ?, source_format = ?, source_km = ?, execution_type = ?, effort_classification = ?, completion_status = ?, elapsed_seconds = ?, mean_speed_kmh = ?, mean_pace_seconds = ?, estimated_vam_kmh = ?, vam = '', vo2 = '', fc_max = 0, pace_seconds = '', zones = '[]', tempo_runs = '[]', status = 'Aguardando revisão'
        WHERE id = ?`)
        .bind(total, testDate||null, distanceKm, resultDistanceMeters, effort || null, athleteNote || null, sourceFormat || null,
          Number.isFinite(sourceKm) && sourceKm > 0 ? String(sourceKm) : null,
          executionType, effortClassification, completionStatus, elapsedSeconds,
          fiveMinuteResult?.meanSpeedKmh === null || fiveMinuteResult?.meanSpeedKmh === undefined ? null : String(fiveMinuteResult.meanSpeedKmh),
          fiveMinuteResult?.meanPaceSecondsRaw === null || fiveMinuteResult?.meanPaceSecondsRaw === undefined ? null : String(fiveMinuteResult.meanPaceSecondsRaw),
          fiveMinuteResult?.estimatedVamKmh === null || fiveMinuteResult?.estimatedVamKmh === undefined ? null : String(fiveMinuteResult.estimatedVamKmh), id).run();
    }else{
      await env.DB.prepare(`UPDATE performance_tests SET total_seconds = ?, test_date = COALESCE(?,test_date), distance_km = ?, result_distance_meters = ?, effort = ?, athlete_note = ?, source_format = ?, source_km = ?, status = 'Aguardando revisão' WHERE id = ?`)
        .bind(total, testDate||null, distanceKm, resultDistanceMeters, effort || null, athleteNote || null, sourceFormat || null,
          Number.isFinite(sourceKm) && sourceKm > 0 ? String(sourceKm) : null, id).run();
    }
    return Response.json({ sent: true, totalSeconds: total, distanceKm, resultDistanceMeters, executionType, effortClassification, completionStatus, elapsedSeconds, meanSpeedKmh:fiveMinuteResult?.meanSpeedKmh??null, meanPaceSeconds:fiveMinuteResult?.meanPaceSeconds??null, estimatedVamKmh:fiveMinuteResult?.estimatedVamKmh??null });
  }

  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureTables(env, schema.performanceTests);
  const tests = await env.DB.prepare("SELECT id,test_type,test_date,distance_km,result_distance_meters,total_seconds,vam,vo2,fc_max,pace_seconds,zones,tempo_runs,status,effort,athlete_note,source_format,source_km,execution_type,effort_classification,completion_status,elapsed_seconds,mean_speed_kmh,mean_pace_seconds,estimated_vam_kmh,coach_note FROM performance_tests WHERE athlete_name = ? ORDER BY test_date DESC,created_at DESC").bind(athleteName).all();
  const {zones:trainingZones,tempoRuns}=await trainingZonesFor(env,athleteName);
  return Response.json({ trainingZones, tempoRuns, tests: tests.results });
}

async function studentIntegrationPreferenceApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const integration = boundedText(input.integration, 40);
  const allowed = ["Strava","Garmin","Amazfit","Apple Saúde / Apple Watch","Sem integração"];
  if (!allowed.includes(integration)) return Response.json({ error:"invalid_integration" }, { status:400 });
  await ensureTables(env, schema.athleteProfiles);
  const existing = await env.DB.prepare("SELECT training_days FROM athlete_profiles WHERE athlete_name = ? LIMIT 1").bind(athleteName).first() as {training_days?:string}|null;
  await env.DB.prepare(`INSERT INTO athlete_profiles (athlete_name,phone,birth_date,objective,integration,training_days,updated_at)
    VALUES (?,NULL,NULL,NULL,?,?,?) ON CONFLICT(athlete_name) DO UPDATE SET integration=excluded.integration,updated_at=excluded.updated_at`)
    .bind(athleteName,integration,existing?.training_days||"[]",Date.now()).run();
  return Response.json({ integration, status: integration === "Sem integração" ? "Desativada" : "Aguardando autorização do aluno" });
}

async function studentPainApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  return painReportsApi(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify({ ...input, athleteName }) }), env);
}

async function studentRacesRecordsApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  if (request.method === "GET") return racesRecordsApi(new Request(`${request.url.split("?")[0]}?athlete=${encodeURIComponent(athleteName)}`, { headers: request.headers }), env);
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    return racesRecordsApi(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify({ ...input, athleteName }) }), env);
  }
  return new Response("Method not allowed", { status: 405 });
}

async function athletesApi(request: Request, env: Env): Promise<Response> {
  await ensureTables(env, schema.athletes, schema.athletePlanning, schema.athleteAccess, schema.athleteProfiles,schema.performanceTests,schema.athletePaceZones);
  await atribuiAlunosSemDono(env);
  const url = new URL(request.url);
  if (request.method === "GET") {
    // Por padrão a lista traz só quem está ativo. Os inativos continuam no
    // banco com todo o histórico e aparecem quando pedidos explicitamente.
    const incluir = boundedText(url.searchParams.get("include"), 20);
    const situacao = incluir === "archived" ? "athletes.archived_at IS NOT NULL"
      : incluir === "all" ? ""
      : "athletes.archived_at IS NULL";
    const carteira = recorteDeAlunos(carteiraDe(request));
    const condicoes = [situacao, carteira.clausula].filter(Boolean);
    const filtro = condicoes.length ? `WHERE ${condicoes.join(" AND ")}` : "";
    const result = await env.DB.prepare(`SELECT athletes.*, (EXISTS(SELECT 1 FROM athlete_pace_zones mz WHERE mz.athlete_name=athletes.name AND json_array_length(CASE WHEN json_valid(mz.zones) THEN mz.zones ELSE '[]' END)=5) OR EXISTS(SELECT 1 FROM performance_tests tz WHERE tz.athlete_name=athletes.name AND tz.status='Aprovado' AND json_array_length(CASE WHEN json_valid(tz.zones) THEN tz.zones ELSE '[]' END)=5)) AS has_individual_zones, athlete_access.status AS access_status, athlete_planning.plan AS saved_plan, athlete_planning.phase AS planning_phase, athlete_planning.week_number AS planning_week_number, athlete_planning.total_weeks AS planning_total_weeks, athlete_profiles.training_days AS profile_training_days FROM athletes LEFT JOIN athlete_access ON athlete_access.athlete_name = athletes.name LEFT JOIN athlete_planning ON athlete_planning.athlete_name = athletes.name LEFT JOIN athlete_profiles ON athlete_profiles.athlete_name = athletes.name ${filtro} ORDER BY athletes.created_at DESC`).bind(...carteira.valores).all();
    /* Os dias de treino do aluno vivem em `athlete_profiles`: é lá que o
       cadastro do aluno e a ficha do treinador gravam. A cópia em `athletes`
       nasceu do pedido de acesso e envelhece sozinha — o calendário lia essa
       cópia vazia e marcava a semana inteira como indisponível, mesmo com a
       semana liberada. Aqui a lista passa a ter uma fonte só. */
    const alunos = (result.results as Array<Record<string, unknown>>).map(linha => {
      const { profile_training_days: diasDoPerfil, ...aluno } = linha;
      const dias = String(diasDoPerfil ?? "");
      return { ...aluno, training_days: dias && dias !== "[]" ? dias : String(aluno.training_days ?? "[]") };
    });
    const totaisSql = `SELECT SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS ativos, SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS inativos FROM athletes${carteira.clausula ? ` WHERE ${carteira.clausula.replace(/athletes\./g, "")}` : ""}`;
    const totais = await env.DB.prepare(totaisSql).bind(...carteira.valores).first() as { ativos?: number; inativos?: number } | null;
    return Response.json({ athletes: alunos, counts: { active: Number(totais?.ativos ?? 0), archived: Number(totais?.inativos ?? 0) } });
  }
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    const acao = boundedText(input.action, 20);

    if (acao === "delete") {
      const alvo = boundedText(input.name, 120);
      const confirmacao = boundedText(input.confirmName, 120);
      if (!alvo) return Response.json({ error: "athlete_required" }, { status: 400 });
      if (confirmacao !== alvo) return Response.json({ error: "athlete_confirmation_mismatch" }, { status: 400 });
      const existe = await env.DB.prepare("SELECT name FROM athletes WHERE name = ? LIMIT 1").bind(alvo).first();
      if (!existe) return Response.json({ error: "athlete_not_found" }, { status: 404 });
      const fora = await foraDaCarteira(env, request, alvo);
      if (fora) return fora;
      await ensureTables(env, schema.userAccounts, schema.userSessions, schema.performanceTests, schema.athletePaceZones, schema.trainingWeeks,
        schema.trainingWeekPublications, schema.painReports, schema.painReportUpdates, schema.trainingFeedbacks,
        schema.workoutExecutions, schema.workoutMessages, schema.paceRefreshJobs, schema.externalIntegrations, schema.oauthFlows, schema.externalActivities,
        schema.deviceIngestTokens, schema.studentPayments, schema.athleteRaces, schema.personalRecords,
        schema.accessAuditLog, schema.trainingWeekAudit);

      // O nome do atleta é a chave usada pelas tabelas históricas. A exclusão
      // remove os dados operacionais em lote e revoga a conta/sessões do aluno.
      // D1 executa batch como uma transação: não deixa um cadastro parcialmente limpo.
      const statements = [
        ["DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM user_accounts WHERE role = 'student' AND athlete_name = ?)", alvo],
        ["DELETE FROM workout_messages WHERE execution_id IN (SELECT id FROM workout_executions WHERE athlete_name = ?)", alvo],
        ["DELETE FROM pain_report_updates WHERE report_id IN (SELECT id FROM pain_reports WHERE athlete_name = ?)", alvo],
        ...["training_week_audit", "access_audit_log", "athlete_access", "athlete_profiles", "athlete_planning",
          "performance_tests", "athlete_pace_zones", "training_week_publications", "pain_reports", "training_feedbacks",
          "pace_refresh_jobs", "workout_executions", "external_integrations", "oauth_flows", "external_activities",
          "device_ingest_tokens", "student_payments", "athlete_races", "personal_records", "training_weeks"]
          .map(table => [`DELETE FROM ${table} WHERE athlete_name = ?`, alvo] as const),
        ["DELETE FROM user_accounts WHERE role = 'student' AND athlete_name = ?", alvo],
        ["DELETE FROM athletes WHERE name = ?", alvo],
      ].map(([sql, name]) => env.DB.prepare(sql as string).bind(name));
      await env.DB.batch(statements);
      return Response.json({ name: alvo, deleted: true });
    }

    // Inativar em vez de excluir: o aluno some da operação do dia a dia, mas
    // treinos, testes e queixas permanecem como registro do que foi feito.
    if (acao === "archive" || acao === "restore") {
      const alvo = boundedText(input.name, 120);
      if (!alvo) return Response.json({ error: "athlete_required" }, { status: 400 });
      const existe = await env.DB.prepare("SELECT name FROM athletes WHERE name = ? LIMIT 1").bind(alvo).first();
      if (!existe) return Response.json({ error: "athlete_not_found" }, { status: 404 });
      const arquivando = acao === "archive";
      const agora = Date.now();
      await env.DB.prepare("UPDATE athletes SET archived_at = ?, archived_reason = ? WHERE name = ?")
        .bind(arquivando ? agora : null, arquivando ? (boundedText(input.reason, 200) || null) : null, alvo).run();

      // O acesso acompanha a situação do aluno: um aluno inativo não entra, e
      // reativar não devolve o acesso sozinho — isso continua sendo decisão do
      // treinador na aba de contas.
      await ensureAthleteAccess(env);
      if (arquivando) {
        await env.DB.prepare("UPDATE athlete_access SET status = 'Bloqueado', updated_at = ? WHERE athlete_name = ?").bind(agora, alvo).run();
        const conta = await env.DB.prepare("SELECT id FROM user_accounts WHERE athlete_name = ? LIMIT 1").bind(alvo).first() as { id?: string } | null;
        if (conta?.id) {
          await env.DB.prepare("UPDATE user_accounts SET status = 'Bloqueado', updated_at = ? WHERE id = ?").bind(agora, conta.id).run();
          await env.DB.prepare("DELETE FROM user_sessions WHERE user_id = ?").bind(conta.id).run();
        }
      }
      return Response.json({ name: alvo, archived: arquivando, archivedAt: arquivando ? agora : null });
    }

    const name = boundedText(input.name, 120);
    const initials = boundedText(input.initials, 8);
    const distance = boundedText(input.distance, 30);
    const phase = boundedText(input.phase, 40);
    const week = boundedText(input.week, 30);
    const nextWorkout = boundedText(input.nextWorkout, 160);
    const trainingDays = diasDeTreino(input.trainingDays);
    if (!name) return Response.json({ error: "name_required" }, { status: 400 });
    if (!initials || !distance || !phase || !week) return Response.json({ error: "required_fields" }, { status: 400 });
    const jaExiste = await env.DB.prepare("SELECT name FROM athletes WHERE name = ? LIMIT 1").bind(name).first();
    if (jaExiste) return Response.json({ error: "athlete_name_taken", message: "Já existe um aluno com este nome. Use o nome completo para diferenciar." }, { status: 409 });
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    // O aluno nasce na carteira de quem o cadastrou. Se a manutenção cadastra
    // sem estar visitando ninguém, o aluno fica sem dono e aparece para todos.
    await env.DB.prepare(`INSERT INTO athletes
      (id, name, initials, distance, phase, week, next_workout, status, phone, email, training_days, integration, created_at, coach_email)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, name, initials, distance, phase, week, nextWorkout, boundedText(input.status, 120) || null, boundedText(input.phone, 30) || null, boundedText(input.email, 254).toLowerCase() || null, JSON.stringify(trainingDays), boundedText(input.integration, 40) || null, createdAt, carteiraDe(request))
      .run();
    /* O cadastro pelo treinador gravava só `athletes`, enquanto a aprovação de
       um pedido de acesso gravava também `athlete_profiles`. Como o perfil é a
       fonte dos dias de treino, o aluno criado por aqui nascia sem dia nenhum e
       o calendário mostrava a semana inteira indisponível. */
    await ensureTables(env, schema.athleteProfiles);
    await env.DB.prepare(`INSERT INTO athlete_profiles (athlete_name, phone, birth_date, objective, integration, training_days, updated_at)
      VALUES (?, ?, NULL, NULL, ?, ?, ?)
      ON CONFLICT(athlete_name) DO UPDATE SET phone=excluded.phone, integration=excluded.integration, training_days=excluded.training_days, updated_at=excluded.updated_at`)
      .bind(name, boundedText(input.phone, 30) || null, boundedText(input.integration, 60) || null, JSON.stringify(trainingDays), createdAt)
      .run();
    return Response.json({ id, createdAt }, { status: 201 });
  }
  return new Response("Method not allowed", { status: 405 });
}

async function athleteProfileApi(request: Request, env: Env): Promise<Response> {
  await ensureTables(env, schema.athleteProfiles);
  const url = new URL(request.url);
  if (request.method === "GET") {
    const athleteName = boundedText(url.searchParams.get("athlete"), 120);
    if (!athleteName) return Response.json({ error: "athlete_required" }, { status: 400 });
    await ensureTables(env, schema.athletes);
    /* A ficha traz dado pessoal — dias disponíveis, integração, condição de
       saúde. Sem esta linha, bastava o nome para ler a de qualquer aluno. */
    const fora = await foraDaCarteira(env, request, athleteName);
    if (fora) return fora;
    const [profile, atleta] = await Promise.all([
      env.DB.prepare("SELECT * FROM athlete_profiles WHERE athlete_name = ? LIMIT 1").bind(athleteName).first(),
      /* A marca "sem prova" é decisão do treinador sobre o aluno, então mora em
         `athletes` junto da classe de preço — e a ficha precisa dela aqui. */
      env.DB.prepare("SELECT no_target_race FROM athletes WHERE name = ? LIMIT 1").bind(athleteName).first(),
    ]);
    return Response.json({ profile: profile ?? null, athlete: atleta ?? null });
  }
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    const athleteName = boundedText(input.athleteName, 120);
    const trainingDays = diasDeTreino(input.trainingDays);
    const birthDate = boundedText(input.birthDate, 10);
    if (!athleteName) return Response.json({ error: "athlete_required" }, { status: 400 });
    if (birthDate && !isIsoDate(birthDate)) return Response.json({ error: "invalid_birth_date" }, { status: 400 });
    const foraNoSalvar = await foraDaCarteira(env, request, athleteName);
    if (foraNoSalvar) return foraNoSalvar;
    const updatedAt = Date.now();
    /* A marca fica em `athletes` porque é decisão do treinador sobre o aluno,
       como a classe de preço, e não dado que o aluno preenche. */
    if (input.noTargetRace !== undefined) {
      await ensureTables(env, schema.athletes);
      const marcado = input.noTargetRace ? 1 : 0;
      await env.DB.prepare("UPDATE athletes SET no_target_race = ? WHERE name = ?").bind(marcado, athleteName).run();
      /* Era a prova que mantinha o "cadastro incompleto". Assumida a ausência,
         o aviso sai — e volta se o treinador desmarcar. */
      if (marcado) {
        await env.DB.prepare("UPDATE athletes SET status = NULL WHERE name = ? AND status = 'Cadastro incompleto'").bind(athleteName).run();
      }
    }
    await env.DB.prepare(`INSERT INTO athlete_profiles (athlete_name,phone,birth_date,objective,integration,training_days,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(athlete_name) DO UPDATE SET phone=excluded.phone,birth_date=excluded.birth_date,objective=excluded.objective,integration=excluded.integration,training_days=excluded.training_days,updated_at=excluded.updated_at`)
      .bind(athleteName,boundedText(input.phone,30)||null,birthDate||null,boundedText(input.objective,120)||null,boundedText(input.integration,40)||null,JSON.stringify(trainingDays),updatedAt).run();
    return Response.json({ saved: true, updatedAt });
  }
  return new Response("Method not allowed", { status: 405 });
}

async function athletePlanningApi(request:Request,env:Env):Promise<Response>{
  await ensureTables(env, schema.athletePlanning);
  const url=new URL(request.url);
  if(request.method==="GET"){
    const athleteName=boundedText(url.searchParams.get("athlete"),120);
    if(!athleteName)return Response.json({error:"athlete_required"},{status:400});
    const planning=await env.DB.prepare("SELECT * FROM athlete_planning WHERE athlete_name = ? LIMIT 1").bind(athleteName).first();
    return Response.json({planning:planning??null});
  }
  if(request.method==="POST"){
    const input=await request.json() as Record<string,unknown>;
    const athleteName=boundedText(input.athleteName,120);const plan=boundedText(input.plan,80);const phase=boundedText(input.phase,40);const weekNumber=Number(input.weekNumber);const totalWeeks=Number(input.totalWeeks);
    const allowedPhases=["Adaptação","Base","Desenvolvimento","Específica","Pré-prova"];
    /* A base do aluno tem de existir na biblioteca de quem o treina. A lista
       aqui era as dez de fábrica cravadas, então uma planilha própria nunca
       podia ser atribuída — e, agora que cada treinador tem a sua, cravar a
       lista deixaria de fazer sentido de todo jeito. */
    await separaBibliotecasDePlanilhas(env);
    const dono=carteiraDe(request);
    const biblioteca=await env.DB.prepare("SELECT name FROM custom_plans WHERE coach_email=?").bind(dono??"").all();
    const allowedPlans=(biblioteca.results as Array<{name:string}>).map(linha=>linha.name);
    if(!athleteName||!allowedPlans.includes(plan)||!allowedPhases.includes(phase)||!Number.isInteger(totalWeeks)||totalWeeks<1||totalWeeks>60||!Number.isInteger(weekNumber)||weekNumber<1||weekNumber>totalWeeks)return Response.json({error:"invalid_planning"},{status:400});
    const updatedAt=Date.now();
    await env.DB.prepare("INSERT INTO athlete_planning (athlete_name,plan,phase,week_number,total_weeks,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(athlete_name) DO UPDATE SET plan=excluded.plan,phase=excluded.phase,week_number=excluded.week_number,total_weeks=excluded.total_weeks,updated_at=excluded.updated_at").bind(athleteName,plan,phase,weekNumber,totalWeeks,updatedAt).run();
    return Response.json({saved:true,athleteName,plan,phase,weekNumber,totalWeeks,updatedAt});
  }
  return new Response("Method not allowed",{status:405});
}

async function planTemplateOverridesApi(request:Request,env:Env):Promise<Response>{
  await separaBibliotecasDePlanilhas(env);
  /* A biblioteca é de quem pede. Antes a lista aceita eram as dez de fábrica
     mais todas as planilhas do banco, sem dono — então um treinador podia ler e
     gravar a semana da planilha de outro só sabendo o nome dela. */
  const dono=carteiraDe(request);
  if(!dono)return Response.json({error:"coach_scope_required"},{status:403});
  const proprias=await env.DB.prepare("SELECT name FROM custom_plans WHERE coach_email=?").bind(dono).all();
  const allowedPlans=(proprias.results as Array<{name:string}>).map(linha=>linha.name);
  const url=new URL(request.url);
  if(request.method==="GET"){
    const plan=boundedText(url.searchParams.get("plan"),80);const weekNumber=Number(url.searchParams.get("week"));
    if(!allowedPlans.includes(plan)||!Number.isInteger(weekNumber)||weekNumber<1||weekNumber>60)return Response.json({error:"invalid_plan_week"},{status:400});
    const row=await env.DB.prepare("SELECT sessions_json,updated_by,updated_at FROM plan_template_overrides WHERE coach_email=? AND plan_name=? AND week_number=? LIMIT 1").bind(dono,plan,weekNumber).first<Record<string,unknown>>();
    if(!row)return Response.json({override:null});
    try{return Response.json({override:{sessions:JSON.parse(String(row.sessions_json)),updatedBy:row.updated_by,updatedAt:row.updated_at}})}catch{return Response.json({error:"invalid_saved_template"},{status:500})}
  }
  if(request.method==="POST"){
    const input=await request.json() as Record<string,unknown>;const plan=boundedText(input.plan,80);const weekNumber=Number(input.weekNumber);const sessions=input.sessions;
    /* Zero treinos é um estado legítimo: é como se esvazia uma semana. */
    if(!allowedPlans.includes(plan)||!Number.isInteger(weekNumber)||weekNumber<1||weekNumber>60||!Array.isArray(sessions)||sessions.length>10||!validStructuredValue(sessions))return Response.json({error:"invalid_template"},{status:400});
    const sessionsJson=JSON.stringify(sessions);if(sessionsJson.length>200_000)return Response.json({error:"template_too_large"},{status:413});
    const updatedAt=Date.now();const updatedBy=normalizedAuthenticatedEmail(request) ?? "sistema";const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO plan_template_overrides (id,plan_name,week_number,sessions_json,updated_by,coach_email,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(coach_email,plan_name,week_number) DO UPDATE SET sessions_json=excluded.sessions_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind(id,plan,weekNumber,sessionsJson,updatedBy,dono,updatedAt).run();
    return Response.json({saved:true,updatedAt});
  }
  return new Response("Method not allowed",{status:405});
}

async function trainingZonesFor(env:Env, athlete:string){
  await ensureTables(env,schema.coachPaceDefaults,schema.performanceTests,schema.athletePaceZones);
  const [test,defaults,manual]=await Promise.all([
     env.DB.prepare("SELECT zones,tempo_runs,fc_max FROM performance_tests WHERE athlete_name=? AND status='Aprovado' AND zones IS NOT NULL AND zones NOT IN ('[]','') ORDER BY test_date DESC,created_at DESC LIMIT 1").bind(athlete).first<{zones?:string;tempo_runs?:string;fc_max?:number}>(),
     env.DB.prepare("SELECT zones FROM coach_pace_defaults WHERE coach_email=(SELECT coach_email FROM athletes WHERE name=? LIMIT 1)").bind(athlete).first<{zones?:string}>(),
     env.DB.prepare("SELECT zones,origin,updated_at FROM athlete_pace_zones WHERE athlete_name=?").bind(athlete).first<{zones?:string;origin?:string;updated_at?:number}>()
  ]);
  const zones=effectivePaceZones(manual?.zones||test?.zones,defaults?.zones);
  const tempoRuns=(()=>{
    try{
      const saved=JSON.parse(test?.tempo_runs||"[]");
      return Array.isArray(saved)?saved as Array<Record<string,unknown>>:[];
    }catch{return[]}
  })();
  return {zones,tempoRuns,origin:manual?.origin||"approved-test",updatedAt:manual?.updated_at??null,fcMax:test?.fc_max??null};
}

async function athletePaceZonesApi(request:Request,env:Env):Promise<Response>{
  if(!['GET','POST'].includes(request.method))return new Response('Method not allowed',{status:405});
  const body=request.method==='POST'?await request.json() as Record<string,unknown>:{};
  const athlete=boundedText(body.athleteName??new URL(request.url).searchParams.get('athlete'),120);
  if(!athlete)return Response.json({error:'athlete_required'},{status:400});
  const denied=await foraDaCarteira(env,request,athlete);if(denied)return denied;
  if(request.method==='GET')return Response.json(await trainingZonesFor(env,athlete));
  const zones=body.zones;
  if(!Array.isArray(zones)||zones.length!==5||zones.some((z,index)=>!validPaceZone(z)||z.z!==`Z${index+1}`))return Response.json({error:'invalid_paces'},{status:400});
  await ensureTables(env,schema.athletePaceZones);
  const saved=zones.map(z=>({z:z.z,label:boundedText(z.label,40),slow:z.slow,fast:z.fast}));
  await env.DB.prepare("INSERT INTO athlete_pace_zones (athlete_name,zones,origin,updated_at) VALUES (?,?,'manual',?) ON CONFLICT(athlete_name) DO UPDATE SET zones=excluded.zones,origin=excluded.origin,source_test_id=NULL,updated_at=excluded.updated_at").bind(athlete,JSON.stringify(saved),Date.now()).run();
  await queuePaceRefresh(env,athlete);
  return Response.json({saved:true,...await trainingZonesFor(env,athlete)});
}

async function queuePaceRefresh(env:Env,athlete:string){
  await ensureTables(env,schema.trainingWeekPublications,schema.paceRefreshJobs);
  await env.DB.prepare("INSERT INTO pace_refresh_jobs (id,athlete_name,week_start,requested_at,lease_until) SELECT p.id,p.athlete_name,p.week_start,?,0 FROM training_week_publications p JOIN training_weeks w ON w.athlete_name=p.athlete_name AND w.week_start=p.week_start WHERE p.athlete_name=? AND p.provider='garmin' AND p.week_start>=? AND w.status='Liberada' AND p.status NOT IN ('not_connected','not_published') ON CONFLICT(athlete_name,week_start) DO UPDATE SET requested_at=excluded.requested_at,lease_until=0").bind(Date.now(),athlete,shiftIsoDate(dateInSaoPaulo(Date.now()),-6)).run();
}

async function trainingZoneDefaultsApi(request:Request,env:Env):Promise<Response>{
  const coach=carteiraDe(request);
  if(!coach)return Response.json({error:'coach_scope_required'},{status:403});
  await ensureTables(env,schema.coachPaceDefaults,schema.athletePaceZones);
  if(request.method==='GET'){
    const row=await env.DB.prepare('SELECT zones,updated_at FROM coach_pace_defaults WHERE coach_email=?').bind(coach).first<{zones?:string;updated_at?:number}>();
    return Response.json({zones:parsePaceZones(row?.zones),updatedAt:row?.updated_at??null});
  }
  if(request.method!=='POST')return new Response('Method not allowed',{status:405});
  const body=await request.json() as {zones?:unknown};
  if(!Array.isArray(body.zones)||body.zones.length!==5||body.zones.some((z,index)=>!validPaceZone(z)||z.z!==`Z${index+1}`))return Response.json({error:'invalid_paces'},{status:400});
  const zones=body.zones.map(z=>({z:z.z,label:boundedText(z.label,40),slow:z.slow,fast:z.fast}));
  await env.DB.prepare('INSERT INTO coach_pace_defaults (coach_email,zones,updated_at) VALUES (?,?,?) ON CONFLICT(coach_email) DO UPDATE SET zones=excluded.zones,updated_at=excluded.updated_at').bind(coach,JSON.stringify(zones),Date.now()).run();
  const athletes=await env.DB.prepare("SELECT name FROM athletes WHERE coach_email=? AND NOT EXISTS(SELECT 1 FROM athlete_pace_zones m WHERE m.athlete_name=athletes.name) AND NOT EXISTS(SELECT 1 FROM performance_tests t WHERE t.athlete_name=athletes.name AND t.status='Aprovado' AND t.zones NOT IN ('[]',''))").bind(coach).all();
  await Promise.all((athletes.results as Array<{name:string}>).map(athlete=>queuePaceRefresh(env,athlete.name)));
  return Response.json({saved:true,zones});
}

async function performanceTestsApi(request: Request, env: Env): Promise<Response> {
  await ensureTables(env, schema.performanceTests);
  const url = new URL(request.url);
  const carteira = recorteDaCarteira(carteiraDe(request));
  if (request.method === "GET") {
    const athleteName = boundedText(url.searchParams.get("athlete"), 120);
    if (!athleteName) {
      const result = await env.DB.prepare(`SELECT id, athlete_name, test_type, test_date, distance_km, result_distance_meters, total_seconds, status, created_at FROM performance_tests WHERE status != 'Aprovado' AND ${carteira.clausula} ORDER BY created_at DESC LIMIT 100`).bind(...carteira.valores).all();
      return Response.json({ tests:result.results });
    }
    const denied=await foraDaCarteira(env,request,athleteName);if(denied)return denied;
    const result = await env.DB.prepare(`SELECT * FROM performance_tests WHERE athlete_name = ? AND ${carteira.clausula} ORDER BY test_date DESC, created_at DESC LIMIT 20`).bind(athleteName, ...carteira.valores).all();
    const {zones:trainingZones,tempoRuns}=await trainingZonesFor(env,athleteName);
    return Response.json({ trainingZones, tempoRuns, tests:result.results });
  }
  if (request.method === "POST") {
    const input = await request.json() as Record<string,unknown>;
    const action = boundedText(input.action,20);

    /* O teste passou a ter um começo: o treinador pede, o aluno realiza e
       devolve o tempo, e só então o treinador revisa e libera as zonas. Antes
       o treinador digitava o resultado inteiro sozinho, e não havia como o
       aluno saber que precisava correr um teste. */
    if (action === "request") {
      const athleteName = boundedText(input.athleteName,120);
      const testType = boundedText(input.testType,20) || (Number(input.distanceKm) === 5 ? "5km" : "3km");
      const distanceKm = Number(input.distanceKm);
      const testDate = boundedText(input.testDate,10);
      if (!athleteName) return Response.json({error:"athlete_required"},{status:400});
      if (!["3km","5km","5min","cooper12"].includes(testType) || (["3km","5km"].includes(testType) && distanceKm !== (testType === "3km" ? 3 : 5))) return Response.json({error:"invalid_test_type"},{status:400});
      if (testDate && !isIsoDate(testDate)) return Response.json({error:"invalid_test_date"},{status:400});
      const pendente = await env.DB.prepare("SELECT id FROM performance_tests WHERE athlete_name = ? AND status IN ('Solicitado','Aguardando revisão') LIMIT 1").bind(athleteName).first();
      if (pendente) return Response.json({error:"test_already_pending", motivo:"Já existe um teste em aberto para este aluno.", saida:"Revise ou cancele o atual antes de pedir outro."},{status:409});
      const id = crypto.randomUUID();
      await ensureColumns(env, "performance_tests", { test_type: "TEXT NOT NULL DEFAULT 'distance'", result_distance_meters: "INTEGER" });
      const durationSeconds=testType==="5min"?300:testType==="cooper12"?720:0;
      await env.DB.prepare(`INSERT INTO performance_tests
        (id,athlete_name,test_type,test_date,distance_km,result_distance_meters,total_seconds,age,vam,vo2,fc_max,pace_seconds,zones,tempo_runs,status,created_at)
        VALUES (?,?,?,?,?,NULL,?,0,'0','0',0,'0','[]','[]','Solicitado',?)`)
        .bind(id, athleteName, testType, testDate || new Date().toISOString().slice(0,10), ["3km","5km"].includes(testType)?distanceKm:0, durationSeconds, Date.now()).run();
      return Response.json({requested:true,id,athleteName,testType,distanceKm},{status:201});
    }

    if (action === "cancel_request") {
      const id = boundedText(input.id,80);
      if (!id) return Response.json({error:"test_required"},{status:400});
      await env.DB.prepare(`DELETE FROM performance_tests WHERE id = ? AND status IN ('Solicitado','Aguardando revisão') AND ${carteira.clausula}`).bind(id, ...carteira.valores).run();
      return Response.json({cancelled:true});
    }

    if (action === "review" || action === "approve") {
      const id = boundedText(input.id,80);
      const zones = Array.isArray(input.zones) ? input.zones : [];
      const tempoRuns = Array.isArray(input.tempoRuns) ? input.tempoRuns : [];
      const target=id?await env.DB.prepare(`SELECT test_type,athlete_name,status FROM performance_tests WHERE id = ? AND ${carteira.clausula} LIMIT 1`).bind(id,...carteira.valores).first() as {test_type?:string;athlete_name?:string;status?:string}|null:null;
      if(!target)return Response.json({error:"test_not_found"},{status:404});
      const fiveMinute=target.test_type==="5min";
      const approvedReviewError=()=>Response.json({error:"approved_test_requires_approval",motivo:"Este teste já fornece os ritmos em uso. Salvar como rascunho retiraria essa aprovação.",saida:"Use Salvar e usar ritmos personalizados para confirmar a alteração, ou feche a edição para manter os ritmos atuais."},{status:409});
      if(action==="review"&&target.status==="Aprovado"&&!fiveMinute)return approvedReviewError();
      if (!id || (fiveMinute ? zones.length!==0||tempoRuns.length!==0 : zones.length !== 5 || tempoRuns.length !== 4)) return Response.json({error:"invalid_review"},{status:400});
      const normalizedZones = zones.map((zone:any,index)=>({z:`Z${index+1}`,label:boundedText(zone?.label,40),slow:Number(zone?.slow),fast:Number(zone?.fast)}));
      const normalizedTempoRuns = tempoRuns.map((tempo:any)=>({label:boundedText(tempo?.label,30),targetPace:Number(tempo?.targetPace),projectedTotal:Number(tempo?.projectedTotal)}));
      if (normalizedZones.some(zone=>!Number.isFinite(zone.slow)||!Number.isFinite(zone.fast)||zone.slow<120||zone.slow>1200||zone.fast<120||zone.fast>1200||zone.fast>zone.slow) || normalizedTempoRuns.some(tempo=>!tempo.label||!Number.isFinite(tempo.targetPace)||tempo.targetPace<120||tempo.targetPace>1200)) return Response.json({error:"invalid_paces"},{status:400});
      const status = action === "approve" ? "Aprovado" : "Rascunho revisado";
      if(fiveMinute){
        const coachNote=boundedText(input.coachNote,500);
        await env.DB.prepare("UPDATE performance_tests SET zones = '[]', tempo_runs = '[]', coach_note = ?, status = ? WHERE id = ?").bind(coachNote||null,status,id).run();
        return Response.json({id,status,zones:[],tempoRuns:[],coachNote});
      }
      const saved=await env.DB.prepare(`UPDATE performance_tests SET zones = ?, tempo_runs = ?, status = ? WHERE id = ?${action==="review"?" AND status <> 'Aprovado'":""}`).bind(JSON.stringify(normalizedZones),JSON.stringify(normalizedTempoRuns),status,id).run();
      if(action==="review"&&saved.meta?.changes===0)return approvedReviewError();
      if(action==="approve"&&target?.athlete_name){
        await ensureTables(env,schema.athletePaceZones);
        await env.DB.prepare("INSERT INTO athlete_pace_zones (athlete_name,zones,source_test_id,origin,updated_at) VALUES (?,?,?,'approved-review',?) ON CONFLICT(athlete_name) DO UPDATE SET zones=excluded.zones,source_test_id=excluded.source_test_id,origin=excluded.origin,updated_at=excluded.updated_at").bind(target.athlete_name,JSON.stringify(normalizedZones),id,Date.now()).run();
        await queuePaceRefresh(env,target.athlete_name);
      }
      return Response.json({id,status,zones:normalizedZones,tempoRuns:normalizedTempoRuns});
    }
    const athleteName = boundedText(input.athleteName,120);
    const testDate = boundedText(input.testDate,10);
    const testType = boundedText(input.testType,20) || (Number(input.distanceKm) === 5 ? "5km" : "3km");
    let distanceKm = Number(input.distanceKm);
    const minutes = Number(input.minutes);
    const seconds = Number(input.seconds);
    const age = Number(input.age);
    if (!athleteName || !isIsoDate(testDate)) return Response.json({error:"athlete_and_date_required"},{status:400});
    const fixedMinutes=testType==="5min"?5:testType==="cooper12"?12:null;
    const targetKm=testType==="3km"?3:testType==="5km"?5:null;
    const isFiveMinute=testType==="5min";
    let resultDistanceMeters:number|null=isFiveMinute?Number(input.resultDistanceMeters):null;
    let executionType:string|null=null;
    let effortClassification:string|null=null;
    let completionStatus:string|null=null;
    let elapsedSeconds:number|null=null;
    const coachNote=isFiveMinute?boundedText(input.coachNote,500):"";
    let fiveMinuteResult:ReturnType<typeof calculateFiveMinuteTest>|null=null;
    if(isFiveMinute){
      const meters=Number(input.resultDistanceMeters);
      const runType=boundedText(input.executionType,20);
      const effortLevel=boundedText(input.effortClassification,30);
      const completion=input.completionStatus==="incomplete"?"incomplete":"complete";
      const elapsed=input.elapsedSeconds===undefined?300:Number(input.elapsedSeconds);
      if(!Number.isFinite(meters)||meters<=0||meters>100_000||minutes!==5||seconds!==0||!["continuous","run_walk"].includes(runType)||!["maximum_sustainable","submaximal"].includes(effortLevel))return Response.json({error:"invalid_test_result"},{status:400});
      if(completion==="complete"?elapsed!==300:!Number.isInteger(elapsed)||elapsed<1||elapsed>=300)return Response.json({error:"invalid_test_duration"},{status:400});
      resultDistanceMeters=meters;executionType=runType;effortClassification=effortLevel;completionStatus=completion;elapsedSeconds=elapsed;distanceKm=meters/1000;
      fiveMinuteResult=calculateFiveMinuteTest({distanceMeters:meters,completed:completion==="complete",executionType:runType as "continuous"|"run_walk",effortClassification:effortLevel as "maximum_sustainable"|"submaximal"});
    }else if(!["3km","5km","cooper12"].includes(testType) || (fixedMinutes?(!Number.isFinite(distanceKm)||distanceKm<0.001||distanceKm>100||minutes!==fixedMinutes||seconds!==0):(!targetKm||distanceKm!==targetKm||!Number.isInteger(minutes)||minutes<5||minutes>90||!Number.isInteger(seconds)||seconds<0||seconds>59)) || !Number.isInteger(age) || age<10 || age>90) return Response.json({error:"invalid_test_result"},{status:400});
    const totalSeconds = fixedMinutes?fixedMinutes*60:minutes*60+seconds;
    const vam = isFiveMinute ? 0 : distanceKm/(totalSeconds/3600);
    const vo2 = isFiveMinute ? 0 : vam*3.5;
    const paceSeconds = isFiveMinute ? 0 : totalSeconds/distanceKm;
    const fcMax = isFiveMinute ? 0 : 220-age;
    const zones = isFiveMinute ? [] : [["Z1","Recuperação",.60,.70],["Z2","Aeróbio",.70,.80],["Z3","Tempo Run",.80,.90],["Z4","Limiar",.90,1],["Z5","VO₂ máximo",1,1.10]].map(([z,label,low,high])=>({z,label,slow:paceSeconds/Number(low),fast:paceSeconds/Number(high)}));
    const tempoRuns = isFiveMinute ? [] : [["5 km",5],["10 km",10],["Meia maratona",21.0975],["Maratona",42.195]].map(([label,km])=>{const targetKm=Number(km);const projectedTotal=totalSeconds*Math.pow(targetKm/distanceKm,1.06);return{label,projectedTotal,targetPace:projectedTotal/targetKm}});
    const requestedId=boundedText(input.id,80);
    let id=requestedId;
    let createdAt=Date.now();
    const savedDistanceMeters=isFiveMinute?resultDistanceMeters:fixedMinutes?Math.round(distanceKm*1000):null;
    const savedVam=isFiveMinute?"":String(vam);
    const savedVo2=isFiveMinute?"":String(vo2);
    const savedFcMax=isFiveMinute?0:fcMax;
    const savedPace=isFiveMinute?"":String(paceSeconds);
    const extraValues=isFiveMinute?[executionType,effortClassification,completionStatus,elapsedSeconds,fiveMinuteResult?.meanSpeedKmh===null?null:String(fiveMinuteResult?.meanSpeedKmh),fiveMinuteResult?.meanPaceSecondsRaw===null?null:String(fiveMinuteResult?.meanPaceSecondsRaw),fiveMinuteResult?.estimatedVamKmh===null?null:String(fiveMinuteResult?.estimatedVamKmh),coachNote||null]:[];
    if(requestedId){
      const existing=await env.DB.prepare("SELECT id,created_at FROM performance_tests WHERE id=? AND athlete_name=? AND status='Aguardando revisão' LIMIT 1").bind(requestedId,athleteName).first() as {id?:string;created_at?:number}|null;
      if(!existing)return Response.json({error:"test_not_found"},{status:404});
      createdAt=Number(existing.created_at)||createdAt;
      await ensureColumns(env,"performance_tests",{test_type:"TEXT NOT NULL DEFAULT 'distance'",result_distance_meters:"INTEGER",execution_type:"TEXT",effort_classification:"TEXT",completion_status:"TEXT",elapsed_seconds:"INTEGER",mean_speed_kmh:"TEXT",mean_pace_seconds:"TEXT",estimated_vam_kmh:"TEXT",coach_note:"TEXT"});
      const extraSet=isFiveMinute?",execution_type=?,effort_classification=?,completion_status=?,elapsed_seconds=?,mean_speed_kmh=?,mean_pace_seconds=?,estimated_vam_kmh=?,coach_note=?":"";
      await env.DB.prepare(`UPDATE performance_tests SET test_type=?,distance_km=?,result_distance_meters=?,total_seconds=?,age=?,vam=?,vo2=?,fc_max=?,pace_seconds=?,zones=?,tempo_runs=?${extraSet},status='Aguardando revisão' WHERE id=? AND athlete_name=?`).bind(testType,distanceKm,savedDistanceMeters,totalSeconds,isFiveMinute?0:age,savedVam,savedVo2,savedFcMax,savedPace,JSON.stringify(zones),JSON.stringify(tempoRuns),...extraValues,requestedId,athleteName).run();
    }else{
      id=crypto.randomUUID();
      await ensureColumns(env,"performance_tests",{test_type:"TEXT NOT NULL DEFAULT 'distance'",result_distance_meters:"INTEGER",execution_type:"TEXT",effort_classification:"TEXT",completion_status:"TEXT",elapsed_seconds:"INTEGER",mean_speed_kmh:"TEXT",mean_pace_seconds:"TEXT",estimated_vam_kmh:"TEXT",coach_note:"TEXT"});
      const extraColumns=isFiveMinute?",execution_type,effort_classification,completion_status,elapsed_seconds,mean_speed_kmh,mean_pace_seconds,estimated_vam_kmh,coach_note":"";
      const baseValues=[id,athleteName,testType,testDate,distanceKm,savedDistanceMeters,totalSeconds,isFiveMinute?0:age,savedVam,savedVo2,savedFcMax,savedPace,JSON.stringify(zones),JSON.stringify(tempoRuns)];
      await env.DB.prepare(`INSERT INTO performance_tests (id,athlete_name,test_type,test_date,distance_km,result_distance_meters,total_seconds,age,vam,vo2,fc_max,pace_seconds,zones,tempo_runs${extraColumns},status,created_at) VALUES (${baseValues.map(()=>"?").join(",")}${isFiveMinute?",?,?,?,?,?,?,?,?":""},?,?)`).bind(...baseValues,...extraValues,"Aguardando revisão",createdAt).run();
    }
    return Response.json({id,createdAt,status:"Aguardando revisão",testType,distanceKm,resultDistanceMeters:savedDistanceMeters,vam:isFiveMinute?null:vam,vo2:isFiveMinute?null:vo2,fcMax:isFiveMinute?null:fcMax,paceSeconds:isFiveMinute?null:paceSeconds,meanSpeedKmh:fiveMinuteResult?.meanSpeedKmh??null,meanPaceSeconds:fiveMinuteResult?.meanPaceSeconds??null,estimatedVamKmh:fiveMinuteResult?.estimatedVamKmh??null,completionStatus,executionType,effortClassification,elapsedSeconds,zones,tempoRuns,coachNote},{status:requestedId?200:201});
  }
  return new Response("Method not allowed",{status:405});
}

async function publicarSemanaParaIntegracaoEscolhida(
  env: Env, request: Request, atleta: string, weekStart: string, dias: string[],
): Promise<Record<string, unknown>> {
  const preference = await env.DB.prepare(`SELECT COALESCE(NULLIF(profile.integration,''),NULLIF(athlete.integration,''),'Sem integração') AS integration
    FROM athletes athlete LEFT JOIN athlete_profiles profile ON profile.athlete_name = athlete.name
    WHERE athlete.name = ? LIMIT 1`).bind(atleta).first() as { integration?: string } | null;
  const selected = String(preference?.integration ?? "Sem integração");

  if (selected === "Garmin") {
    const connection = await env.DB.prepare("SELECT status FROM external_integrations WHERE athlete_name = ? AND provider = ? LIMIT 1")
      .bind(atleta, PROVIDERS.garmin.label).first() as { status?: string } | null;
    if (connection?.status !== "Conectado") {
      const status = connection?.status === "Reconectar" ? "reconnect_required" : "not_connected";
      const message = status === "reconnect_required" ? "Reconecte a conta Garmin do aluno." : "O aluno escolheu Garmin, mas ainda não conectou a conta.";
      await gravarPublicacao(env, atleta, weekStart, PROVIDERS.garmin.id, status, message, "{}");
      return { provider: PROVIDERS.garmin.id, status, message };
    }
    return publicarSemanaGarmin(env, request, atleta, weekStart, dias);
  }

  if (selected === "Amazfit" || selected === "Amazfit / Zepp" || selected === "Zepp") {
    const token = await env.DB.prepare("SELECT token_hash FROM device_ingest_tokens WHERE athlete_name = ? AND provider = ? AND revoked_at IS NULL LIMIT 1")
      .bind(atleta, PROVIDERS.zepp.id).first();
    /* O token autoriza o Side Service a buscar a semana. Exigir também status
     * "Conectado" criava um ciclo impossível: o celular só conseguiria provar
     * contato consultando a semana, mas a consulta vinha vazia até publicá-la. */
    if (!token) {
      const status = "not_connected";
      const message = "O aluno escolheu Amazfit / Zepp, mas ainda não gerou o token do mini-app.";
      await gravarPublicacao(env, atleta, weekStart, PROVIDERS.zepp.id, status, message, "{}");
      return { provider: PROVIDERS.zepp.id, status, message };
    }
    const now = Date.now();
    await env.DB.prepare(`INSERT INTO training_week_publications (id,athlete_name,week_start,provider,status,last_attempt_at,last_success_at,message,remote_workouts)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(athlete_name,week_start,provider) DO UPDATE SET
      status='published',last_attempt_at=excluded.last_attempt_at,message=excluded.message`)
      .bind(crypto.randomUUID(), atleta, weekStart, PROVIDERS.zepp.id, "published", now, null,
        "Liberada para consulta do mini-app Zepp; o celular precisa estar online para buscar o treino do dia.", "{}").run();
    return { provider: PROVIDERS.zepp.id, status: "published", message: "Semana liberada ao mini-app Zepp; o celular buscará os treinos nas datas programadas." };
  }

  const message = selected === "Sem integração"
    ? "O aluno ainda não escolheu uma integração para receber treinos."
    : `${selected} não recebe treinos estruturados pela integração atual da Zonas-App.`;
  return { provider: selected, status: "not_supported", message };
}

async function trainingWeeksApi(request: Request, env: Env): Promise<Response> {
  await ensureTables(env, schema.trainingWeeks, schema.trainingWeekAudit, schema.trainingWeekPublications);
  const url = new URL(request.url);
  const carteira = recorteDaCarteira(carteiraDe(request));
  if (request.method === "GET") {
    const athlete = url.searchParams.get("athlete");
    const weekStart = url.searchParams.get("weekStart");
    const date = url.searchParams.get("date");
    if (athlete && date) {
      if (!isIsoDate(date)) return Response.json({ error: "invalid_week_start" }, { status: 400 });
      const denied = await foraDaCarteira(env, request, athlete); if (denied) return denied;
      return Response.json({ week: await releasedWeekOn(env, athlete, date) });
    }
    if (athlete && weekStart) {
      const [row, history, publications] = await Promise.all([
        env.DB.prepare(`SELECT * FROM training_weeks WHERE athlete_name = ? AND week_start = ? AND ${carteira.clausula} LIMIT 1`).bind(athlete, weekStart, ...carteira.valores).first(),
        env.DB.prepare(`SELECT id, actor_email, action, changed_fields, created_at FROM training_week_audit WHERE athlete_name = ? AND week_start = ? AND ${carteira.clausula} ORDER BY created_at DESC LIMIT 20`).bind(athlete, weekStart, ...carteira.valores).all(),
        env.DB.prepare(`SELECT provider,status,last_attempt_at,last_success_at,message FROM training_week_publications WHERE athlete_name = ? AND week_start = ? AND ${carteira.clausula}`).bind(athlete, weekStart, ...carteira.valores).all(),
      ]);
      return Response.json({ week: row ?? null, history: history.results, publications: publications.results });
    }
    if (weekStart) {
      if (!isIsoDate(weekStart)) return Response.json({ error: "invalid_week_start" }, { status: 400 });
      const result = await env.DB.prepare(`SELECT athlete_name, week_start, status, updated_at FROM training_weeks WHERE week_start = ? AND ${carteira.clausula} ORDER BY updated_at DESC`).bind(weekStart, ...carteira.valores).all();
      return Response.json({ weeks: result.results });
    }
    // Só o atleta, sem semana: antes este caso caía no SELECT sem filtro abaixo
    // e devolvia as semanas de todos os alunos. Quem consultasse pelo primeiro
    // resultado acabaria lendo — ou sobrescrevendo — o treino de outra pessoa.
    if (athlete) {
      const result = await env.DB.prepare(`SELECT * FROM training_weeks WHERE athlete_name = ? AND ${carteira.clausula} ORDER BY week_start DESC`).bind(athlete, ...carteira.valores).all();
      return Response.json({ weeks: result.results });
    }
    const result = await env.DB.prepare(`SELECT * FROM training_weeks WHERE ${carteira.clausula} ORDER BY updated_at DESC`).bind(...carteira.valores).all();
    return Response.json({ weeks: result.results });
  }
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    const athleteName = boundedText(input.athleteName, 120);
    const weekStart = boundedText(input.weekStart, 10);
    if (!athleteName || !weekStart) return Response.json({ error: "athlete_and_week_required" }, { status: 400 });
    if (!isIsoDate(weekStart)) return Response.json({ error: "invalid_week_start" }, { status: 400 });
    /* Ler a semana de outro treinador já estava barrado acima; gravar também
       precisa estar, senão o recorte só valeria de olhar e não de agir. */
    const fora = await foraDaCarteira(env, request, athleteName);
    if (fora) return fora;

    if (input.action === "publish") {
      const week = await env.DB.prepare("SELECT sessions,training_days,plan,phase,week_label FROM training_weeks WHERE athlete_name = ? AND week_start = ? LIMIT 1")
        .bind(athleteName, weekStart).first() as { sessions?: string; training_days?: string; plan?: string; phase?: string; week_label?: string } | null;
      if (!week) return Response.json({ error: "week_not_saved" }, { status: 404 });
      let sessions: Record<string, unknown> = {};
      try { sessions = JSON.parse(String(week.sessions ?? "{}")) as Record<string, unknown>; } catch { return Response.json({ error: "invalid_saved_sessions" }, { status: 422 }); }
      const days = diasDeTreino(JSON.parse(String(week.training_days ?? "[]")));
      const workoutDays = days.filter(day => {
        const session = sessions[day] as Record<string, unknown> | undefined;
        return Boolean(session && !session.removed && Array.isArray(session.steps) && session.steps.length);
      });
      if (!workoutDays.length) return Response.json({ error: "no_workouts", providers: [] }, { status: 422 });

      const publication = await publicarSemanaParaIntegracaoEscolhida(env, request, athleteName, weekStart, workoutDays);
      return Response.json({ athleteName, weekStart, providers: [publication] });
    }

    const expectedUpdatedAt = Number(input.expectedUpdatedAt ?? 0);
    if (expectedUpdatedAt) {
      const stored = await env.DB.prepare("SELECT updated_at FROM training_weeks WHERE athlete_name = ? AND week_start = ? LIMIT 1").bind(athleteName, weekStart).first() as { updated_at?: number } | null;
      if (stored?.updated_at && Number(stored.updated_at) !== expectedUpdatedAt) return Response.json({ error: "week_changed", message: "A semana foi alterada em outra tela. Atualize antes de salvar novamente." }, { status: 409 });
    }
    const trainingDays = diasDeTreino(input.trainingDays);
    if (!input.sessions || Array.isArray(input.sessions) || typeof input.sessions !== "object") return Response.json({ error: "invalid_sessions" }, { status: 400 });
    if (boundedText(input.status ?? "Rascunho", 30) === "Liberada") {
      const sessions = input.sessions as Record<string, unknown>;
      const incompleteDays = trainingDays.filter(day => {
        const session = sessions[day];
        if (!session || Array.isArray(session) || typeof session !== "object") return true;
        const workout = session as Record<string, unknown>;
        return workout.removed === true || !Array.isArray(workout.steps) || workout.steps.length === 0;
      });
      if (incompleteDays.length) return Response.json({ error: "incomplete_structured_workouts", days: incompleteDays }, { status: 400 });
    }
    const existingWeek = await env.DB.prepare("SELECT * FROM training_weeks WHERE athlete_name = ? AND week_start = ? LIMIT 1").bind(athleteName, weekStart).first() as Record<string, unknown> | null;
    const id = crypto.randomUUID();
    const updatedAt = Date.now();
    const normalizedWeek = {athlete_name:athleteName,week_start:weekStart,plan:boundedText(input.plan,80),phase:boundedText(input.phase,40),week_label:boundedText(input.weekLabel,40),training_days:JSON.stringify(trainingDays),sessions:JSON.stringify(input.sessions),status:boundedText(input.status ?? "Rascunho",30),updated_at:updatedAt};
    const trackedFields = ["plan","phase","week_label","training_days","sessions","status"];
    const baseComparison = Array.isArray(input.auditDifferences) ? input.auditDifferences.map(item => boundedText(item, 40)).filter(Boolean).slice(0, 7) : [];
    const changedFields = [...(existingWeek ? trackedFields.filter(field => String(existingWeek[field] ?? "") !== String(normalizedWeek[field as keyof typeof normalizedWeek] ?? "")) : trackedFields),...baseComparison.map(item=>`base:${item}`)];
    const changedFromBase=baseComparison.filter(item=>!item.endsWith(":IGUAL À BASE")).length;
    const action = !existingWeek ? "Semana criada" : normalizedWeek.status === "Liberada" && existingWeek.status !== "Liberada" ? `Semana liberada · ${changedFromBase} alteração(ões) da base` : normalizedWeek.status === "Trancada" ? "Semana trancada" : "Semana atualizada";
    const actorEmail = normalizedAuthenticatedEmail(request) || "preview@zonasapp.local";
    const [saved] = await env.DB.batch([env.DB.prepare(`INSERT INTO training_weeks
      (id, athlete_name, week_start, plan, phase, week_label, training_days, sessions, status, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ? = 1 OR NOT EXISTS (
        SELECT 1 FROM training_weeks WHERE athlete_name = ? AND week_start <> ? AND week_start BETWEEN ? AND ?
      )
      ON CONFLICT(athlete_name, week_start) DO UPDATE SET
        plan=excluded.plan, phase=excluded.phase, week_label=excluded.week_label,
        training_days=excluded.training_days, sessions=excluded.sessions,
        status=excluded.status, updated_at=excluded.updated_at`)
      .bind(id, athleteName, weekStart, normalizedWeek.plan, normalizedWeek.phase, normalizedWeek.week_label, normalizedWeek.training_days, normalizedWeek.sessions, normalizedWeek.status, updatedAt, existingWeek?1:0, athleteName, weekStart, shiftIsoDate(weekStart,-6), shiftIsoDate(weekStart,6)),
      env.DB.prepare("INSERT INTO training_week_audit (id, athlete_name, week_start, actor_email, action, changed_fields, previous_snapshot, new_snapshot, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0")
        .bind(crypto.randomUUID(), athleteName, weekStart, actorEmail, action, JSON.stringify(changedFields), existingWeek ? JSON.stringify(existingWeek) : null, JSON.stringify(normalizedWeek), updatedAt),
    ]);

    if (saved?.meta?.changes === 0) {
      const overlap = await env.DB.prepare("SELECT week_start FROM training_weeks WHERE athlete_name = ? AND week_start BETWEEN ? AND ? ORDER BY week_start LIMIT 1")
        .bind(athleteName, shiftIsoDate(weekStart,-6), shiftIsoDate(weekStart,6)).first<{week_start:string}>();
      return Response.json({ error: "overlapping_training_week", weekStart: overlap?.week_start }, { status: 409 });
    }

    /* Salvar um rascunho não publica. Lançar a semana libera para o aluno e
       inicia a integração que ele escolheu, no mesmo fluxo do treinador. */
    const changedSchedule = !existingWeek || changedFields.some(field => field === "sessions" || field === "training_days" || field === "plan" || field === "phase" || field.startsWith("base:"));
    if (changedSchedule) {
      const estadoBase = existingWeek ? "stale" : "not_published";
      const mensagemBase = existingWeek
        ? "A semana mudou depois da última publicação; envie novamente para atualizar o relógio."
        : "Semana salva. A publicação para o relógio continua pendente.";
      await env.DB.batch([PROVIDERS.garmin.id, PROVIDERS.zepp.id].map(provider => env.DB.prepare(`INSERT INTO training_week_publications
        (id,athlete_name,week_start,provider,status,last_attempt_at,last_success_at,message,remote_workouts)
        VALUES (?,?,?,?,?,NULL,NULL,?,'{}') ON CONFLICT(athlete_name,week_start,provider) DO UPDATE SET
        status=CASE WHEN training_week_publications.status IN ('published','sent','partial') THEN 'stale' ELSE 'not_published' END,
        message=excluded.message`)
        .bind(crypto.randomUUID(), athleteName, weekStart, provider, estadoBase, mensagemBase)));
    }

    const providers = normalizedWeek.status === "Liberada"
      ? [await publicarSemanaParaIntegracaoEscolhida(env, request, athleteName, weekStart, trainingDays.filter(day => {
        const session = (input.sessions as Record<string, unknown>)[day] as Record<string, unknown> | undefined;
        return Boolean(session && !session.removed && Array.isArray(session.steps) && session.steps.length);
      }))]
      : [];
    return Response.json({ id, updatedAt, status: input.status ?? "Rascunho", providers }, { status: 201 });
  }
  return new Response("Method not allowed", { status: 405 });
}

/** Libera e publica somente os treinos completos da semana que começa hoje. */
async function liberarSemanaVigenteAutomaticamente(env: Env, scheduledTime: number): Promise<void> {
  await garanteEsquema(env);
  await ensureTables(env, schema.trainingWeeks, schema.trainingWeekAudit, schema.trainingWeekPublications);

  const weekStart = dateInSaoPaulo(scheduledTime);
  const semanas = await env.DB.prepare(`SELECT athlete_name,week_start,plan,phase,week_label,training_days,sessions,status,updated_at
    FROM training_weeks WHERE week_start = ? AND status IN ('Rascunho','Liberada') ORDER BY athlete_name`).bind(weekStart).all();
  const request = new Request("https://zonasapp.cloudfapp.workers.dev/api/training-weeks");
  const resumo = { weekStart, found: semanas.results.length, released: 0, attempted: 0, sent: 0, skipped: 0, errors: 0 };

  for (const bruto of semanas.results as Array<Record<string, unknown>>) {
    const athleteName = boundedText(bruto.athlete_name, 120);
    if (!athleteName) { resumo.skipped += 1; continue; }
    try {
      let sessions: Record<string, unknown>;
      let trainingDays: string[];
      try {
        sessions = JSON.parse(String(bruto.sessions ?? "{}")) as Record<string, unknown>;
        trainingDays = diasDeTreino(JSON.parse(String(bruto.training_days ?? "[]")));
      } catch {
        resumo.skipped += 1;
        continue;
      }
      const workoutDays = trainingDays.filter(day => {
        const session = sessions[day] as Record<string, unknown> | undefined;
        return Boolean(session && !session.removed && Array.isArray(session.steps) && session.steps.length);
      });
      // O lançamento automático aplica a mesma exigência da liberação manual.
      if (!trainingDays.length || workoutDays.length !== trainingDays.length) {
        resumo.skipped += 1;
        continue;
      }

      if (bruto.status === "Rascunho") {
        const now = Date.now();
        const previousSnapshot = JSON.stringify(bruto);
        const nextSnapshot = JSON.stringify({ ...bruto, status: "Liberada", updated_at: now });
        const update = await env.DB.prepare("UPDATE training_weeks SET status='Liberada',updated_at=? WHERE athlete_name=? AND week_start=? AND status='Rascunho'")
          .bind(now, athleteName, weekStart).run();
        if (!update.meta.changes) { resumo.skipped += 1; continue; }
        await env.DB.prepare(`INSERT INTO training_week_audit
          (id,athlete_name,week_start,actor_email,action,changed_fields,previous_snapshot,new_snapshot,created_at)
          VALUES (?,?,?,?,?,?,?,?,?)`)
          .bind(crypto.randomUUID(), athleteName, weekStart, "sistema@zonasapp.local", "Semana liberada automaticamente no dia de início", JSON.stringify(["status"]), previousSnapshot, nextSnapshot, now).run();
        resumo.released += 1;
      }

      const preference = await env.DB.prepare(`SELECT COALESCE(NULLIF(profile.integration,''),NULLIF(athlete.integration,''),'Sem integração') AS integration
        FROM athletes athlete LEFT JOIN athlete_profiles profile ON profile.athlete_name=athlete.name
        WHERE athlete.name=? LIMIT 1`).bind(athleteName).first() as { integration?: string } | null;
      const selected = String(preference?.integration ?? "Sem integração");
      const provider = selected === "Garmin" ? PROVIDERS.garmin.id
        : ["Amazfit", "Amazfit / Zepp", "Zepp"].includes(selected) ? PROVIDERS.zepp.id : null;
      if (!provider) { resumo.skipped += 1; continue; }

      const publication = await env.DB.prepare("SELECT status,last_attempt_at FROM training_week_publications WHERE athlete_name=? AND week_start=? AND provider=? LIMIT 1")
        .bind(athleteName, weekStart, provider).first() as { status?: string; last_attempt_at?: number | null } | null;
      if (publication?.status === "sent" || publication?.status === "published") { resumo.skipped += 1; continue; }
      if (publication?.status === "sending" && Date.now() - Number(publication.last_attempt_at || 0) < 30 * 60 * 1000) {
        resumo.skipped += 1;
        continue;
      }

      resumo.attempted += 1;
      const result = await publicarSemanaParaIntegracaoEscolhida(env, request, athleteName, weekStart, workoutDays);
      if (result.status === "sent" || result.status === "published") resumo.sent += 1;
    } catch (error) {
      resumo.errors += 1;
      try {
        await recordApplicationError(env, request, "liberação semanal automática", "weekly_auto_release_failed", 500,
          error instanceof Error ? error : new Error(String(error)));
      } catch { /* a próxima execução de segunda-feira poderá tentar novamente */ }
    }
  }

  console.log("weekly_auto_release", JSON.stringify(resumo));
}

/** Histórico de cada movimento de um relato de dor. */

async function ensurePainReports(env: Env) {
  await ensureTables(env, schema.painReports, schema.painReportUpdates);
}

/** Estados pelos quais um relato caminha, do aviso do aluno até a alta. */
const PAIN_STATUSES = ["Novo", "Em análise", "Verificado", "Resolvido"] as const;

/** Condutas possíveis depois de avaliar uma queixa. */
const CONDUTAS_DE_LESAO = [
  "Segue treinando normalmente",
  "Reduzir carga nesta semana",
  "Pausar e reavaliar",
  "Encaminhar para profissional de saúde",
];

async function registraMovimentoDor(env: Env, reportId: string, actor: string, action: string, note: string | null) {
  await env.DB.prepare(
    "INSERT INTO pain_report_updates (id, report_id, actor_email, action, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), reportId, actor, action, note, Date.now()).run();
}

async function painReportsApi(request: Request, env: Env): Promise<Response> {
  await ensurePainReports(env);
  const url = new URL(request.url);
  const carteira = recorteDaCarteira(carteiraDe(request));

  if (request.method === "GET") {
    const reportId = boundedText(url.searchParams.get("id"), 60);
    if (reportId) {
      /* Buscar por id também precisa do recorte: sem ele, um id conhecido abria
         o relato de um aluno de outro treinador, com todo o histórico junto. */
      const [relato, historico] = await Promise.all([
        env.DB.prepare(`SELECT * FROM pain_reports WHERE id = ? AND ${carteira.clausula} LIMIT 1`).bind(reportId, ...carteira.valores).first(),
        env.DB.prepare(`SELECT pain_report_updates.id, actor_email, action, note, pain_report_updates.created_at
                          FROM pain_report_updates JOIN pain_reports ON pain_reports.id = pain_report_updates.report_id
                         WHERE report_id = ? AND ${carteira.clausula}
                         ORDER BY pain_report_updates.created_at DESC`).bind(reportId, ...carteira.valores).all(),
      ]);
      if (!relato) return Response.json({ error: "report_not_found" }, { status: 404 });
      return Response.json({ report: relato, history: historico.results });
    }
    const athlete = boundedText(url.searchParams.get("athlete"), 120);
    const result = athlete
      ? await env.DB.prepare(`SELECT * FROM pain_reports WHERE athlete_name = ? AND ${carteira.clausula} ORDER BY created_at DESC LIMIT 50`).bind(athlete, ...carteira.valores).all()
      : await env.DB.prepare(`SELECT * FROM pain_reports WHERE ${carteira.clausula} ORDER BY created_at DESC LIMIT 50`).bind(...carteira.valores).all();
    return Response.json({ reports: result.results, statuses: PAIN_STATUSES });
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const acao = boundedText(input.action, 20);
  const actor = normalizedAuthenticatedEmail(request) ?? "sistema";

  // Sem ação, é o registro de um novo relato, como sempre foi.
  if (!acao) {
    const athleteName = boundedText(input.athleteName, 120);
    const bodyArea = boundedText(input.bodyArea, 80);
    const rawIntensity = Number(input.intensity ?? 0);
    const intensity = Math.min(10, Math.max(1, rawIntensity));
    const trainingImpact = boundedText(input.trainingImpact, 120);
    if (!athleteName || !bodyArea || !trainingImpact) return Response.json({ error: "required_fields" }, { status: 400 });
    if (!Number.isInteger(rawIntensity) || rawIntensity < 1 || rawIntensity > 10) return Response.json({ error: "invalid_intensity" }, { status: 400 });
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    await env.DB.prepare(`INSERT INTO pain_reports
      (id, athlete_name, body_area, intensity, training_impact, note, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, athleteName, bodyArea, intensity, trainingImpact, boundedText(input.note, 1000) || null, "Novo", createdAt)
      .run();
    await registraMovimentoDor(env, id, actor, "Relato recebido", `${bodyArea} · intensidade ${intensity}/10 · ${trainingImpact}`);
    return Response.json({ id, createdAt, status: "Novo" }, { status: 201 });
  }

  const reportId = boundedText(input.id, 60);
  if (!reportId) return Response.json({ error: "report_required" }, { status: 400 });
  /* Toda ação por id passa por aqui, então o recorte cabe neste ponto só: sem
     ele, um id conhecido deixaria o treinador agir sobre o relato de um aluno
     de outro — avaliar, encerrar, reabrir. */
  const existente = await env.DB.prepare(`SELECT id, athlete_name, status, reviewed_at FROM pain_reports WHERE id = ? AND ${carteira.clausula} LIMIT 1`).bind(reportId, ...carteira.valores).first() as { id?: string; athlete_name?: string; status?: string; reviewed_at?: number | null } | null;
  if (!existente?.id) return Response.json({ error: "report_not_found" }, { status: 404 });
  const note = boundedText(input.note, 1000);
  const agora = Date.now();

  // Mudar a situação e contar o que aconteceu é um gesto só: o treinador
  // escolhe o estado do caso e escreve o relato daquele momento.
  if (acao === "update") {
    const novoStatus = boundedText(input.status, 30);
    if (!PAIN_STATUSES.includes(novoStatus as typeof PAIN_STATUSES[number])) {
      return Response.json({ error: "invalid_status", allowed: PAIN_STATUSES }, { status: 400 });
    }
    if (!note && novoStatus === existente.status) {
      return Response.json({ error: "nothing_to_record" }, { status: 400 });
    }
    const campos: string[] = ["status = ?"];
    const valores: unknown[] = [novoStatus];
    // Cada situação carimba a sua própria data, para o histórico ficar completo.
    if (novoStatus === "Verificado" && !existente.reviewed_at) { campos.push("reviewed_by = ?", "reviewed_at = ?"); valores.push(actor, agora); }
    if (novoStatus === "Resolvido") { campos.push("resolved_at = ?"); valores.push(agora); }
    if (novoStatus !== "Resolvido") { campos.push("resolved_at = NULL"); }
    if (note) {
      // O relato do encerramento é o desfecho; nos demais estados é a avaliação.
      campos.push(novoStatus === "Resolvido" ? "resolution = ?" : "coach_note = ?");
      valores.push(note);
    }
    await env.DB.prepare(`UPDATE pain_reports SET ${campos.join(", ")} WHERE id = ?`).bind(...valores, reportId).run();
    await registraMovimentoDor(env, reportId, actor, `Situação: ${novoStatus}`, note || null);
    return Response.json({ status: novoStatus, updatedAt: agora });
  }

  /* A avaliação era só um texto escrito de passagem ao trocar a situação. Como
     passo próprio, ela carimba quem avaliou e quando, e registra a conduta —
     que é o que muda o treino da semana. */
  if (acao === "assess") {
    const conduta = boundedText(input.conduct, 60);
    if (!CONDUTAS_DE_LESAO.includes(conduta)) {
      return Response.json({ error: "invalid_conduct", allowed: CONDUTAS_DE_LESAO }, { status: 400 });
    }
    await env.DB.prepare(`UPDATE pain_reports SET
        status = CASE WHEN status = 'Resolvido' THEN status ELSE 'Verificado' END,
        reviewed_by = ?, reviewed_at = ?, assessment_conduct = ?, coach_note = COALESCE(?, coach_note)
      WHERE id = ?`)
      .bind(actor, agora, conduta, note || null, reportId).run();
    await registraMovimentoDor(env, reportId, actor, `Avaliação: ${conduta}`, note || null);
    const depois = await env.DB.prepare("SELECT status FROM pain_reports WHERE id = ? LIMIT 1").bind(reportId).first() as { status?: string } | null;
    return Response.json({ status: depois?.status ?? "Verificado", reviewedAt: agora, conduct: conduta });
  }

  if (acao === "review") {
    await env.DB.prepare("UPDATE pain_reports SET status = 'Verificado', reviewed_by = ?, reviewed_at = ?, coach_note = COALESCE(?, coach_note) WHERE id = ?")
      .bind(actor, agora, note || null, reportId).run();
    await registraMovimentoDor(env, reportId, actor, "Verificado pelo treinador", note || null);
    return Response.json({ status: "Verificado", reviewedAt: agora });
  }

  if (acao === "contact") {
    await env.DB.prepare("UPDATE pain_reports SET status = CASE WHEN status = 'Novo' THEN 'Em análise' ELSE status END, contacted_at = ? WHERE id = ?")
      .bind(agora, reportId).run();
    await registraMovimentoDor(env, reportId, actor, "Contato com o atleta", note || null);
    const atualizado = await env.DB.prepare("SELECT status FROM pain_reports WHERE id = ? LIMIT 1").bind(reportId).first() as { status?: string } | null;
    return Response.json({ status: atualizado?.status ?? existente.status, contactedAt: agora });
  }

  // Liga o relato à semana de treino que foi ajustada por causa dele: é o que
  // permite, meses depois, saber o que mudou no plano e por quê.
  if (acao === "link_week") {
    const weekStart = boundedText(input.weekStart, 10);
    if (!isIsoDate(weekStart)) return Response.json({ error: "invalid_week_start" }, { status: 400 });
    const semana = await env.DB.prepare("SELECT week_start FROM training_weeks WHERE athlete_name = ? AND week_start = ? LIMIT 1")
      .bind(existente.athlete_name, weekStart).first();
    if (!semana) return Response.json({ error: "week_not_found_for_athlete" }, { status: 404 });
    await env.DB.prepare("UPDATE pain_reports SET linked_week_start = ? WHERE id = ?").bind(weekStart, reportId).run();
    await registraMovimentoDor(env, reportId, actor, "Ajuste na planilha", `Semana de ${weekStart}${note ? ` · ${note}` : ""}`);
    return Response.json({ linkedWeekStart: weekStart });
  }

  if (acao === "resolve") {
    if (!note) return Response.json({ error: "resolution_required" }, { status: 400 });
    await env.DB.prepare("UPDATE pain_reports SET status = 'Resolvido', resolution = ?, resolved_at = ? WHERE id = ?")
      .bind(note, agora, reportId).run();
    await registraMovimentoDor(env, reportId, actor, "Resolvido", note);
    return Response.json({ status: "Resolvido", resolvedAt: agora });
  }

  if (acao === "reopen") {
    await env.DB.prepare("UPDATE pain_reports SET status = 'Em análise', resolved_at = NULL WHERE id = ?").bind(reportId).run();
    await registraMovimentoDor(env, reportId, actor, "Reaberto", note || null);
    return Response.json({ status: "Em análise" });
  }

  return Response.json({ error: "unknown_action" }, { status: 400 });
}

async function ensureTrainingFeedbacks(env: Env) {
  await ensureTables(env, schema.trainingFeedbacks);
}

async function studentFeedbacksApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  await ensureTrainingFeedbacks(env);
  // O aluno escrevia e nunca mais via: sem leitura, ele não tem como saber o
  // que já contou ao treinador nem se aquilo foi lido.
  if (request.method === "GET") {
    const result = await env.DB.prepare(
      "SELECT id, week_start, workout_day, feeling, note, status, created_at, reviewed_at FROM training_feedbacks WHERE athlete_name = ? ORDER BY created_at DESC LIMIT 30",
    ).bind(athleteName).all();
    return Response.json({ feedbacks: result.results });
  }
  if(request.method!=="POST")return new Response("Method not allowed",{status:405});
  const input=await request.json() as Record<string,unknown>;
  const feeling=boundedText(input.feeling,30);const note=boundedText(input.note,500);const weekStart=boundedText(input.weekStart,10);const workoutDay=boundedText(input.workoutDay,12);
  if(!["Muito bem","Cansado","Sentiu dor"].includes(feeling))return Response.json({error:"invalid_feeling"},{status:400});
  if(weekStart&&!isIsoDate(weekStart))return Response.json({error:"invalid_week_start"},{status:400});
  const id=crypto.randomUUID();const now=Date.now();
  await env.DB.prepare("INSERT INTO training_feedbacks (id,athlete_name,week_start,workout_day,feeling,note,status,created_at,reviewed_at) VALUES (?,?,?,?,?,?,?, ?,NULL)").bind(id,athleteName,weekStart||null,workoutDay||null,feeling,note||null,"Novo",now).run();
  return Response.json({id,status:"Novo",createdAt:now},{status:201});
}

async function feedbacksApi(request: Request, env: Env): Promise<Response> {
  const carteira = recorteDaCarteira(carteiraDe(request));
  await ensureTrainingFeedbacks(env);
  if(request.method==="GET"){
    const result=await env.DB.prepare(`SELECT * FROM training_feedbacks WHERE ${carteira.clausula} ORDER BY CASE status WHEN 'Novo' THEN 0 ELSE 1 END, created_at DESC LIMIT 100`).bind(...carteira.valores).all();
    return Response.json({feedbacks:result.results});
  }
  if(request.method==="POST"){
    const input=await request.json() as Record<string,unknown>;const id=boundedText(input.id,80);const status=boundedText(input.status,20);
    if(!id||status!=="Revisado")return Response.json({error:"invalid_review"},{status:400});
    const result=await env.DB.prepare(`UPDATE training_feedbacks SET status='Revisado', reviewed_at=? WHERE id=? AND status='Novo' AND ${carteira.clausula}`).bind(Date.now(),id,...carteira.valores).run();
    return Response.json({id,status:"Revisado",updated:result.success!==false});
  }
  return new Response("Method not allowed",{status:405});
}

/**
 * Acrescenta colunas que faltam a uma tabela já existente.
 *
 * O esquema é garantido em runtime por `CREATE TABLE IF NOT EXISTS`, que não
 * altera uma tabela que já existe. Sem isto, um banco em uso continuaria com o
 * formato antigo depois de uma atualização. Só adiciona, nunca remove nem
 * reescreve — os registros gravados permanecem intactos.
 */
async function ensureColumns(env: Env, table: string, columns: Record<string, string>): Promise<void> {
  const consulta = env.DB.prepare(`PRAGMA table_info(${table})`);
  // Bancos que não expõem PRAGMA (os dublês dos testes) não têm o que reparar.
  if (typeof consulta.all !== "function") return;
  const info = await consulta.all();
  const existentes = new Set((info.results as Array<{ name?: string }>).map(row => String(row.name)));
  const faltando = Object.entries(columns).filter(([nome]) => !existentes.has(nome));
  if (!faltando.length) return;
  await env.DB.batch(faltando.map(([nome, tipo]) =>
    env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${nome} ${tipo}`)));
}

async function ensureWorkoutExecutions(env: Env) {
  await ensureTables(env, schema.workoutExecutions);
  await ensureColumns(env, "workout_executions", {
    coach_note: "TEXT",
    coach_reviewed_at: "INTEGER",
    coach_reviewed_by: "TEXT",
  });
}

const executionWithPlanColumns = `workout_executions.*, (SELECT sessions FROM training_weeks tw
  WHERE tw.athlete_name=workout_executions.athlete_name AND tw.week_start=workout_executions.week_start LIMIT 1) AS planned_sessions`;

function executionWithResult(row: unknown) {
  const {planned_sessions,...execution}=object(row);
  const result=parseActivityResult(execution.activity_result);
  let savedSteps:unknown=[];
  try {savedSteps=object(object(JSON.parse(String(planned_sessions??"{}")))[String(execution.workout_day)]).steps;} catch { /* plano histórico indisponível */ }
  const planned=expandStages(savedSteps);
  const stages=result?.stages.length?result.stages.map((stage,index)=>{
    const saved=planned[index];
    if(result.workoutMatch==='workout-id'||Number(result.mappingVersion)>=5||!saved?.zone||planned.length!==result.stages.length||saved.label!==stage.label||saved.seconds!==stage.seconds||saved.meters!==stage.meters)return stage;
    if(stage.zone&&stage.zone.toLowerCase()!==saved.zone.toLowerCase())return stage;
    return {...stage,zone:stage.zone??saved.zone,paceFastSeconds:stage.paceFastSeconds??saved.paceFastSeconds,paceSlowSeconds:stage.paceSlowSeconds??saved.paceSlowSeconds};
  }):planned;
  const summary={...result?.summary,
    durationSeconds:result?.summary.durationSeconds||result?.summary.movingSeconds||Number(execution.actual_minutes)*60||undefined,
    distanceMeters:result?.summary.distanceMeters||Number(execution.actual_km)*1000||undefined,
    paceSeconds:result?.summary.paceSeconds||Number(execution.average_pace_seconds)||undefined};
  const analysis=execution.status!=="Não realizado"?calculateWorkoutAccuracy(stages,summary,{plannedMinutes:Number(execution.planned_minutes)||null,plannedKm:Number(execution.planned_km)||null},result?.workoutPaceEvidence):null;
  const mapped=stages.filter(stage=>"metrics" in stage&&stage.metrics).length;
  const accuracy_note=analysis?`${analysis.note} Etapas identificadas: ${mapped} de ${stages.length}.`:null;
  return { ...execution, ...(analysis?{correct_percentage:analysis.correct,wrong_percentage:analysis.wrong,classification:analysis.classification,accuracy_precision:analysis.precision}:{}), accuracy_note, activity_result: result?{...result,stages:result.stages.length?stages:result.stages}:null };
}

async function studentWorkoutExecutionsApi(request: Request, env: Env, athleteName: string): Promise<Response> {
  await ensureWorkoutExecutions(env);
  if (request.method === "GET") {
    const url = new URL(request.url);
    const dias = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 7));
    const desde = Date.now() - dias * 86_400_000;
    const result = await env.DB.prepare(
      `SELECT ${executionWithPlanColumns} FROM workout_executions WHERE athlete_name = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 30`,
    ).bind(athleteName, desde).all();
    return Response.json({ executions: result.results.map(executionWithResult), days: dias });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const weekStart = boundedText(input.weekStart, 10); const workoutDay = boundedText(input.workoutDay, 12);
  const acao = boundedText(input.action, 20) || "complete";
  const note = boundedText(input.note, 400);
  if (!isIsoDate(weekStart) || !workoutDay) return Response.json({ error: "workout_reference_required" }, { status: 400 });

  const week = await env.DB.prepare("SELECT sessions FROM training_weeks WHERE athlete_name = ? AND week_start = ? AND status = 'Liberada' LIMIT 1").bind(athleteName, weekStart).first() as {sessions?:string}|null;
  if (!week?.sessions) return Response.json({ error: "released_workout_not_found" }, { status: 404 });
  let session: Record<string, unknown> | undefined;
  try { session = (JSON.parse(week.sessions) as Record<string, Record<string, unknown>>)[workoutDay]; } catch { return Response.json({ error: "invalid_workout_plan" }, { status: 409 }); }
  if (!session || session.removed) return Response.json({ error: "planned_session_not_found" }, { status: 404 });

  const plannedMinutesValue = Number(session.durationMinutes); const plannedKmValue = Number(session.estimatedKm);
  const plannedMinutes = Number.isFinite(plannedMinutesValue) && plannedMinutesValue > 0 ? plannedMinutesValue : null;
  const plannedKm = Number.isFinite(plannedKmValue) && plannedKmValue > 0 ? plannedKmValue : null;
  const now = Date.now();

  // Um treino não realizado é informação tão útil quanto um concluído: o
  // treinador precisa saber o que não aconteceu para ajustar a semana.
  if (acao === "skip") {
    const id = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO workout_executions
      (id,athlete_name,week_start,workout_day,planned_minutes,planned_km,actual_minutes,actual_km,correct_percentage,wrong_percentage,classification,source,created_at,status,note,average_heart_rate,average_pace_seconds,external_activity_id)
      VALUES (?,?,?,?,?,?,NULL,NULL,0,100,'Não realizado','Manual',?,'Não realizado',?,NULL,NULL,NULL)`)
      .bind(id, athleteName, weekStart, workoutDay, plannedMinutes, plannedKm === null ? null : String(plannedKm), now, note || null).run();
    return Response.json({ id, status: "Não realizado", classification: "Não realizado", correct: 0, wrong: 100, plannedMinutes, plannedKm, note: note || null, source: "Manual", createdAt: now }, { status: 201 });
  }

  let actualMinutes = Number(input.actualMinutes);
  let actualKm = Number(input.actualKm);
  let heartRate: number | null = null;
  let paceSeconds: number | null = null;
  let externalId: string | null = null;
  let source = "Manual";

  // Quando o atleta tem integração conectada, a atividade importada daquele dia
  // preenche o que ele não digitou — e traz ritmo e frequência cardíaca, que o
  // formulário manual não tem como capturar.
  await ensureIntegrationTables(env);
  const importada = await env.DB.prepare(
    `SELECT external_activity_id, provider, distance_meters, moving_seconds, average_heart_rate, average_pace_seconds, activity_result
       FROM external_activities
      WHERE athlete_name = ? AND matched_week_start = ? AND matched_workout_day = ?
      ORDER BY started_at DESC LIMIT 1`,
  ).bind(athleteName, weekStart, workoutDay).first() as {
    external_activity_id?: string; provider?: string; distance_meters?: number;
    moving_seconds?: number; average_heart_rate?: number; average_pace_seconds?: number; activity_result?: string;
  } | null;

  if (importada) {
    externalId = importada.external_activity_id ?? null;
    heartRate = importada.average_heart_rate ?? null;
    paceSeconds = importada.average_pace_seconds ?? null;
    source = importada.provider ?? "Integração";
    if (!Number.isFinite(actualMinutes) || actualMinutes <= 0) {
      actualMinutes = Number(importada.moving_seconds ?? 0) / 60;
    }
    if (!Number.isFinite(actualKm) || actualKm <= 0) {
      actualKm = Number(importada.distance_meters ?? 0) / 1000;
    }
  }

  const prior = externalId ? await env.DB.prepare("SELECT * FROM workout_executions WHERE athlete_name=? AND source=? AND external_activity_id=? LIMIT 1")
    .bind(athleteName, source, externalId).first() as { id?: string } | null : null;
  if (prior && !Number(input.actualMinutes) && !Number(input.actualKm) && !note) {
    const execution = executionWithResult({...prior,planned_sessions:week.sessions});
    const saved = object(execution);
    return Response.json({ ...execution, status: "Concluído", correct: saved.correct_percentage, wrong: saved.wrong_percentage,
      measured: saved.accuracy_precision !== "none", precision:saved.accuracy_precision, fromIntegration: true,
      actualMinutes: saved.actual_minutes, actualKm: saved.actual_km, averageHeartRate: saved.average_heart_rate,
      averagePaceSeconds: saved.average_pace_seconds, createdAt: saved.created_at });
  }

  const safeActualMinutes = Number.isFinite(actualMinutes) && actualMinutes > 0 && actualMinutes <= 1440 ? Math.round(actualMinutes*100)/100 : null;
  const safeActualKm = Number.isFinite(actualKm) && actualKm > 0 && actualKm <= 500 ? Math.round(actualKm * 100) / 100 : null;

  // Concluir sem número continua valendo: registra a conclusão e deixa claro
  // que não houve como medir, em vez de recusar o registro por completo.
  const resolved = await treinoResolvido(env,athleteName,weekStart,workoutDay,false);
  const importedResult = parseActivityResult(importada?.activity_result);
  const analysis = calculateWorkoutAccuracy(importedResult?.stages.length ? importedResult.stages : expandStages(resolved.treino?.steps ?? session.steps),
    {durationSeconds:safeActualMinutes? safeActualMinutes*60:undefined,distanceMeters:safeActualKm?safeActualKm*1000:undefined}, {plannedMinutes,plannedKm},importedResult?.workoutPaceEvidence);
  const temMedida=analysis.measured;

  if (safeActualMinutes !== null && safeActualKm !== null && paceSeconds === null) {
    paceSeconds = Math.round((safeActualMinutes * 60) / safeActualKm);
  }

  const id = prior?.id ?? crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO workout_executions
    (id,athlete_name,week_start,workout_day,planned_minutes,planned_km,actual_minutes,actual_km,correct_percentage,wrong_percentage,classification,source,created_at,status,note,average_heart_rate,average_pace_seconds,external_activity_id,activity_result)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'Concluído',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    actual_minutes=excluded.actual_minutes,actual_km=excluded.actual_km,correct_percentage=excluded.correct_percentage,
    wrong_percentage=excluded.wrong_percentage,classification=excluded.classification,note=excluded.note,activity_result=excluded.activity_result`)
    .bind(id, athleteName, weekStart, workoutDay, plannedMinutes, plannedKm === null ? null : String(plannedKm),
          safeActualMinutes, safeActualKm === null ? null : String(safeActualKm),
          analysis.correct, analysis.wrong, analysis.classification, source, now,
          note || null, heartRate, paceSeconds, externalId, importada?.activity_result ?? null).run();

  return Response.json({
    id, status: "Concluído", ...analysis, measured: Boolean(temMedida),
    plannedMinutes, plannedKm, actualMinutes: safeActualMinutes, actualKm: safeActualKm,
    averageHeartRate: heartRate, averagePaceSeconds: paceSeconds,
    source, fromIntegration: Boolean(importada), note: note || null, createdAt: now,
    activity_result: importedResult,
  }, { status: 201 });
}

async function workoutMessagesApi(request: Request, env: Env, student?: string): Promise<Response> {
  await ensureTables(env, schema.workoutMessages, schema.workoutExecutions);
  if (!["GET","POST"].includes(request.method)) return new Response("Method not allowed", {status:405});
  const input = request.method === "POST" ? await request.json() as Record<string,unknown> : {};
  const id = boundedText(input.executionId ?? new URL(request.url).searchParams.get("executionId"),100);
  const execution = await env.DB.prepare("SELECT id,athlete_name,coach_note,coach_reviewed_at,created_at FROM workout_executions WHERE id=? LIMIT 1").bind(id).first<Record<string,unknown>>();
  if (!execution || (student && execution.athlete_name !== student)) return Response.json({error:"execution_not_found"},{status:404});
  if (!student) { const forbidden = await foraDaCarteira(env,request,String(execution.athlete_name)); if(forbidden)return forbidden; }
  if (request.method === "POST") {
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (!message || message.length>2000) return Response.json({error:"invalid_message"},{status:400});
    const statements = [env.DB.prepare("INSERT INTO workout_messages (id,execution_id,author_role,body,created_at) VALUES (?,?,?,?,?)").bind(crypto.randomUUID(),id,student?"student":"coach",message,Date.now())];
    statements.push(env.DB.prepare(student?"UPDATE workout_executions SET last_message_role='student',last_message_at=?,coach_reviewed_at=NULL,coach_reviewed_by=NULL WHERE id=?":"UPDATE workout_executions SET last_message_role='coach',last_message_at=? WHERE id=?").bind(Date.now(),id));
    await env.DB.batch(statements);
  }
  const rows = await env.DB.prepare("SELECT id,author_role,body,created_at FROM workout_messages WHERE execution_id=? ORDER BY created_at,id").bind(id).all();
  const legacy = execution.coach_note ? [{id:"legacy",author_role:"coach",body:execution.coach_note,created_at:execution.coach_reviewed_at ?? execution.created_at}] : [];
  return Response.json({messages:[...legacy,...rows.results]});
}

async function workoutExecutionsApi(request: Request, env: Env): Promise<Response> {
  const carteira = recorteDaCarteira(carteiraDe(request));
  await ensureWorkoutExecutions(env);
  if (request.method === "POST") {
    const input = await request.json() as Record<string, unknown>;
    const id = boundedText(input.id, 100);
    const action = boundedText(input.action, 20);
    const coachNote = boundedText(input.coachNote, 2000);
    if (!id || !["comment", "review", "reopen"].includes(action)) {
      return Response.json({ error: "invalid_review_action" }, { status: 400 });
    }
    const row = await env.DB.prepare(`SELECT id, athlete_name FROM workout_executions
      WHERE id=? AND ${carteira.clausula} LIMIT 1`).bind(id, ...carteira.valores).first() as { id?: string; athlete_name?: string } | null;
    if (!row) return Response.json({ error: "execution_not_found" }, { status: 404 });
    const fora = await foraDaCarteira(env, request, String(row.athlete_name || ""));
    if (fora) return fora;
    const actor = normalizedAuthenticatedEmail(request) ?? "treinador";
    if (action === "review") {
      await env.DB.prepare("UPDATE workout_executions SET coach_note=?, coach_reviewed_at=?, coach_reviewed_by=? WHERE id=?")
        .bind(coachNote || null, Date.now(), actor, id).run();
    } else if (action === "reopen") {
      await env.DB.prepare("UPDATE workout_executions SET coach_reviewed_at=NULL, coach_reviewed_by=NULL WHERE id=?")
        .bind(id).run();
    } else {
      await env.DB.prepare("UPDATE workout_executions SET coach_note=? WHERE id=?")
        .bind(coachNote || null, id).run();
    }
    const updated = await env.DB.prepare(`SELECT ${executionWithPlanColumns} FROM workout_executions WHERE id=? LIMIT 1`).bind(id).first();
    return Response.json({ execution: executionWithResult(updated) });
  }
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const result = await env.DB.prepare(`SELECT ${executionWithPlanColumns} FROM workout_executions WHERE ${carteira.clausula} ORDER BY created_at DESC LIMIT 100`).bind(...carteira.valores).all();
  return Response.json({ executions: result.results.map(executionWithResult) });
}

async function integrationOverviewApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureTables(env, schema.athletes, schema.athleteProfiles, schema.athleteAccess, schema.workoutExecutions, schema.externalIntegrations, schema.externalActivities);
  const alunos = recorteDeAlunos(carteiraDe(request));
  const result = await env.DB.prepare(`SELECT athletes.name AS athlete_name,
    COALESCE(athlete_profiles.integration, athletes.integration, 'Sem integração') AS integration,
    COALESCE(athlete_access.status, 'Não liberado') AS access_status,
    (SELECT source FROM workout_executions WHERE workout_executions.athlete_name = athletes.name ORDER BY created_at DESC LIMIT 1) AS last_source,
    (SELECT created_at FROM workout_executions WHERE workout_executions.athlete_name = athletes.name ORDER BY created_at DESC LIMIT 1) AS last_import_at,
    (SELECT status FROM external_integrations WHERE external_integrations.athlete_name = athletes.name AND provider='Garmin' LIMIT 1) AS garmin_status,
    (SELECT last_sync_at FROM external_integrations WHERE external_integrations.athlete_name = athletes.name AND provider='Garmin' LIMIT 1) AS garmin_last_sync_at,
    (SELECT last_import_attempt_at FROM external_integrations WHERE external_integrations.athlete_name = athletes.name AND provider='Garmin' LIMIT 1) AS garmin_last_attempt_at,
    (SELECT last_import_error FROM external_integrations WHERE external_integrations.athlete_name = athletes.name AND provider='Garmin' LIMIT 1) AS garmin_error,
    (SELECT COUNT(*) FROM external_activities WHERE external_activities.athlete_name = athletes.name AND provider='Garmin') AS garmin_activity_count,
    (SELECT MAX(started_at) FROM external_activities WHERE external_activities.athlete_name = athletes.name AND provider='Garmin') AS garmin_last_activity_at,
    (SELECT COUNT(*) FROM workout_executions WHERE workout_executions.athlete_name = athletes.name AND source='Garmin') AS garmin_linked_count,
    (SELECT status FROM external_integrations WHERE external_integrations.athlete_name = athletes.name AND provider='Strava' LIMIT 1) AS strava_status,
    (SELECT last_sync_at FROM external_integrations WHERE external_integrations.athlete_name = athletes.name AND provider='Strava' LIMIT 1) AS strava_last_sync_at,
    (SELECT last_import_error FROM external_integrations WHERE external_integrations.athlete_name = athletes.name AND provider='Strava' LIMIT 1) AS strava_error,
    (SELECT COUNT(*) FROM external_activities WHERE external_activities.athlete_name = athletes.name AND provider='Strava') AS strava_activity_count
    FROM athletes
    LEFT JOIN athlete_profiles ON athlete_profiles.athlete_name = athletes.name
    LEFT JOIN athlete_access ON athlete_access.athlete_name = athletes.name
    WHERE ${alunos.clausula || "1=1"}
    ORDER BY athletes.name ASC`).bind(...alunos.valores).all();
  const integrations = result.results.map((row:any) => {
    const garminPreferred = row.integration === "Garmin";
    const stravaPreferred = row.integration === "Strava";
    const status = !garminPreferred && stravaPreferred ? row.strava_status === "Conectado" ? row.strava_error ? `Erro: ${String(row.strava_error)}` : Number(row.strava_activity_count) ? "Conectado · atividades recebidas" : "Conectado · aguardando atividade" : row.strava_status === "Reconectar" ? "Reconectar Strava" : "Strava não conectado"
      : !garminPreferred ? (row.integration === "Sem integração" ? "Sem integração" : row.last_source && row.last_source !== "Manual" ? "Sincronizado" : "Aguardando autorização")
      : row.garmin_status === "Conectado" ? row.garmin_error ? `Erro: ${String(row.garmin_error)}` : row.garmin_last_attempt_at && Date.now() - Number(row.garmin_last_attempt_at) < 3 * 60_000 ? "Consultando Garmin" : Number(row.garmin_activity_count) ? Number(row.garmin_last_activity_at) && Date.now() - Number(row.garmin_last_activity_at) > 30 * 86_400_000 ? "Conectado · sem atividade recente" : `Atividades recebidas · ${Number(row.garmin_linked_count) || 0} treino(s) vinculado(s)` : "Conectado · aguardando atividade"
      : row.garmin_status === "Reconectar" ? "Reconectar Garmin" : row.garmin_status === "Desconectado" ? "Garmin desconectado" : "Garmin não conectado";
    return { ...row, connection_status: status, last_import_at: garminPreferred ? row.garmin_last_attempt_at : stravaPreferred ? row.strava_last_sync_at : row.last_import_at };
  });
  return Response.json({ integrations });
}

async function integrationReadinessApi(request:Request,env:Env):Promise<Response>{
  if(request.method!=="GET")return new Response("Method not allowed",{status:405});
  const garminCredentials=Boolean(env.STRAVA_TOKEN_ENCRYPTION_KEY);
  const strava = await providerCredentials(env, PROVIDERS.strava);
  const stravaConfigured = Boolean(strava.clientId && strava.clientSecret && env.STRAVA_TOKEN_ENCRYPTION_KEY);
  const zeppCredentials=Boolean(env.ZEPP_APP_ID&&env.ZEPP_APP_SECRET&&env.ZEPP_WEBHOOK_SECRET);
  return Response.json({providers:[
    {id:"garmin",name:"Garmin Connect",credentialsConfigured:garminCredentials,receiveActivities:garminCredentials,sendStructuredWorkouts:garminCredentials,automaticReturn:garminCredentials,pollIntervalMinutes:10,status:garminCredentials?"Conexão direta Garmin Connect":"Chave de proteção ausente"},
    {id:"strava",name:"Strava",credentialsConfigured:stravaConfigured,receiveActivities:stravaConfigured,sendStructuredWorkouts:false,status:stravaConfigured?"Credenciais configuradas":"Aguardando credenciais do aplicativo"},
    {id:"amazfit",name:"Amazfit / Zepp",credentialsConfigured:zeppCredentials,receiveActivities:false,sendStructuredWorkouts:false,status:!zeppCredentials?"Cadastro oficial necessário":"Aplicativo Zepp em preparação"}
  ]});
}

const currentReferenceMonth = () => new Date().toISOString().slice(0, 7);

async function ensureFinancial(env: Env) {
  await ensureTables(env, schema.financialSettings, schema.studentPayments, schema.priceClasses, schema.athletes);
}

async function financialApi(request:Request,env:Env):Promise<Response>{
  const alunos = recorteDeAlunos(carteiraDe(request));
  const carteira = recorteDaCarteira(carteiraDe(request));
  await ensureFinancial(env);const url=new URL(request.url);const month=boundedText(url.searchParams.get("month"),7)||currentReferenceMonth();
  if(request.method==="GET"){
    const comprovante=boundedText(url.searchParams.get("receipt"),120);
    if(comprovante){
      const linha=await env.DB.prepare(`SELECT receipt_image,receipt_note,receipt_added_at FROM student_payments WHERE athlete_name=? AND reference_month=? AND ${carteira.clausula} LIMIT 1`).bind(comprovante,month).first();
      return Response.json({receipt:linha??null});
    }
    const [settings,payments,classes]=await Promise.all([
      env.DB.prepare("SELECT * FROM financial_settings WHERE id='default' LIMIT 1").first(),
      /* `receipt_image` fica de fora da lista: são centenas de KB por linha e a
         tela só precisa saber que existe. A imagem vem quando for aberta. */
      env.DB.prepare(`SELECT athletes.name AS athlete_name,athletes.price_class,athlete_access.status AS access_status,student_payments.id,student_payments.reference_month,student_payments.amount_cents,student_payments.due_date,student_payments.status,student_payments.paid_at,student_payments.receipt_note,student_payments.receipt_added_at,(student_payments.receipt_image IS NOT NULL) AS has_receipt FROM athletes LEFT JOIN athlete_access ON athlete_access.athlete_name=athletes.name LEFT JOIN student_payments ON student_payments.athlete_name=athletes.name AND student_payments.reference_month=? WHERE ${alunos.clausula ? `${alunos.clausula} AND ` : ''}COALESCE(athlete_access.status,'Ativo')<>'Bloqueado' AND athletes.archived_at IS NULL ORDER BY athletes.name`).bind(month, ...alunos.valores).all(),
      env.DB.prepare("SELECT id,name,amount_cents,due_day FROM price_classes ORDER BY amount_cents DESC,name").all(),
    ]);
    return Response.json({month,settings:settings??null,payments:payments.results,classes:classes.results});
  }
  if(request.method!=="POST")return new Response("Method not allowed",{status:405});const input=await request.json() as Record<string,unknown>;const action=boundedText(input.action,30);const now=Date.now();
  if(action==="save_settings"){
    const amount=Number(input.defaultAmount);const dueDay=Number(input.dueDay);const pixKey=boundedText(input.pixKey,180);const pixName=boundedText(input.pixName,120);
    if(!Number.isFinite(amount)||amount<=0||amount>10000||!Number.isInteger(dueDay)||dueDay<1||dueDay>28)return Response.json({error:"invalid_financial_settings"},{status:400});
    await env.DB.prepare("INSERT INTO financial_settings (id,pix_key,pix_name,default_amount_cents,due_day,updated_at) VALUES ('default',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET pix_key=excluded.pix_key,pix_name=excluded.pix_name,default_amount_cents=excluded.default_amount_cents,due_day=excluded.due_day,updated_at=excluded.updated_at").bind(pixKey||null,pixName||null,Math.round(amount*100),dueDay,now).run();return Response.json({saved:true});
  }
  if(action==="generate_month"){
    const settings=await env.DB.prepare("SELECT default_amount_cents,due_day FROM financial_settings WHERE id='default'").first() as {default_amount_cents?:number;due_day?:number}|null;
    if(!settings)return Response.json({error:"settings_required"},{status:409});
    const referenceMonth=boundedText(input.referenceMonth,7)||month;
    if(!/^\d{4}-\d{2}$/.test(referenceMonth))return Response.json({error:"invalid_month"},{status:400});

    /* Três alcances, uma geração só. O valor raramente é igual para todo mundo:
       cada aluno recebe o da sua classe e, sem classe, o padrão. Cobrança que
       já existe no mês nunca é tocada — é lá que mora a negociação individual. */
    const alcance=boundedText(input.scope,20)||"all";
    const classeAlvo=boundedText(input.className,60);
    const escolhidos=Array.isArray(input.athletes)?input.athletes.map(nome=>boundedText(nome,120)).filter(Boolean):[];
    if(alcance==="class"&&!classeAlvo)return Response.json({error:"class_required"},{status:400});
    if(alcance==="athletes"&&!escolhidos.length)return Response.json({error:"athletes_required"},{status:400});

    /* Gerar cobrança para o aluno de outro treinador seria pior que apenas
       vê-lo: cria dívida no nome dele, na carteira errada. */
    const filtros=["COALESCE(athlete_access.status,'Ativo')<>'Bloqueado'","athletes.archived_at IS NULL"];
    const valores:string[]=[];
    if(alunos.clausula){filtros.push(alunos.clausula);valores.push(...alunos.valores)}
    if(alcance==="class"){filtros.push("athletes.price_class = ?");valores.push(classeAlvo)}
    if(alcance==="athletes"){filtros.push(`athletes.name IN (${escolhidos.map(()=>"?").join(",")})`);valores.push(...escolhidos)}
    const alvos=await env.DB.prepare(`SELECT athletes.name, athletes.price_class FROM athletes LEFT JOIN athlete_access ON athlete_access.athlete_name=athletes.name WHERE ${filtros.join(" AND ")}`).bind(...valores).all();

    const classes=await env.DB.prepare("SELECT name, amount_cents, due_day FROM price_classes").all();
    const porClasse=new Map((classes.results as Array<{name:string;amount_cents:number;due_day:number}>).map(item=>[item.name,item]));
    const aGerar=(alvos.results as Array<{name:string;price_class?:string|null}>).map(aluno=>{
      const classe=aluno.price_class?porClasse.get(aluno.price_class):undefined;
      const valor=classe?classe.amount_cents:Number(settings.default_amount_cents);
      const dia=classe?classe.due_day:Number(settings.due_day);
      return {nome:aluno.name,valor,vencimento:`${referenceMonth}-${String(dia).padStart(2,"0")}`};
    });
    if(!aGerar.length)return Response.json({generated:0,scope:alcance});
    await env.DB.batch(aGerar.map(linha=>env.DB.prepare("INSERT OR IGNORE INTO student_payments (id,athlete_name,reference_month,amount_cents,due_date,status,paid_at,updated_at) VALUES (?,?,?,?,?,'Pendente',NULL,?)")
      .bind(crypto.randomUUID(),linha.nome,referenceMonth,linha.valor,linha.vencimento,now)));
    return Response.json({generated:aGerar.length,scope:alcance});
  }
  if(action==="update_payment"){
    const athleteName=boundedText(input.athleteName,120);const referenceMonth=boundedText(input.referenceMonth,7);const status=boundedText(input.status,20);const amount=Number(input.amount);const dueDate=boundedText(input.dueDate,10);if(!athleteName||!/^\d{4}-\d{2}$/.test(referenceMonth)||!["Pendente","Pago"].includes(status)||!Number.isFinite(amount)||amount<=0||!isIsoDate(dueDate))return Response.json({error:"invalid_payment"},{status:400});await env.DB.prepare("INSERT INTO student_payments (id,athlete_name,reference_month,amount_cents,due_date,status,paid_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(athlete_name,reference_month) DO UPDATE SET amount_cents=excluded.amount_cents,due_date=excluded.due_date,status=excluded.status,paid_at=excluded.paid_at,updated_at=excluded.updated_at").bind(crypto.randomUUID(),athleteName,referenceMonth,Math.round(amount*100),dueDate,status,status==="Pago"?now:null,now).run();return Response.json({saved:true});
  }
  if(action==="delete_payment"){
    const athleteName=boundedText(input.athleteName,120);const referenceMonth=boundedText(input.referenceMonth,7);
    if(!athleteName||!/^\d{4}-\d{2}$/.test(referenceMonth))return Response.json({error:"invalid_payment"},{status:400});
    await env.DB.prepare("DELETE FROM student_payments WHERE athlete_name=? AND reference_month=?").bind(athleteName,referenceMonth).run();
    return Response.json({deleted:true});
  }
  if(action==="save_class"){
    const id=boundedText(input.classId,40)||crypto.randomUUID();
    const name=boundedText(input.name,60);const amount=Number(input.amount);const dueDay=Number(input.dueDay);
    if(name.length<2)return Response.json({error:"class_name_too_short"},{status:400});
    if(!Number.isFinite(amount)||amount<=0||amount>10000||!Number.isInteger(dueDay)||dueDay<1||dueDay>28)return Response.json({error:"invalid_financial_settings"},{status:400});
    const conflito=await env.DB.prepare("SELECT id FROM price_classes WHERE name=? AND id<>? LIMIT 1").bind(name,id).first();
    if(conflito)return Response.json({error:"class_name_already_used"},{status:409});
    await env.DB.prepare("INSERT INTO price_classes (id,name,amount_cents,due_day,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,amount_cents=excluded.amount_cents,due_day=excluded.due_day,updated_at=excluded.updated_at")
      .bind(id,name,Math.round(amount*100),dueDay,now).run();
    return Response.json({saved:true,id,name});
  }
  if(action==="delete_class"){
    const id=boundedText(input.classId,40);
    if(!id)return Response.json({error:"class_required"},{status:400});
    const classe=await env.DB.prepare("SELECT name FROM price_classes WHERE id=? LIMIT 1").bind(id).first() as {name?:string}|null;
    if(!classe?.name)return Response.json({error:"class_not_found"},{status:404});
    /* Apagar a classe não pode deixar aluno apontando para o vazio: quem estava
       nela volta ao valor padrão, e isso é dito na tela antes de confirmar. */
    const usando=await env.DB.prepare("SELECT COUNT(*) AS total FROM athletes WHERE price_class=?").bind(classe.name).first() as {total?:number}|null;
    await env.DB.batch([
      env.DB.prepare("UPDATE athletes SET price_class=NULL WHERE price_class=?").bind(classe.name),
      env.DB.prepare("DELETE FROM price_classes WHERE id=?").bind(id),
    ]);
    return Response.json({deleted:true,alunosAfetados:Number(usando?.total??0)});
  }
  if(action==="assign_class"){
    const athleteName=boundedText(input.athleteName,120);const name=boundedText(input.name,60);
    if(!athleteName)return Response.json({error:"athlete_required"},{status:400});
    if(name){
      const existe=await env.DB.prepare("SELECT id FROM price_classes WHERE name=? LIMIT 1").bind(name).first();
      if(!existe)return Response.json({error:"class_not_found"},{status:404});
    }
    await env.DB.prepare("UPDATE athletes SET price_class=? WHERE name=?").bind(name||null,athleteName).run();
    return Response.json({assigned:true,athleteName,name:name||null});
  }
  if(action==="save_receipt"||action==="remove_receipt"){
    const athleteName=boundedText(input.athleteName,120);const referenceMonth=boundedText(input.referenceMonth,7);
    if(!athleteName||!/^\d{4}-\d{2}$/.test(referenceMonth))return Response.json({error:"invalid_payment"},{status:400});
    if(action==="remove_receipt"){
      await env.DB.prepare("UPDATE student_payments SET receipt_image=NULL,receipt_note=NULL,receipt_added_at=NULL,updated_at=? WHERE athlete_name=? AND reference_month=?").bind(now,athleteName,referenceMonth).run();
      return Response.json({removed:true});
    }
    /* A imagem chega já reduzida pelo navegador. O teto aqui é a última linha
       de defesa: uma linha do D1 não comporta um arquivo grande, e sem limite
       um comprovante mal comprimido derrubaria a gravação inteira. */
    const imagem=typeof input.image==="string"?input.image:"";
    if(!imagem.startsWith("data:image/")||imagem.length>420_000)return Response.json({error:"invalid_receipt"},{status:400});
    const nota=boundedText(input.note,200);
    const alvo=await env.DB.prepare("SELECT id FROM student_payments WHERE athlete_name=? AND reference_month=? LIMIT 1").bind(athleteName,referenceMonth).first();
    if(!alvo)return Response.json({error:"payment_not_found"},{status:404});
    await env.DB.prepare("UPDATE student_payments SET receipt_image=?,receipt_note=?,receipt_added_at=?,updated_at=? WHERE athlete_name=? AND reference_month=?")
      .bind(imagem,nota||null,now,now,athleteName,referenceMonth).run();
    return Response.json({saved:true});
  }
  return Response.json({error:"invalid_action"},{status:400});
}

async function studentFinancialApi(request:Request,env:Env,athleteName:string):Promise<Response>{if(request.method!=="GET")return new Response("Method not allowed",{status:405});await ensureFinancial(env);const [settings,payment]=await Promise.all([env.DB.prepare("SELECT pix_key,pix_name FROM financial_settings WHERE id='default' LIMIT 1").first(),env.DB.prepare("SELECT reference_month,amount_cents,due_date,status,paid_at FROM student_payments WHERE athlete_name=? ORDER BY reference_month DESC LIMIT 1").bind(athleteName).first()]);return Response.json({settings:settings??null,payment:payment??null})}

const bytesToBase64 = (bytes:Uint8Array) => btoa(String.fromCharCode(...bytes));
const base64ToBytes = (value:string) => Uint8Array.from(atob(value), char=>char.charCodeAt(0));
async function sha256Text(value:string){const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("")}
async function encryptIntegrationToken(value:string,secret:string){const keyBytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(secret));const key=await crypto.subtle.importKey("raw",keyBytes,{name:"AES-GCM"},false,["encrypt"]);const iv=crypto.getRandomValues(new Uint8Array(12));const encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,new TextEncoder().encode(value));return `${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(encrypted))}`}

/**
 * Desfaz `encryptIntegrationToken`. O token só é decifrado no momento de
 * chamar o provedor; em repouso ele permanece cifrado no banco.
 */
async function decryptIntegrationToken(value: string, secret: string): Promise<string> {
  const [encodedIv, encodedPayload] = value.split(".");
  if (!encodedIv || !encodedPayload) return "";
  const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(encodedIv) },
      key,
      base64ToBytes(encodedPayload),
    );
    return new TextDecoder().decode(decrypted);
  } catch {
    return "";
  }
}




/* -------------------------------------------------------------------------- */
/* Integrações: Strava, Garmin, Zepp e Apple Saúde                             */
/* -------------------------------------------------------------------------- */

/**
 * Fluxos OAuth em andamento. Substitui `oauth_states` porque o Garmin usa PKCE
 * e precisa guardar o `code_verifier` até o retorno da autorização.
 */

async function ensureIntegrationTables(env: Env) {
  await ensureTables(env, schema.externalIntegrations, schema.oauthFlows, schema.externalActivities, schema.deviceIngestTokens, schema.integrationSettings);
}

type StravaCredentials = { clientId: string; clientSecret: string; webhookVerifyToken: string };

async function stravaCredentials(env: Env): Promise<StravaCredentials | null> {
  await ensureIntegrationTables(env);
  const saved = await env.DB.prepare("SELECT value_encrypted FROM integration_settings WHERE key='strava_credentials' LIMIT 1").first() as { value_encrypted?: string } | null;
  if (saved?.value_encrypted && env.STRAVA_TOKEN_ENCRYPTION_KEY) {
    const clear = await decryptIntegrationToken(saved.value_encrypted, env.STRAVA_TOKEN_ENCRYPTION_KEY);
    try {
      const value = JSON.parse(clear) as Partial<StravaCredentials>;
      if (value.clientId && value.clientSecret && value.webhookVerifyToken) return value as StravaCredentials;
    } catch { /* valor inválido: preserva o fallback configurado no ambiente */ }
  }
  return null;
}

async function stravaSettingsApi(request: Request, env: Env): Promise<Response> {
  await ensureIntegrationTables(env);
  const actor = normalizedAuthenticatedEmail(request)?.toLowerCase();
  const ownerEmail = String(env.COACH_EMAIL ?? "").trim().toLowerCase();
  const canConfigure = Boolean(ownerEmail && actor === ownerEmail);
  if (request.method === "GET") {
    const credentials = await stravaCredentials(env);
    const configured = Boolean(credentials && env.STRAVA_TOKEN_ENCRYPTION_KEY);
    let webhookActive: boolean | null = null;
    if (configured) {
      try {
        const url = new URL(request.url);
        const check = await stravaSubscriptionApi(new Request(url, { method: "GET" }), url, env);
        const current = await check.json().catch(() => ({})) as { subscriptions?: Array<{ callback_url?: string }> };
        const callbackUrl = new URL("/api/integrations/strava/webhook", request.url).toString();
        webhookActive = check.ok && Boolean(current.subscriptions?.some(item => item.callback_url === callbackUrl));
      } catch { webhookActive = false; }
    }
    return Response.json({ configured, canConfigure, webhookActive, callbackUrl: new URL("/api/integrations/callback/strava", request.url).toString(), maskedClientId: configured ? `${credentials!.clientId.slice(0, 2)}••••${credentials!.clientId.slice(-2)}` : null });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!canConfigure) return Response.json({ error: "primary_coach_required" }, { status: 403 });
  if (!env.STRAVA_TOKEN_ENCRYPTION_KEY) return Response.json({ error: "encryption_key_missing" }, { status: 503 });
  const input = await request.json() as Record<string, unknown>;
  const clientId = boundedText(input.clientId, 30);
  const clientSecret = typeof input.clientSecret === "string" ? input.clientSecret.trim() : "";
  if (!/^\d{1,20}$/.test(clientId)) return Response.json({ error: "invalid_client_id", field: "clientId" }, { status: 400 });
  if (clientSecret.length < 8 || clientSecret.length > 200) return Response.json({ error: "invalid_client_secret", field: "clientSecret" }, { status: 400 });
  const previous = await stravaCredentials(env);
  const webhookVerifyToken = previous?.webhookVerifyToken ?? base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const encrypted = await encryptIntegrationToken(JSON.stringify({ clientId, clientSecret, webhookVerifyToken } satisfies StravaCredentials), env.STRAVA_TOKEN_ENCRYPTION_KEY);
  await env.DB.prepare(`INSERT INTO integration_settings (key,value_encrypted,updated_at,updated_by) VALUES ('strava_credentials',?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_encrypted=excluded.value_encrypted,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
    .bind(encrypted, Date.now(), actor).run();
  let webhookActive = false;
  try {
    const url = new URL(request.url);
    const check = await stravaSubscriptionApi(new Request(url, { method: "GET" }), url, env);
    const current = await check.json().catch(() => ({})) as { subscriptions?: Array<{ callback_url?: string }> };
    const callbackUrl = new URL("/api/integrations/strava/webhook", request.url).toString();
    webhookActive = check.ok && Boolean(current.subscriptions?.some(item => item.callback_url === callbackUrl));
    if (!webhookActive) {
      const subscribe = await stravaSubscriptionApi(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "subscribe" }) }), url, env);
      webhookActive = subscribe.ok;
    }
  } catch { /* As credenciais ficam salvas; a interface explicará se o callback ainda precisar de ajuste. */ }
  return Response.json({ saved: true, configured: true, webhookActive, maskedClientId: `${clientId.slice(0, 2)}••••${clientId.slice(-2)}` });
}

async function providerCredentials(env: Env, provider: ProviderDefinition): Promise<{ clientId?: string; clientSecret?: string }> {
  if (provider.id === "strava") {
    const credentials = await stravaCredentials(env);
    return credentials ? { clientId: credentials.clientId, clientSecret: credentials.clientSecret } : {};
  }
  if (provider.id === "zepp") return { clientId: env.ZEPP_APP_ID, clientSecret: env.ZEPP_APP_SECRET };
  return {};
}

/** Um provedor só é oferecido ao atleta quando tudo que ele exige existe. */
async function providerIsReady(env: Env, provider: ProviderDefinition): Promise<boolean> {
  if (provider.id === "garmin") return Boolean(env.STRAVA_TOKEN_ENCRYPTION_KEY);
  if (provider.id === "strava") return Boolean(env.STRAVA_TOKEN_ENCRYPTION_KEY && await stravaCredentials(env));
  if (provider.id === "zepp") return true;
  return true;
}

async function providerStatusLabel(env: Env, provider: ProviderDefinition): Promise<string> {
  if (!await providerIsReady(env, provider)) return "Credenciais não configuradas";
  if (provider.id === "garmin") {
    return "Envio e retorno pelo Garmin Connect";
  }
  if (provider.id === "apple") return "Pronta — envio pelo iPhone";
  if (provider.id === "zepp") return "Validação do mini-app Zepp pendente";
  return "Pronta para conectar";
}

/* --- PKCE (Garmin) -------------------------------------------------------- */

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function createCodeVerifier(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(48)));
}

async function codeChallengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/* --- Início da autorização ------------------------------------------------ */

function integrationRedirectUri(url: URL, provider: ProviderDefinition): string {
  return `${url.origin}/api/integrations/callback/${provider.id}`;
}

async function beginOauthFlow(
  request: Request, env: Env, provider: ProviderDefinition, athleteName: string, email: string,
): Promise<Response> {
  const url = new URL(request.url);
  const { clientId } = await providerCredentials(env, provider);
  if (!clientId || !provider.authorizeUrl) {
    return Response.json({ error: "provider_setup_required", provider: provider.id }, { status: 503 });
  }

  const rawState = `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, "");
  const stateHash = await sha256Text(rawState);
  const redirectUri = integrationRedirectUri(url, provider);
  const verifier = provider.authType === "oauth2-pkce" ? createCodeVerifier() : null;
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_flows WHERE expires_at <= ?").bind(now),
    env.DB.prepare(
      "INSERT INTO oauth_flows (state_hash, athlete_name, actor_email, provider, code_verifier, redirect_uri, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(stateHash, athleteName, email, provider.id, verifier, redirectUri, now + 10 * 60_000, now),
  ]);

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state: rawState,
  });
  if (provider.scope) params.set("scope", provider.scope);
  if (provider.id === "strava") params.set("approval_prompt", "auto");
  if (verifier) {
    params.set("code_challenge", await codeChallengeOf(verifier));
    params.set("code_challenge_method", "S256");
  }

  return Response.json({ authorizationUrl: `${provider.authorizeUrl}?${params.toString()}` });
}

/* --- Retorno da autorização ----------------------------------------------- */

async function integrationCallbackApi(request: Request, url: URL, env: Env, providerId: string): Promise<Response> {
  const provider = providerById(providerId);
  if (!provider || !provider.tokenUrl) return Response.json({ error: "unknown_provider" }, { status: 404 });
  if (!env.STRAVA_TOKEN_ENCRYPTION_KEY) return Response.json({ error: "provider_setup_required" }, { status: 503 });
  await ensureIntegrationTables(env);

  const failure = (reason: string) => Response.redirect(`${url.origin}/?integracao=${provider.id}&status=${reason}`, 302);
  const rawState = boundedText(url.searchParams.get("state"), 200);
  const code = boundedText(url.searchParams.get("code"), 500);
  if (!rawState || !code || url.searchParams.get("error")) return failure("negada");

  const stateHash = await sha256Text(rawState);
  const flow = await env.DB.prepare(
    "SELECT athlete_name, code_verifier, redirect_uri, expires_at FROM oauth_flows WHERE state_hash = ? AND provider = ? LIMIT 1",
  ).bind(stateHash, provider.id).first() as { athlete_name?: string; code_verifier?: string | null; redirect_uri?: string; expires_at?: number } | null;
  if (!flow?.athlete_name || Number(flow.expires_at ?? 0) <= Date.now()) return failure("expirada");

  const { clientId, clientSecret } = await providerCredentials(env, provider);
  if (!clientId || !clientSecret) return failure("indisponivel");

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: String(flow.redirect_uri ?? integrationRedirectUri(url, provider)),
  });
  if (flow.code_verifier) body.set("code_verifier", flow.code_verifier);

  const tokenResponse = await fetch(provider.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!tokenResponse.ok) return failure("erro");
  const token = await tokenResponse.json() as Record<string, unknown>;

  const granted = boundedText(token.scope ?? url.searchParams.get("scope") ?? provider.scope ?? "", 300);
  if (provider.id === "strava" && !granted.includes("activity:read")) return failure("permissao");

  const accessToken = String(token.access_token ?? "");
  const refreshToken = String(token.refresh_token ?? "");
  if (!accessToken) return failure("erro");

  // O Strava devolve o instante absoluto de expiração; os demais, a duração.
  const expiresAt = Number(token.expires_at)
    ? Number(token.expires_at) * 1000
    : Date.now() + Number(token.expires_in ?? 21_600) * 1000;

  const externalId = String(
    (token.athlete as Record<string, unknown> | undefined)?.id ?? token.user_id ?? token.userId ?? "",
  );
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO external_integrations
      (id, athlete_name, provider, external_athlete_id, scopes, access_token_encrypted, refresh_token_encrypted, expires_at, status, last_sync_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Conectado', NULL, ?)
      ON CONFLICT(athlete_name, provider) DO UPDATE SET
        external_athlete_id = excluded.external_athlete_id, scopes = excluded.scopes,
        access_token_encrypted = excluded.access_token_encrypted,
        refresh_token_encrypted = excluded.refresh_token_encrypted,
        expires_at = excluded.expires_at, status = 'Conectado', updated_at = excluded.updated_at`)
      .bind(
        crypto.randomUUID(), flow.athlete_name, provider.label, externalId, granted,
        await encryptIntegrationToken(accessToken, env.STRAVA_TOKEN_ENCRYPTION_KEY),
        await encryptIntegrationToken(refreshToken, env.STRAVA_TOKEN_ENCRYPTION_KEY),
        expiresAt, now,
      ),
    env.DB.prepare("DELETE FROM oauth_flows WHERE state_hash = ?").bind(stateHash),
  ]);
  return Response.redirect(`${url.origin}/?integracao=${provider.id}&status=conectada`, 302);
}

/* --- Ingestão de atividades ----------------------------------------------- */

type MatchedWorkout = { weekStart: string; day: string; session: Record<string, unknown>; steps: unknown; hasSentSnapshot: boolean; match: ActivityResult["workoutMatch"] };

function runningSport(sport: string): boolean {
  return /run|walk|hiking|caminh|corrida/i.test(sport);
}

async function matchImportedWorkout(env: Env, athleteName: string, provider: ProviderId, raw: Record<string, unknown>, startedAt: number, sport: string): Promise<MatchedWorkout | null> {
  if (!runningSport(sport)) return null;
  await ensureTables(env, schema.trainingWeeks, schema.trainingWeekPublications);
  let weekStart = ""; let day = workoutDayOf(startedAt);
  let snapshot: unknown = null;
  let match: ActivityResult["workoutMatch"] = "date";
  const workoutId = provider === "garmin" ? remoteWorkoutId(raw) : null;
  if (workoutId) {
    const publications = await env.DB.prepare("SELECT week_start,remote_workouts FROM training_week_publications WHERE athlete_name=? AND provider='garmin' ORDER BY week_start DESC LIMIT 104").bind(athleteName).all();
    let found = false;
    for (const publication of publications.results as Array<Record<string, unknown>>) {
      let remote: Record<string, unknown>;
      try { remote = object(JSON.parse(String(publication.remote_workouts ?? "{}"))); } catch { continue; }
      for (const [key, value] of Object.entries(remote)) {
        const reference = object(value);
        if (String(reference.workoutId) !== workoutId) continue;
        weekStart = String(publication.week_start); day = key; snapshot = reference.steps;
        if (!snapshot && typeof reference.fingerprint === "string") {
          try { snapshot = stepsFromGarminWorkout(JSON.parse(reference.fingerprint)); } catch { /* envio antigo sem snapshot válido */ }
        }
        match = "workout-id"; found = true; break;
      }
      if (found) break;
    }
    // Um treino de outra plataforma não deve concluir o treino do Zonas só por
    // ter sido executado na mesma data.
    if (!found) return null;
  }
  const week = weekStart
    ? await env.DB.prepare("SELECT sessions FROM training_weeks WHERE athlete_name=? AND week_start=? AND status='Liberada' LIMIT 1").bind(athleteName, weekStart).first<{sessions:string}>()
    : await releasedWeekOn(env, athleteName, dateInSaoPaulo(startedAt));
  if (week && "week_start" in week) weekStart = String(week.week_start);
  if (!week?.sessions) return null;
  let session: Record<string, unknown>;
  try { session = object(object(JSON.parse(week.sessions))[day]); } catch { return null; }
  if (!Object.keys(session).length || session.removed) return null;
  return { weekStart, day, session, steps: snapshot ?? session.steps, hasSentSnapshot: Array.isArray(snapshot), match };
}

async function recordImportedExecution(env: Env, athleteName: string, provider: ProviderId, activity: NonNullable<ReturnType<typeof normalizeActivity>>, matched: MatchedWorkout, details: ActivityResult): Promise<void> {
  await ensureWorkoutExecutions(env);
  const plannedMinutes = Number(matched.session.durationMinutes) > 0 ? Number(matched.session.durationMinutes) : null;
  const plannedKm = Number(matched.session.estimatedKm) > 0 ? Number(matched.session.estimatedKm) : null;
  const minutes = activity.movingSeconds !== null && activity.movingSeconds > 0 ? Math.round(activity.movingSeconds / 60 * 100) / 100 : null;
  const km = activity.distanceMeters !== null && activity.distanceMeters > 0 ? Math.round(activity.distanceMeters / 10) / 100 : null;
  const analysis = calculateWorkoutAccuracy(details.stages, details.summary, {plannedMinutes,plannedKm}, details.workoutPaceEvidence);
  const label = PROVIDERS[provider].label;
  // Enriquece também a conclusão manual que chegou antes do relógio.
  const prior = await env.DB.prepare(`SELECT id FROM workout_executions WHERE athlete_name=? AND week_start=? AND workout_day=?
    AND ((source=? AND external_activity_id=?) OR (source='Manual' AND external_activity_id IS NULL)) ORDER BY created_at DESC LIMIT 1`)
    .bind(athleteName, matched.weekStart, matched.day, label, activity.externalId).first() as { id?: string } | null;
  const id = prior?.id ?? `activity-${await sha256Text(`${athleteName}\n${provider}\n${activity.externalId}`)}`;
  await env.DB.prepare(`INSERT INTO workout_executions
    (id,athlete_name,week_start,workout_day,planned_minutes,planned_km,actual_minutes,actual_km,correct_percentage,wrong_percentage,classification,source,created_at,status,average_heart_rate,average_pace_seconds,external_activity_id,activity_result)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'Concluído',?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    actual_minutes=excluded.actual_minutes,actual_km=excluded.actual_km,correct_percentage=excluded.correct_percentage,
    wrong_percentage=excluded.wrong_percentage,classification=excluded.classification,source=excluded.source,status=excluded.status,
    average_heart_rate=excluded.average_heart_rate,average_pace_seconds=excluded.average_pace_seconds,
    external_activity_id=excluded.external_activity_id,activity_result=excluded.activity_result`)
    .bind(id, athleteName, matched.weekStart, matched.day, plannedMinutes, plannedKm === null ? null : String(plannedKm),
      minutes, km === null ? null : String(km), analysis.correct, analysis.wrong, analysis.classification, label, activity.startedAt,
      activity.averageHeartRate, averagePaceSeconds(activity), activity.externalId, JSON.stringify(details)).run();
}

/** Guarda o resultado e conclui o treino liberado; reenvio apenas enriquece o mesmo registro. */
async function storeActivity(env: Env, athleteName: string, provider: ProviderId, raw: Record<string, unknown>): Promise<boolean> {
  const activity = normalizeActivity(provider, raw);
  if (!activity) return false;
  const owner = await env.DB.prepare("SELECT athlete_name FROM external_activities WHERE provider=? AND external_activity_id=? LIMIT 1")
    .bind(PROVIDERS[provider].label, activity.externalId).first() as { athlete_name?: string } | null;
  if (owner?.athlete_name && owner.athlete_name !== athleteName) return false;
  const matched = await matchImportedWorkout(env, athleteName, provider, raw, activity.startedAt, activity.sport);
  if(matched&&!matched.hasSentSnapshot){
    const resolved=await treinoResolvido(env,athleteName,matched.weekStart,matched.day,false);
    if(resolved.treino?.steps)matched.steps=resolved.treino.steps;
  }
  const details = buildActivityResult({ provider: PROVIDERS[provider].label, activityId: activity.externalId,
    startedAt: activity.startedAt, raw, plannedSteps: matched?.steps, workoutMatch: matched?.match,
    complete: raw.detailsComplete !== false, allowGarminStepIndexes: matched?.hasSentSnapshot ?? false });
  let payload = JSON.stringify(raw);
  if (payload.length > 800_000) payload = JSON.stringify({ ...raw, charts: undefined, details: undefined });
  if (payload.length > 800_000) payload = JSON.stringify({ activityId: activity.externalId, summary: details.summary });
  const result = await env.DB.prepare(`INSERT OR IGNORE INTO external_activities
    (id, athlete_name, provider, external_activity_id, started_at, sport, distance_meters, moving_seconds, elapsed_seconds, average_heart_rate, average_pace_seconds, raw_payload, matched_week_start, matched_workout_day, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      crypto.randomUUID(), athleteName, PROVIDERS[provider].label, activity.externalId,
      activity.startedAt, activity.sport, activity.distanceMeters, activity.movingSeconds,
      activity.elapsedSeconds, activity.averageHeartRate, averagePaceSeconds(activity),
      payload,
      matched?.weekStart ?? null, matched?.day ?? null, Date.now(),
    ).run() as { meta?: { changes?: number } };
  await env.DB.prepare(`UPDATE external_activities SET distance_meters=?,moving_seconds=?,elapsed_seconds=?,average_heart_rate=?,average_pace_seconds=?,
    raw_payload=?,matched_week_start=?,matched_workout_day=?,activity_result=? WHERE athlete_name=? AND provider=? AND external_activity_id=?`)
    .bind(activity.distanceMeters, activity.movingSeconds, activity.elapsedSeconds, activity.averageHeartRate, averagePaceSeconds(activity),
      payload, matched?.weekStart ?? null, matched?.day ?? null, JSON.stringify(details), athleteName, PROVIDERS[provider].label, activity.externalId).run();
  if (matched) await recordImportedExecution(env, athleteName, provider, activity, matched, details);
  return Number(result?.meta?.changes ?? 1) > 0;
}

/**
 * Garante um token de acesso válido, renovando quando falta pouco para expirar.
 *
 * A renovação acontece no servidor e o token novo volta cifrado para o banco —
 * o navegador nunca vê nenhum dos dois. Vale para qualquer provedor OAuth2,
 * porque todos seguem o mesmo `refresh_token` grant.
 */
async function tokenValidoDe(
  env: Env, provider: ProviderDefinition, athleteName: string,
): Promise<{ token: string } | { erro: string }> {
  if (!env.STRAVA_TOKEN_ENCRYPTION_KEY) return { erro: "provider_setup_required" };
  const { clientId, clientSecret } = await providerCredentials(env, provider);
  if (!clientId || !clientSecret || !provider.tokenUrl) return { erro: "provider_setup_required" };

  const row = await env.DB.prepare(
    "SELECT access_token_encrypted, refresh_token_encrypted, expires_at FROM external_integrations WHERE athlete_name = ? AND provider = ? AND status = 'Conectado' LIMIT 1",
  ).bind(athleteName, provider.label).first() as { access_token_encrypted?: string; refresh_token_encrypted?: string; expires_at?: number } | null;
  if (!row?.access_token_encrypted) return { erro: "not_connected" };

  const acesso = await decryptIntegrationToken(row.access_token_encrypted, env.STRAVA_TOKEN_ENCRYPTION_KEY);
  // Token que não decifra é problema desta instalação — a chave mudou —, e não
  // do provedor. Dizer o contrário mandaria quem investiga para o lado errado.
  if (!acesso) return { erro: "token_unreadable" };

  // Renova com um minuto de folga: uma requisição que sai válida e chega
  // expirada custa uma ida perdida ao provedor.
  if (Number(row.expires_at ?? 0) - Date.now() >= 60_000) return { token: acesso };
  if (!row.refresh_token_encrypted) return { erro: "refresh_failed" };

  const renovacao = await decryptIntegrationToken(row.refresh_token_encrypted, env.STRAVA_TOKEN_ENCRYPTION_KEY);
  if (!renovacao) return { erro: "token_unreadable" };

  const resposta = await fetch(provider.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: renovacao, grant_type: "refresh_token" }),
  });
  if (!resposta.ok) return { erro: "refresh_failed" };
  const token = await resposta.json() as Record<string, unknown>;
  const novoAcesso = String(token.access_token ?? "");
  if (!novoAcesso) return { erro: "refresh_failed" };

  const expiraEm = Number(token.expires_at)
    ? Number(token.expires_at) * 1000
    : Date.now() + Number(token.expires_in ?? 21_600) * 1000;
  await env.DB.prepare(
    "UPDATE external_integrations SET access_token_encrypted = ?, refresh_token_encrypted = ?, expires_at = ?, updated_at = ? WHERE athlete_name = ? AND provider = ?",
  ).bind(
    await encryptIntegrationToken(novoAcesso, env.STRAVA_TOKEN_ENCRYPTION_KEY),
    await encryptIntegrationToken(String(token.refresh_token ?? renovacao), env.STRAVA_TOKEN_ENCRYPTION_KEY),
    expiraEm, Date.now(), athleteName, provider.label,
  ).run();
  return { token: novoAcesso };
}

/** Monta a consulta de período do jeito que cada provedor espera. */
function periodoDaConsulta(provider: ProviderDefinition, desde: number, ate: number): URLSearchParams {
  const params = new URLSearchParams();
  if (provider.id === "strava") {
    params.set("after", String(Math.floor(desde / 1000)));
    params.set("per_page", "50");
  }
  if (provider.id === "garmin") {
    // A Health API exige a janela nos dois extremos, em segundos.
    params.set("uploadStartTimeInSeconds", String(Math.floor(desde / 1000)));
    params.set("uploadEndTimeInSeconds", String(Math.floor(ate / 1000)));
  }
  return params;
}

/**
 * Importa as atividades de um provedor e as grava normalizadas.
 *
 * Serve Strava e Garmin com o mesmo caminho: os dois expõem uma lista por
 * período autenticada por Bearer. O que muda — nome dos parâmetros e formato de
 * cada atividade — está no catálogo e em `normalizeActivity`.
 */
async function importarAtividades(
  env: Env, provider: ProviderDefinition, athleteName: string, dias = 30,
): Promise<{ imported: number; scanned: number; error?: string }> {
  if (provider.id === "garmin") return importarAtividadesGarmin(env, athleteName, dias);
  if (!provider.activitiesUrl) {
    return { imported: 0, scanned: 0, error: "import_not_available" };
  }
  const credencial = await tokenValidoDe(env, provider, athleteName);
  if ("erro" in credencial) return { imported: 0, scanned: 0, error: credencial.erro };

  const ate = Date.now();
  const desde = ate - dias * 86_400_000;
  const consulta = periodoDaConsulta(provider, desde, ate);
  const resposta = await fetch(`${provider.activitiesUrl}?${consulta.toString()}`, {
    headers: { authorization: `Bearer ${credencial.token}`, accept: "application/json" },
  });
  if (!resposta.ok) {
    return { imported: 0, scanned: 0, error: resposta.status === 401 ? "authorization_rejected" : "provider_request_failed" };
  }

  const corpo = await resposta.json() as unknown;
  const lista = Array.isArray(corpo)
    ? corpo
    : Array.isArray((corpo as Record<string, unknown>)?.[provider.activitiesPath])
      ? (corpo as Record<string, unknown[]>)[provider.activitiesPath]
      : [];

  let imported = 0;
  for (const bruta of lista.slice(0, 100)) {
    if (bruta && typeof bruta === "object" && await storeActivity(env, athleteName, provider.id, bruta as Record<string, unknown>)) {
      imported += 1;
    }
  }
  const agora = Date.now();
  await env.DB.prepare("UPDATE external_integrations SET last_sync_at = ?, updated_at = ? WHERE athlete_name = ? AND provider = ?")
    .bind(agora, agora, athleteName, provider.label).run();
  return { imported, scanned: lista.length };
}

async function importarAtividadesGarmin(env: Env, athleteName: string, dias = 30, limit = 10): Promise<{ imported: number; scanned: number; updated?: number; remaining?: number; error?: string }> {
  await ensureIntegrationTables(env);
  await ensureWorkoutExecutions(env);
  const now = Date.now();
  // Uma reivindicação atômica evita duas telas ou dois crons importando juntos.
  const connection = await env.DB.prepare("SELECT status,last_import_attempt_at FROM external_integrations WHERE athlete_name=? AND provider='Garmin' LIMIT 1")
    .bind(athleteName).first() as { status?: string; last_import_attempt_at?: number } | null;
  if (connection?.status !== "Conectado") {
    return { imported: 0, scanned: 0, error: connection?.status === "Reconectar" ? "reconnect_required" : "not_connected" };
  }
  const claim = await env.DB.prepare(`UPDATE external_integrations SET last_import_attempt_at=? WHERE athlete_name=? AND provider='Garmin'
    AND status='Conectado' AND (last_import_attempt_at IS NULL OR last_import_attempt_at<?)`)
    .bind(now, athleteName, now - 120_000).run();
  if (!claim.meta.changes) return { imported: 0, scanned: 0, error: "sync_in_progress" };
  const failure = async (error: string) => {
    await env.DB.prepare("UPDATE external_integrations SET last_import_error=? WHERE athlete_name=? AND provider='Garmin'").bind(error, athleteName).run();
    return { imported: 0, scanned: 0, error };
  };
  const session = await sessaoGarminDoAtleta(env, athleteName);
  if (!session) return failure("reconnect_required");
  const list = await listarAtividadesGarmin(session, dateInSaoPaulo(now - Math.min(90, Math.max(1, dias)) * 86_400_000), dateInSaoPaulo(now));
  if (!list.ok) {
    if (list.falha === "autorizacao_expirada") await marcaGarminParaReconectar(env, athleteName);
    return failure(list.falha);
  }
  const existing = await env.DB.prepare(`SELECT activity.external_activity_id,activity.activity_result,activity.matched_week_start,
    (SELECT id FROM workout_executions execution WHERE execution.athlete_name=activity.athlete_name AND execution.source=activity.provider
     AND execution.external_activity_id=activity.external_activity_id LIMIT 1) AS execution_id
    FROM external_activities activity WHERE activity.athlete_name=? AND activity.provider='Garmin'`)
    .bind(athleteName).all();
  const known = new Map((existing.results as Array<Record<string, unknown>>).map(row => [String(row.external_activity_id), row]));
  const candidates = list.valor.filter(raw => {
    const activity = normalizeActivity("garmin", raw);
    if (!activity || !runningSport(activity.sport)) return false;
    const prior = known.get(activity.externalId);
    const result = parseActivityResult(prior?.activity_result);
    return !result?.complete || (result.mappingVersion??0)<3 || result.mappingVersion===3&&result.stages.some(stage=>stage.metrics&&stage.paceFastSeconds&&!stage.paceEvidence) || Boolean(prior?.matched_week_start && !prior.execution_id);
  });
  let imported = 0; let updated = 0; let error: string | undefined;
  for (const activity of candidates.slice(0, limit)) {
    const id = String(activity.activityId ?? "");
    const detail = await lerAtividadeGarmin(session, id);
    if (!detail.ok) {
      error = detail.falha;
      if (detail.falha === "autorizacao_expirada") await marcaGarminParaReconectar(env, athleteName);
      // Quota, autorização ou bloqueio: não insistir na próxima atividade.
      if (["autorizacao_expirada", "bloqueado_na_porta", "limite_de_tentativas"].includes(detail.falha)) break;
      continue;
    }
    const raw = { ...activity, ...detail.valor.summary, ...object(detail.valor.summary.summaryDTO),
      splits: detail.valor.splits, typedSplits: detail.valor.typedSplits, charts: detail.valor.charts,
      detailsComplete: detail.valor.complete };
    if (await storeActivity(env, athleteName, "garmin", raw)) imported += 1;
    updated += 1;
    if (!detail.valor.complete) error = "activity_details_incomplete";
  }
  await env.DB.prepare("UPDATE external_integrations SET last_sync_at=?,updated_at=?,last_import_error=? WHERE athlete_name=? AND provider='Garmin'")
    .bind(now, now, error ?? null, athleteName).run();
  return { imported, scanned: list.valor.length, updated, remaining: Math.max(0, candidates.length - updated), ...(error ? { error } : {}) };
}

async function refreshPendingPaces(env:Env){
  await ensureTables(env,schema.paceRefreshJobs);
  const today=dateInSaoPaulo(Date.now());
  const pending=await env.DB.prepare("SELECT j.id,j.athlete_name,j.requested_at,j.week_start,w.training_days,w.sessions FROM pace_refresh_jobs j JOIN training_weeks w ON w.athlete_name=j.athlete_name AND w.week_start=j.week_start JOIN athletes a ON a.name=j.athlete_name JOIN external_integrations i ON i.athlete_name=a.name AND i.provider='Garmin' LEFT JOIN athlete_profiles profile ON profile.athlete_name=a.name WHERE j.week_start BETWEEN ? AND ? AND j.lease_until<? AND w.status='Liberada' AND a.archived_at IS NULL AND i.status='Conectado' AND COALESCE(NULLIF(profile.integration,''),a.integration)='Garmin' ORDER BY j.requested_at LIMIT 1").bind(shiftIsoDate(today,-6),today,Date.now()).all();
  for(const row of pending.results as Array<{id:string;athlete_name:string;requested_at:number;week_start:string;training_days:string;sessions:string}>){
    const claimed=await env.DB.prepare("UPDATE pace_refresh_jobs SET lease_until=? WHERE id=? AND requested_at=? AND lease_until<?").bind(Date.now()+10*60_000,row.id,row.requested_at,Date.now()).run();
    if(!claimed.meta.changes)continue;
    try{
      const labels=weekDaysFrom(row.week_start);
      const currentDay=labels.indexOf(workoutDayOf(Date.now()));
      const sessions=object(JSON.parse(row.sessions));
      const days=diasDeTreino(JSON.parse(row.training_days)).filter(day=>labels.indexOf(day)>=currentDay&&!object(sessions[day]).removed);
      const result=days.length?await publicarSemanaGarmin(env,new Request('https://zonasapp.cloudfapp.workers.dev/api/integrations'),row.athlete_name,row.week_start,days):{status:'sent'};
      if(result.status==='sent')await env.DB.prepare("DELETE FROM pace_refresh_jobs WHERE id=? AND requested_at=?").bind(row.id,row.requested_at).run();
    }catch(error){await recordApplicationError(env,new Request('https://zonasapp.cloudfapp.workers.dev/api/integrations'),'atualização de ritmos Garmin','pace_refresh_failed',502,error instanceof Error?error:new Error(String(error)));}
  }
  return pending.results.length;
}

/** O Connect não fornece webhook por este caminho. O cron consulta em lotes. */
async function receberResultadosGarminAutomaticamente(env: Env, maxAccounts=5): Promise<void> {
  await ensureIntegrationTables(env);
  await ensureTables(env, schema.athletes, schema.athleteProfiles);
  const connections = await env.DB.prepare(`SELECT integration.athlete_name FROM external_integrations integration
    JOIN athletes athlete ON athlete.name=integration.athlete_name
    LEFT JOIN athlete_profiles profile ON profile.athlete_name=athlete.name
    WHERE integration.provider='Garmin' AND integration.status='Conectado' AND athlete.archived_at IS NULL
    AND COALESCE(NULLIF(profile.integration,''),NULLIF(athlete.integration,''),'Sem integração')='Garmin'
    AND (integration.last_import_attempt_at IS NULL OR integration.last_import_attempt_at<?)
    ORDER BY COALESCE(integration.last_import_attempt_at,0),integration.athlete_name LIMIT ?`)
    .bind(Date.now() - 9 * 60_000,maxAccounts).all();
  const request = new Request("https://zonasapp.cloudfapp.workers.dev/api/integrations");
  for (const row of connections.results as Array<{ athlete_name: string }>) {
    try {
      // Até 45 chamadas externas por execução (5 contas × 2 atividades × 4
      // detalhes + 5 listas). Novas contas são atendidas nos lotes seguintes.
      const result = await importarAtividadesGarmin(env, row.athlete_name, 30, 2);
      if (result.error && !["sync_in_progress", "not_connected", "reconnect_required"].includes(result.error)) await recordApplicationError(env, request, "retorno Garmin", result.error, 502);
    } catch {
      await env.DB.prepare("UPDATE external_integrations SET last_import_error='activity_import_failed' WHERE athlete_name=? AND provider='Garmin'").bind(row.athlete_name).run();
      await recordApplicationError(env, request, "retorno Garmin", "activity_import_failed", 502);
    }
  }
}


/**
 * Webhook do Strava.
 *
 * Sem ele a atividade só entra quando alguém aperta "sincronizar". Com ele, o
 * Strava avisa assim que o atleta termina o treino, e o resultado aparece para
 * ele e para o treinador sem ninguém pedir.
 *
 * O Strava valida a inscrição com um GET portando `hub.challenge`, que precisa
 * ser devolvido tal como veio, e depois entrega os eventos por POST.
 */
async function stravaWebhookApi(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  // Verificação da inscrição.
  if (request.method === "GET") {
    const modo = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const desafio = url.searchParams.get("hub.challenge");
    if (modo !== "subscribe" || !desafio) return Response.json({ error: "invalid_subscription" }, { status: 400 });
    /* Sem o token combinado, qualquer um poderia inscrever um endpoint nosso.
       A comparação é em tempo constante: com `!==`, que para na primeira letra
       diferente, quem chama mede o tempo da resposta e descobre o token
       caractere a caractere. */
    const credentials = await stravaCredentials(env);
    if (!credentials || !constantTimeEquals(token ?? "", credentials.webhookVerifyToken)) {
      return Response.json({ error: "invalid_verify_token" }, { status: 403 });
    }
    return Response.json({ "hub.challenge": desafio });
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const evento = await request.json().catch(() => null) as {
    object_type?: string; object_id?: number; aspect_type?: string; owner_id?: number;
  } | null;
  // O Strava reenvia o evento se não receber 200 rápido, então a resposta sai
  // antes do trabalho e a importação segue em segundo plano.
  if (!evento?.owner_id || evento.object_type !== "activity") return Response.json({ received: true });

  ctx.waitUntil((async () => {
    try {
      await ensureIntegrationTables(env);
      // O evento identifica o atleta pelo id dele no Strava, que guardamos na
      // conexão — é esse vínculo que diz de quem é a atividade.
      const vinculo = await env.DB.prepare(
        "SELECT athlete_name FROM external_integrations WHERE provider = 'Strava' AND external_athlete_id = ? AND status = 'Conectado' LIMIT 1",
      ).bind(String(evento.owner_id)).first() as { athlete_name?: string } | null;
      if (!vinculo?.athlete_name) return;

      if (evento.aspect_type === "delete") {
        await env.DB.prepare("DELETE FROM external_activities WHERE provider = 'Strava' AND external_activity_id = ?")
          .bind(String(evento.object_id)).run();
        return;
      }
      // Criação ou atualização: reimporta a janela curta, que já cobre o
      // treino recém-terminado e é idempotente por causa do INSERT OR IGNORE.
      await importarAtividades(env, PROVIDERS.strava, vinculo.athlete_name, 2);
    } catch (erro) {
      await recordApplicationError(env, request, "webhook do Strava", "strava_webhook_failed", 500);
      void erro;
    }
  })());

  return Response.json({ received: true });
}

/**
 * Inscreve ou remove o webhook do Strava. Ação do treinador, feita uma vez por
 * instalação — o Strava aceita uma inscrição por aplicativo.
 */
async function stravaSubscriptionApi(request: Request, url: URL, env: Env): Promise<Response> {
  const stored = await stravaCredentials(env);
  if (!stored) return Response.json({ error: "provider_setup_required", missing: ["Credenciais do Strava"] }, { status: 503 });
  const base = "https://www.strava.com/api/v3/push_subscriptions";
  const credenciais = { client_id: stored.clientId, client_secret: stored.clientSecret };

  if (request.method === "GET") {
    const r = await fetch(`${base}?${new URLSearchParams(credenciais).toString()}`);
    const corpo = await r.json().catch(() => []);
    return Response.json({ subscriptions: corpo, callbackUrl: `${url.origin}/api/integrations/strava/webhook` });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const input = await request.json() as Record<string, unknown>;
  const acao = boundedText(input.action, 20) || "subscribe";

  if (acao === "unsubscribe") {
    const id = boundedText(input.id, 40);
    if (!id) return Response.json({ error: "subscription_required" }, { status: 400 });
    const r = await fetch(`${base}/${encodeURIComponent(id)}?${new URLSearchParams(credenciais).toString()}`, { method: "DELETE" });
    return Response.json({ removed: r.ok }, { status: r.ok ? 200 : 502 });
  }

  const r = await fetch(base, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      ...credenciais,
      callback_url: `${url.origin}/api/integrations/strava/webhook`,
      verify_token: stored.webhookVerifyToken,
    }),
  });
  const corpo = await r.json().catch(() => ({}));
  // O Strava precisa alcançar o callback pela internet para validar: em
  // desenvolvimento local a inscrição falha, e isso não é defeito do código.
  if (!r.ok) return Response.json({ error: "subscription_refused", detail: corpo }, { status: 502 });
  return Response.json({ subscribed: true, subscription: corpo });
}

/* --- Apple Saúde: token de ingestão para o Atalho do iOS ------------------- */

/**
 * Emite o token que um aparelho usa para falar com o sistema.
 *
 * Serve a qualquer provedor do tipo "device" — o Atalho do iPhone e o mini-app
 * do relógio Amazfit usam o mesmo mecanismo, e o que muda é só quem o apresenta.
 * O provedor estava cravado em 'apple' nas três instruções, o que fazia o token
 * do relógio nascer marcado como Apple e as atividades dele chegarem rotuladas
 * assim no painel do treinador.
 *
 * Um token ativo por aluno e provedor: emitir de novo revoga o anterior, porque
 * token antigo que continua valendo é token que ninguém sabe onde está.
 */
async function issueDeviceIngestToken(env: Env, athleteName: string, provider: ProviderId): Promise<string> {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE device_ingest_tokens SET revoked_at = ? WHERE athlete_name = ? AND provider = ? AND revoked_at IS NULL").bind(now, athleteName, provider),
    env.DB.prepare("INSERT INTO device_ingest_tokens (token_hash, athlete_name, provider, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, NULL, NULL)")
      .bind(await sha256Text(token), athleteName, provider, now),
  ]);
  await env.DB.prepare(`INSERT INTO external_integrations
    (id, athlete_name, provider, external_athlete_id, scopes, access_token_encrypted, refresh_token_encrypted, expires_at, status, last_sync_at, updated_at)
    VALUES (?, ?, ?, NULL, 'workouts', '', '', 0, ?, NULL, ?)
    ON CONFLICT(athlete_name, provider) DO UPDATE SET status = excluded.status, last_sync_at = NULL, updated_at = excluded.updated_at`)
    .bind(crypto.randomUUID(), athleteName, PROVIDERS[provider].label, provider === "zepp" ? "Aguardando conexão" : "Conectado", now).run();
  return token;
}

/**
 * Recebe treinos enviados pelo iPhone. Autentica pelo token de ingestão, não
 * pela sessão do navegador, porque quem chama aqui é um Atalho do iOS.
 */
/**
 * O treino do dia, pronto para um relógio executar.
 *
 * Existe porque o relógio não sabe o que é "Z1". As etapas da planilha falam em
 * zonas, que só viram ritmo depois de cruzar com o teste de desempenho do
 * atleta — e essa conta é do servidor, não do mini-app: fazê-la no relógio
 * obrigaria a mandar o teste inteiro para lá e a repetir a fórmula em
 * JavaScript, onde ela sairia do lugar na primeira mudança.
 *
 * Autentica pelo mesmo token de ingestão que o aparelho já usa para enviar. Um
 * token, os dois sentidos.
 */
/**
 * O treino de um dia, com as zonas já convertidas em ritmo.
 *
 * É a fonte única do "treino resolvido": o relógio Amazfit consome isto pelo
 * endpoint de ingestão, e o envio ao Garmin consome a mesma coisa antes de
 * traduzir para o formato deles. Duas leituras da planilha divergiriam na
 * primeira mudança de regra — e a regra aqui inclui a que mais importa, que é
 * semana não liberada não sair.
 */
async function treinoResolvido(
  env: Env,
  atleta: string,
  weekStart: string,
  diaChave: string,
  exigirLiberacao = true,
): Promise<{ treino: Record<string, unknown> | null; motivo?: string; missingZones?:string[]; plano?: Record<string, unknown> }> {
  const semana = await env.DB.prepare(
    "SELECT sessions, status, plan, phase, week_label FROM training_weeks WHERE athlete_name = ? AND week_start = ? LIMIT 1",
  ).bind(atleta, weekStart).first() as { sessions?: string; status?: string; plan?: string; phase?: string; week_label?: string } | null;

  /* Semana não liberada é semana que o aluno não deve ver — nem pelo relógio,
     nem pelo calendário do Garmin. Devolver o treino seria furar a revisão do
     treinador pelo caminho que ninguém está olhando. */
  if (!semana || (exigirLiberacao && semana.status !== "Liberada")) return { treino: null, motivo: exigirLiberacao ? "week_not_released" : "week_not_found" };

  let sessoes: Record<string, unknown> = {};
  try { sessoes = JSON.parse(String(semana.sessions ?? "{}")) as Record<string, unknown>; } catch { sessoes = {}; }
  const sessao = sessoes[diaChave] as Record<string, unknown> | undefined;
  if (!sessao || sessao.removed) return { treino: null, motivo: "rest_day" };

  const effective=await trainingZonesFor(env,atleta);
  const faixas=new Map(effective.zones.map(zone=>[zone.z.toUpperCase(),zone]));
  const missingZones=new Set<string>();
  const alvo=(zona?:unknown)=>{
    const name=String(zona??"").trim().toUpperCase();
    if(!name||name==="LIVRE")return null;
    const range=faixas.get(name);
    if(range)return {zone:name,label:range.label,paceSlowSeconds:range.slow,paceFastSeconds:range.fast,source:range.source};
    const tempo=effective.tempoRuns.find(item=>`TEMPO RUN ${String(item.label).toUpperCase()}`===name);
    const pace=Number(tempo?.targetPace);
    if(Number.isFinite(pace)&&pace>=120&&pace<=1200)return {zone:String(zona),label:String(tempo?.label),paceSlowSeconds:pace,paceFastSeconds:pace,source:"individual"};
    missingZones.add(String(zona));return null;
  };

  /* As etapas viram um formato plano, sem "kind" e sem zona solta: cada uma diz
     quanto dura, em que ritmo, e quantas vezes repete. É o que um relógio
     consegue executar sem interpretar o vocabulário da planilha. */
  const etapas: Array<Record<string, unknown>> = [];
  for (const bruta of (Array.isArray(sessao.steps) ? sessao.steps : []) as Array<Record<string, unknown>>) {
    if (bruta?.kind === "repeat") {
      etapas.push({
        type: "repeat",
        label: String(bruta.label ?? "Série principal"),
        repetitions: Number(bruta.repetitions) || 1,
        effort: {
          seconds: Number.isFinite(Number(bruta.effortSeconds)) ? Number(bruta.effortSeconds) : Number.isFinite(Number(bruta.effortMinutes)) ? Math.round(Number(bruta.effortMinutes) * 60) : null,
          meters: Number.isFinite(Number(bruta.effortMeters)) ? Number(bruta.effortMeters) : null,
          activity: bruta.effortActivity === "walk" ? "walk" : "run",
          zone: bruta.effortZone,
          target: alvo(bruta.effortZone),
        },
        recovery: {
          seconds: Number.isFinite(Number(bruta.recoverySeconds)) ? Number(bruta.recoverySeconds) : Number.isFinite(Number(bruta.recoveryMinutes)) ? Math.round(Number(bruta.recoveryMinutes) * 60) : null,
          meters: Number.isFinite(Number(bruta.recoveryMeters)) ? Number(bruta.recoveryMeters) : null,
          activity: bruta.recoveryActivity === "walk" ? "walk" : "run",
          zone: bruta.recoveryZone,
          target: alvo(bruta.recoveryZone),
        },
      });
      continue;
    }
    etapas.push({
      type: "simple",
      label: String(bruta?.label ?? "Etapa"),
      seconds: Number.isFinite(Number(bruta?.seconds)) ? Number(bruta?.seconds) : Number.isFinite(Number(bruta?.minutes)) ? Math.round(Number(bruta?.minutes) * 60) : null,
      meters: Number.isFinite(Number(bruta?.meters ?? bruta?.distanceMeters)) ? Number(bruta?.meters ?? bruta?.distanceMeters) : null,
      activity: bruta?.activity === "walk" ? "walk" : "run",
      zone: bruta?.zone,
      target: alvo(bruta?.zone),
    });
  }

  const { estimatedSeconds, estimatedMeters } = estimateWorkoutVolume(expandStages(etapas));
  return {
    missingZones:[...missingZones],
    treino: {
      title: String(sessao.title ?? sessao.type ?? "Treino do dia"),
      description: String(sessao.description ?? ""),
      estimatedSeconds: estimatedSeconds === null ? null : Math.round(estimatedSeconds),
      estimatedMeters: estimatedMeters === null ? null : Math.round(estimatedMeters),
      maxHeartRate: Number(effective.fcMax) || null,
      steps: etapas,
    },
    plano: { name: semana.plan ?? null, phase: semana.phase ?? null, week: semana.week_label ?? null },
  };
}

async function deviceWorkoutApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureIntegrationTables(env);
  await ensureTables(env, schema.trainingWeeks, schema.performanceTests, schema.trainingWeekPublications);

  const apresentado = boundedText(request.headers.get("x-zonas-ingest-token"), 100);
  if (!/^[a-f0-9]{48}$/.test(apresentado)) return Response.json({ error: "ingest_token_required" }, { status: 401 });
  const vinculo = await env.DB.prepare(
    "SELECT athlete_name FROM device_ingest_tokens WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1",
  ).bind(await sha256Text(apresentado)).first() as { athlete_name?: string } | null;
  if (!vinculo?.athlete_name) return Response.json({ error: "invalid_ingest_token" }, { status: 401 });
  const atleta = vinculo.athlete_name;

  /* Isto confirma contato do Side Service no celular, não a entrega Bluetooth
   * do treino ao relógio. A interface mantém essa diferença explícita. */
  const contato = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE device_ingest_tokens SET last_used_at = ? WHERE token_hash = ?").bind(contato, await sha256Text(apresentado)),
    env.DB.prepare("UPDATE external_integrations SET status = 'Celular conectado', last_sync_at = ?, updated_at = ? WHERE athlete_name = ? AND provider = ? AND status <> 'Atividade recebida'")
      .bind(contato, contato, atleta, PROVIDERS.zepp.label),
  ]);

  /* Os mesmos ajudantes que a importação de atividade usa para decidir semana e
     dia. Uma conta só para "que dia é hoje no planejamento": duas divergiriam no
     primeiro fuso ou virada de semana. */
  const agora = Date.now();
  const iso = dateInSaoPaulo(agora);
  const key = workoutDayOf(agora);
  const week = await releasedWeekOn(env, atleta, iso);
  if (!week) return Response.json({ athlete: atleta, day: key, workout: null, reason: "week_not_released" });
  const hoje = { key, weekStart: week.week_start, iso };

  const publication = await env.DB.prepare("SELECT status FROM training_week_publications WHERE athlete_name = ? AND week_start = ? AND provider = ? LIMIT 1")
    .bind(atleta, hoje.weekStart, PROVIDERS.zepp.id).first() as { status?: string } | null;
  const resolvido = await treinoResolvido(env, atleta, hoje.weekStart, hoje.key);
  if (publication && publication.status !== "published") {
    return Response.json({ athlete: atleta, day: hoje.key, workout: null, reason: "week_not_published" });
  }
  if (!resolvido.treino) {
    return Response.json({ athlete: atleta, day: hoje.key, workout: null, reason: resolvido.motivo });
  }

  await env.DB.prepare("UPDATE training_week_publications SET last_success_at = ?, message = ? WHERE athlete_name = ? AND week_start = ? AND provider = ? AND status = 'published'")
    .bind(Date.now(), "O celular Zepp consultou o treino; a entrega ao relógio ainda depende da confirmação no dispositivo.", atleta, hoje.weekStart, PROVIDERS.zepp.id).run();

  return Response.json({
    athlete: atleta,
    day: hoje.key,
    date: hoje.iso,
    workout: resolvido.treino,
    plan: resolvido.plano,
  });
}

/**
 * A sessão do atleta no Garmin, válida agora.
 *
 * Lê o token guardado e, se estiver vencido, renova com o refresh e regrava. O
 * atleta entrou uma vez; daqui em diante é o sistema que se vira.
 *
 * Quando nem o refresh serve — ele também venceu, ou o atleta trocou a senha no
 * Garmin —, a conexão é marcada como "Reconectar". É o único desfecho honesto:
 * não temos a senha para tentar de novo, e deixar como "Conectado" faria o
 * atleta acreditar que os treinos estão chegando.
 */
async function sessaoGarminDoAtleta(env: Env, atleta: string): Promise<GarminSessao | null> {
  if (!env.STRAVA_TOKEN_ENCRYPTION_KEY) return null;

  const linha = await env.DB.prepare(
    "SELECT access_token_encrypted, refresh_token_encrypted, expires_at, status FROM external_integrations WHERE athlete_name = ? AND provider = ? LIMIT 1",
  ).bind(atleta, PROVIDERS.garmin.label).first() as
    { access_token_encrypted?: string; refresh_token_encrypted?: string; expires_at?: number; status?: string } | null;

  if (!linha?.access_token_encrypted || linha.status !== "Conectado") return null;

  let sessao: GarminSessao;
  try {
    sessao = {
      token: await decryptIntegrationToken(linha.access_token_encrypted, env.STRAVA_TOKEN_ENCRYPTION_KEY),
      refresh: linha.refresh_token_encrypted
        ? await decryptIntegrationToken(linha.refresh_token_encrypted, env.STRAVA_TOKEN_ENCRYPTION_KEY)
        : "",
      expiraEm: Number(linha.expires_at) || 0,
    };
  } catch {
    /* Token ilegível quer dizer que a chave de cifra mudou. Tentar usar produz
       um 401 confuso lá na frente; marcar para reconectar diz a verdade. */
    await marcaGarminParaReconectar(env, atleta);
    return null;
  }

  if (sessao.expiraEm > Date.now()) return sessao;

  const renovada = await renovarGarmin(sessao);
  if (!renovada.ok) {
    if (renovada.falha === "credenciais_invalidas") await marcaGarminParaReconectar(env, atleta);
    return null;
  }

  await env.DB.prepare(
    "UPDATE external_integrations SET access_token_encrypted = ?, refresh_token_encrypted = ?, expires_at = ?, updated_at = ? WHERE athlete_name = ? AND provider = ?",
  ).bind(
    await encryptIntegrationToken(renovada.valor.token, env.STRAVA_TOKEN_ENCRYPTION_KEY),
    await encryptIntegrationToken(renovada.valor.refresh, env.STRAVA_TOKEN_ENCRYPTION_KEY),
    renovada.valor.expiraEm, Date.now(), atleta, PROVIDERS.garmin.label,
  ).run();

  return renovada.valor;
}

async function marcaGarminParaReconectar(env: Env, atleta: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE external_integrations SET status = 'Reconectar', updated_at = ? WHERE athlete_name = ? AND provider = ?",
  ).bind(Date.now(), atleta, PROVIDERS.garmin.label).run();
}

/**
 * Sobe a semana liberada para o calendário do Garmin do atleta.
 *
 * Roda depois da resposta ao treinador, por `ctx.waitUntil`: são até quinze
 * chamadas ao Garmin, e fazer o treinador esperar por elas para ver "semana
 * salva" transformaria uma integração invisível num travamento visível.
 *
 * Silencioso quando o atleta não ligou o Garmin — que é o caso da maioria. Não
 * ter conectado não é erro e não deve virar linha no monitor.
 */
async function publicarSemanaGarmin(env: Env, request: Request, atleta: string, weekStart: string, dias: string[]): Promise<Record<string, unknown>> {
  const [existente,sessao]=await Promise.all([
    env.DB.prepare("SELECT remote_workouts FROM training_week_publications WHERE athlete_name = ? AND week_start = ? AND provider = ? LIMIT 1").bind(atleta,weekStart,PROVIDERS.garmin.id).first<{remote_workouts?:string}>(),
    sessaoGarminDoAtleta(env,atleta),
  ]);
  if (!sessao) {
    const status = "reconnect_required";
    await gravarPublicacao(env, atleta, weekStart, PROVIDERS.garmin.id, status, "A sessão Garmin expirou ou não pôde ser renovada.", existente?.remote_workouts??"{}");
    return { provider: PROVIDERS.garmin.id, status, message: "A sessão Garmin expirou ou não pôde ser renovada. Reconecte e tente novamente." };
  }

  const calendarDays = weekDaysFrom(weekStart);
  let enviados = 0;
  const problemas: string[] = [];
  let remoto: Record<string, { workoutId: number; fingerprint: string; steps?: unknown }> = {};
  try { remoto = JSON.parse(String(existente?.remote_workouts ?? "{}")) as typeof remoto; } catch { remoto = {}; }

  for (const dia of dias) {
    const indice = calendarDays.indexOf(dia);
    const resolvido = await treinoResolvido(env, atleta, weekStart, dia, false);
    if (!resolvido.treino) { problemas.push(`${dia}: treino não encontrado na semana salva`); continue; }
    if(resolvido.missingZones?.length){problemas.push(`${dia}: faltam faixas para ${resolvido.missingZones.join(", ")}. Defina zonas padrão do professor ou aprove as zonas individuais.`);continue;}

    const data = shiftIsoDate(weekStart, indice);
    const traduzido = treinoParaGarmin(resolvido.treino as never, `${resolvido.treino.title} · ${dia}`);
    const fingerprint = JSON.stringify(traduzido);
    const anterior = remoto[dia];
    let workoutId = anterior?.fingerprint === fingerprint ? anterior.workoutId : 0;
    if (!workoutId) {
      const subida = await subirTreinoNoGarmin(sessao, traduzido);
      if (!subida.ok) { problemas.push(`${dia}: ${subida.falha}`); continue; }
      workoutId = subida.valor;
      remoto[dia] = { workoutId, fingerprint, steps: resolvido.treino.steps };
      await gravarPublicacao(env, atleta, weekStart, PROVIDERS.garmin.id, "sending", null, JSON.stringify(remoto));
    }

    const agenda = await agendarTreinoNoGarmin(sessao, workoutId, data);
    if (!agenda.ok) { problemas.push(`${dia}: ${agenda.falha} ao agendar`); continue; }
    remoto[dia] = { workoutId, fingerprint, steps: resolvido.treino.steps };
    enviados += 1;
    await gravarPublicacao(env, atleta, weekStart, PROVIDERS.garmin.id, "sending", null, JSON.stringify(remoto));
  }

  const agora = Date.now();
  const status = problemas.length ? (enviados ? "partial" : "failed") : "sent";
  const detalhe = problemas.length ? problemas.join(" | ") : null;
  await gravarPublicacao(env, atleta, weekStart, PROVIDERS.garmin.id, status, detalhe, JSON.stringify(remoto), enviados ? agora : null);
  if (enviados > 0) await env.DB.prepare(
    "UPDATE external_integrations SET last_sync_at = ?, updated_at = ? WHERE athlete_name = ? AND provider = ?",
  ).bind(agora, agora, atleta, PROVIDERS.garmin.label).run();

  /* O treinador já foi embora da tela quando isto roda. O registro no monitor de
     erros é o único jeito de a falha existir para alguém — sem ele, a semana
     simplesmente não apareceria no relógio do aluno e ninguém saberia por quê. */
  if (problemas.length) {
    await recordApplicationError(
      env, request, "envio ao Garmin", "garmin_week_send_failed", 502,
      new Error(`${atleta} · semana ${weekStart}: ${problemas.join(" | ")}`),
    );
  }
  return { provider: PROVIDERS.garmin.id, status, sent: enviados, failed: problemas.length, message: detalhe ?? `${enviados} treino(s) enviado(s) ao Garmin.` };
}

async function gravarPublicacao(
  env: Env, atleta: string, weekStart: string, provider: string, status: string, message: string | null,
  remoteWorkouts: string, successAt: number | null = null,
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO training_week_publications
    (id,athlete_name,week_start,provider,status,last_attempt_at,last_success_at,message,remote_workouts)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(athlete_name,week_start,provider) DO UPDATE SET
    status=excluded.status,last_attempt_at=excluded.last_attempt_at,
    last_success_at=COALESCE(excluded.last_success_at,training_week_publications.last_success_at),
    message=excluded.message,remote_workouts=excluded.remote_workouts`)
    .bind(crypto.randomUUID(), atleta, weekStart, provider, status, now, successAt, message, remoteWorkouts).run();
}

async function deviceIngestApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  await ensureIntegrationTables(env);
  const presented = boundedText(request.headers.get("x-zonas-ingest-token"), 100);
  if (!/^[a-f0-9]{48}$/.test(presented)) return Response.json({ error: "ingest_token_required" }, { status: 401 });

  /* O provedor vem do token, não de uma constante. Estava cravado em "apple", e
     os treinos vindos do relógio Amazfit chegavam rotulados como Apple Saúde no
     painel do treinador — dado certo, origem errada. */
  const record = await env.DB.prepare(
    "SELECT athlete_name, provider FROM device_ingest_tokens WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1",
  ).bind(await sha256Text(presented)).first() as { athlete_name?: string; provider?: string } | null;
  if (!record?.athlete_name) return Response.json({ error: "invalid_ingest_token" }, { status: 401 });
  const provider = (record.provider && record.provider in PROVIDERS ? record.provider : "apple") as ProviderId;

  const input = await request.json() as Record<string, unknown>;
  const workouts = Array.isArray(input.workouts) ? input.workouts.slice(0, 50) : [];
  if (!workouts.length) return Response.json({ error: "no_workouts" }, { status: 400 });

  let imported = 0;
  for (const raw of workouts) {
    if (raw && typeof raw === "object" && await storeActivity(env, record.athlete_name, provider, raw as Record<string, unknown>)) {
      imported += 1;
    }
  }
  const now = Date.now();
  const integrationSync = provider === "zepp"
    ? env.DB.prepare("UPDATE external_integrations SET status = ?, last_sync_at = ?, updated_at = ? WHERE athlete_name = ? AND provider = ?")
      .bind(imported > 0 ? "Atividade recebida" : "Celular conectado", now, now, record.athlete_name, PROVIDERS[provider].label)
    : env.DB.prepare("UPDATE external_integrations SET last_sync_at = ?, updated_at = ? WHERE athlete_name = ? AND provider = ?")
      .bind(now, now, record.athlete_name, PROVIDERS[provider].label);
  await env.DB.batch([
    env.DB.prepare("UPDATE device_ingest_tokens SET last_used_at = ? WHERE token_hash = ?").bind(now, await sha256Text(presented)),
    integrationSync,
  ]);
  return Response.json({ imported, received: workouts.length });
}

/* --- API do atleta -------------------------------------------------------- */

async function studentIntegrationsApi(request: Request, env: Env, athleteName: string, email: string): Promise<Response> {
  await ensureIntegrationTables(env);

  if (request.method === "GET") {
    const connections = await env.DB.prepare(
      "SELECT provider, status, scopes, external_athlete_id, last_sync_at, last_import_attempt_at, last_import_error, updated_at FROM external_integrations WHERE athlete_name = ?",
    ).bind(athleteName).all();
    const byLabel = new Map((connections.results as Record<string, unknown>[]).map(row => [String(row.provider), row]));
    return Response.json({
      providers: await Promise.all(Object.values(PROVIDERS).map(async provider => {
        const pronto = await providerIsReady(env, provider);
        const conexao = byLabel.get(provider.label) ?? null;
        // Uma autorização antiga não vale nada se as credenciais do serviço
        // saíram do ambiente: nada seria importado. Continuar exibindo
        // "Conectado" faria o atleta acreditar que os treinos estão chegando.
        const conexaoUtil = conexao && !pronto
          ? { ...conexao, status: "Suspensa", reason: "provider_not_configured" }
          : conexao;
        return {
          id: provider.id,
          label: provider.label,
          authType: provider.authType,
          available: pronto,
          status: await providerStatusLabel(env, provider),
          canImportActivities: provider.canImportActivities,
          canSendWorkouts: provider.canSendWorkouts,
          notes: provider.notes,
          connection: conexaoUtil,
        };
      })),
    });
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const provider = providerById(boundedText(input.provider, 20));
  const action = boundedText(input.action, 20) || "connect";
  if (!provider) return Response.json({ error: "unknown_provider" }, { status: 400 });
  if (!await providerIsReady(env, provider)) {
    return Response.json({ error: "provider_setup_required", provider: provider.id, missing: provider.requiredEnv }, { status: 503 });
  }

  if (action === "disconnect") {
    await env.DB.batch([
      env.DB.prepare("UPDATE external_integrations SET status = 'Desconectado', access_token_encrypted = '', refresh_token_encrypted = '', updated_at = ? WHERE athlete_name = ? AND provider = ?")
        .bind(Date.now(), athleteName, provider.label),
      env.DB.prepare("UPDATE device_ingest_tokens SET revoked_at = ? WHERE athlete_name = ? AND provider = ? AND revoked_at IS NULL")
        .bind(Date.now(), athleteName, provider.id),
    ]);
    return Response.json({ disconnected: true, provider: provider.id });
  }

  if (action === "sync") {
    if (!provider.activitiesUrl) {
      return Response.json({ error: "sync_not_available", provider: provider.id, reason: provider.notes }, { status: 409 });
    }
    const result = await importarAtividades(env, provider, athleteName);
    if (result.error) return Response.json({ error: result.error, provider: provider.id }, { status: 409 });
    return Response.json(result);
  }

  if (action === "connect") {
    // A Apple não tem autorização em servidor: o vínculo é um token que o
    // atleta cola no Atalho do iOS.
    if (provider.authType === "device") {
      const ingestToken = await issueDeviceIngestToken(env, athleteName, provider.id);
      return Response.json({
        provider: provider.id,
        authType: "device",
        ingestToken,
        ingestUrl: `${new URL(request.url).origin}/api/ingest/device`,
        /* A instrução é por provedor. Era a do Atalho do iPhone para os dois, e o
           aluno com Amazfit lia que precisava de um iPhone. */
        workoutUrl: `${new URL(request.url).origin}/api/ingest/device/workout`,
        instructions: provider.id === "zepp"
          ? "Este token autoriza o celular Zepp a falar com a Zonas-App, mas não instala o mini-app nem comprova que o relógio recebeu ou devolveu um treino. A versão compatível do mini-app ainda precisa estar aprovada e instalada. Guarde o token para colá-lo nas configurações do mini-app; a conexão só muda de estado quando o celular ou uma atividade realmente comunicar com o sistema. O token aparece uma única vez."
          : "No iPhone, crie um Atalho que leia os treinos do app Saúde e envie um POST para o endereço acima com o cabeçalho x-zonas-ingest-token. O token aparece uma única vez.",
      });
    }
    /* O atleta entra com a conta dele e guardamos só o token.
     *
     * A senha existe nesta função e morre nela: é usada na troca e nunca chega
     * ao banco. O que persiste é o token e o refresh, e é o refresh que faz o
     * atleta precisar entrar uma vez só. Guardar a senha "para renovar depois"
     * seria desfazer a única coisa que torna este caminho aceitável. */
    if (provider.authType === "senha") {
      if (!env.STRAVA_TOKEN_ENCRYPTION_KEY) {
        return Response.json({ error: "provider_setup_required", provider: provider.id }, { status: 503 });
      }
      const contaExterna = boundedText(input.externalEmail, 160);
      const senhaExterna = typeof input.externalPassword === "string" ? input.externalPassword : "";
      if (!contaExterna || !senhaExterna) {
        return Response.json({ error: "credenciais_obrigatorias", provider: provider.id }, { status: 400 });
      }

      const sessao = await entrarNoGarmin(contaExterna, senhaExterna);
      if (!sessao.ok) {
        return Response.json({ error: sessao.falha, provider: provider.id, detalhe: sessao.detalhe ?? null }, { status: 400 });
      }

      const agora = Date.now();
      await env.DB.prepare(
        `INSERT INTO external_integrations
           (id, athlete_name, provider, external_athlete_id, scopes, access_token_encrypted, refresh_token_encrypted,
            expires_at, status, login_email, updated_at)
         VALUES (?, ?, ?, ?, '', ?, ?, ?, 'Conectado', ?, ?)
         ON CONFLICT(athlete_name, provider) DO UPDATE SET
           status = 'Conectado', external_athlete_id = excluded.external_athlete_id,
           access_token_encrypted = excluded.access_token_encrypted,
           refresh_token_encrypted = excluded.refresh_token_encrypted,
           expires_at = excluded.expires_at, login_email = excluded.login_email,
           updated_at = excluded.updated_at`,
      ).bind(
        crypto.randomUUID(), athleteName, provider.label, contaExterna,
        await encryptIntegrationToken(sessao.valor.token, env.STRAVA_TOKEN_ENCRYPTION_KEY),
        await encryptIntegrationToken(sessao.valor.refresh, env.STRAVA_TOKEN_ENCRYPTION_KEY),
        sessao.valor.expiraEm, contaExterna, agora,
      ).run();

      return Response.json({ provider: provider.id, authType: "senha", connected: true, conta: contaExterna });
    }

    return await beginOauthFlow(request, env, provider, athleteName, email);
  }

  return Response.json({ error: "unknown_action" }, { status: 400 });
}


/** Visão do treinador: quem conectou o quê, e o que ainda depende de cadastro. */
async function integrationsCoachApi(request: Request, env: Env): Promise<Response> {
  await ensureIntegrationTables(env);
  const carteira = recorteDaCarteira(carteiraDe(request));
  if (request.method === "GET") {
    /* Conexão de relógio diz de quem é a conta no Strava ou no Garmin e quando
       a pessoa treinou. Sem recorte, isso aparecia para qualquer treinador. */
    const connections = await env.DB.prepare(
      `SELECT athlete_name, provider, status, external_athlete_id, last_sync_at, last_import_attempt_at, last_import_error, updated_at
         FROM external_integrations WHERE ${carteira.clausula} ORDER BY athlete_name, provider`,
    ).bind(...carteira.valores).all();
    const activities = await env.DB.prepare(
      `SELECT athlete_name, provider, COUNT(*) AS total, MAX(started_at) AS last_activity_at
         FROM external_activities WHERE ${carteira.clausula} GROUP BY athlete_name, provider`,
    ).bind(...carteira.valores).all();
    return Response.json({
      providers: await Promise.all(Object.values(PROVIDERS).map(async provider => {
        const ready = await providerIsReady(env, provider);
        return {
          id: provider.id, label: provider.label, authType: provider.authType,
          available: ready, status: await providerStatusLabel(env, provider),
          missing: ready ? [] : provider.id === "strava" ? ["Credenciais do Strava e chave de proteção"] : provider.requiredEnv,
          canImportActivities: provider.canImportActivities, canSendWorkouts: provider.canSendWorkouts, notes: provider.notes,
        };
      })),
      connections: connections.results,
      activityTotals: activities.results,
    });
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const action = boundedText(input.action, 20);
  const provider = providerById(boundedText(input.provider, 20));
  const athleteName = boundedText(input.athleteName, 120);

  // Enviar o treino ao relógio: hoje só a Garmin recebe treino planejado.
  if (action === "send_workout") {
    const weekStart = boundedText(input.weekStart, 10);
    const workoutDay = boundedText(input.workoutDay, 12);
    if (!athleteName || !isIsoDate(weekStart) || !workoutDay) {
      return Response.json({ error: "workout_reference_required" }, { status: 400 });
    }
    const resultado = await publicarSemanaParaIntegracaoEscolhida(env, request, athleteName, weekStart, [workoutDay]);
    const status = String(resultado.status ?? "");
    if (!["sent", "published"].includes(status)) return Response.json({ error: status || "publication_failed", detail: resultado.message }, { status: 409 });
    return Response.json({ sent: true, provider: resultado.provider, message: resultado.message });
  }

  // Importar por ordem do treinador, sem depender de o atleta abrir o app.
  if (action === "sync") {
    if (!provider || !athleteName) return Response.json({ error: "unknown_action" }, { status: 400 });
    const resultado = await importarAtividades(env, provider, athleteName);
    if (resultado.error) return Response.json({ error: resultado.error, provider: provider.id }, { status: 409 });
    return Response.json(resultado);
  }

  if (action !== "disconnect" || !provider || !athleteName) {
    return Response.json({ error: "unknown_action" }, { status: 400 });
  }
  await env.DB.prepare(
    "UPDATE external_integrations SET status = 'Desconectado', access_token_encrypted = '', refresh_token_encrypted = '', updated_at = ? WHERE athlete_name = ? AND provider = ?",
  ).bind(Date.now(), athleteName, provider.label).run();
  return Response.json({ disconnected: true, athleteName, provider: provider.id });
}


/* -------------------------------------------------------------------------- */
/* Diagnóstico (conta de manutenção)                                           */
/* -------------------------------------------------------------------------- */

/**
 * Retrato do sistema para quem mantém a plataforma.
 *
 * Reúne em uma resposta o que estava espalhado por várias telas: contas e
 * sessões, erros e eventos de segurança, volume de cada tabela e estado das
 * integrações. Nunca inclui hash de senha nem token — nem a conta de
 * manutenção precisa deles para diagnosticar, e expô-los transformaria esta
 * rota num alvo.
 */
async function devOverviewApi(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  await ensureTables(env, schema.userAccounts, schema.userSessions);
  await ensureTables(env, schema.applicationErrors, schema.securityEvents, schema.requestRateLimits, schema.requestDeduplication);
  await ensureIntegrationTables(env);

  const agora = Date.now();
  const tabelas = [
    "athletes", "user_accounts", "user_sessions", "training_weeks", "performance_tests",
    "workout_executions", "pain_reports", "pain_report_updates", "training_feedbacks",
    "athlete_races", "personal_records", "student_payments", "external_activities",
    "external_integrations", "access_requests", "data_backups", "security_events",
    "application_errors",
  ];

  const [contas, sessoes, erros, eventos, limites, atividades] = await Promise.all([
    env.DB.prepare(`SELECT id, email, name, role, athlete_name, status, must_change_password,
                           failed_attempts, locked_until, last_login_at, created_at
                      FROM user_accounts ORDER BY role, name`).all(),
    env.DB.prepare(`SELECT user_sessions.email, user_sessions.created_at, user_sessions.last_seen_at,
                           user_sessions.expires_at, user_accounts.role
                      FROM user_sessions LEFT JOIN user_accounts ON user_accounts.id = user_sessions.user_id
                     WHERE user_sessions.expires_at > ? ORDER BY user_sessions.last_seen_at DESC LIMIT 40`).bind(agora).all(),
    env.DB.prepare("SELECT id, area, error_code, method, status_code, route, message, stack, actor_role, created_at FROM application_errors ORDER BY created_at DESC LIMIT 80").all(),
    env.DB.prepare("SELECT id, actor_email, event_type, route, details, created_at FROM security_events ORDER BY created_at DESC LIMIT 60").all(),
    env.DB.prepare("SELECT actor_email, route, method, request_count, window_start FROM request_rate_limits WHERE window_start > ? ORDER BY request_count DESC LIMIT 25").bind(agora - 3_600_000).all(),
    env.DB.prepare("SELECT provider, COUNT(*) AS total, MAX(started_at) AS ultima FROM external_activities GROUP BY provider").all(),
  ]);

  /* Os três números do resumo precisam de contagem própria.
     As listas acima são recortes para exibir em tabela — 80 erros, 40 sessões —
     e usar o tamanho delas como total fazia o cartão travar no limite do
     recorte: "erros nas últimas 24 h" parava de crescer em 80 justamente
     quando havia muitos erros. E "integrações" contava provedores com alguma
     atividade importada, não conexões: no máximo quatro, por definição. */
  const [totalErros24h, totalSessoes, totalConexoes] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS total FROM application_errors WHERE created_at > ?").bind(agora - 86_400_000).first(),
    env.DB.prepare("SELECT COUNT(*) AS total FROM user_sessions WHERE expires_at > ?").bind(agora).first(),
    env.DB.prepare("SELECT COUNT(*) AS total FROM external_integrations WHERE status = 'Conectado'").first(),
  ]) as Array<{ total?: number } | null>;

  // Volume de cada tabela, uma consulta por tabela porque o SQLite não expõe
  // contagem de linhas em metadado confiável.
  const volumes: Record<string, number> = {};
  for (const tabela of tabelas) {
    try {
      const linha = await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${tabela}`).first() as { total?: number } | null;
      volumes[tabela] = Number(linha?.total ?? 0);
    } catch {
      volumes[tabela] = -1; // tabela ainda não criada nesta instalação
    }
  }

  return Response.json({
    generatedAt: agora,
    saude: {
      errosUltimas24h: Number(totalErros24h?.total ?? 0),
      contasBloqueadas: (contas.results as Array<{ status?: string }>).filter(c => c.status === "Bloqueado").length,
      sessoesAtivas: Number(totalSessoes?.total ?? 0),
      integracoesConectadas: Number(totalConexoes?.total ?? 0),
    },
    ambiente: {
      // Só a presença das variáveis, nunca o valor.
      coachEmailConfigurado: Boolean(env.COACH_EMAIL),
      // Presença não basta: um DEV_LOGIN inválido não cria conta nenhuma, e
      // marcar "configurado" nesse caso esconderia justamente a falha.
      devLoginConfigurado: Boolean(env.DEV_LOGIN) && isValidDevLogin(String(env.DEV_LOGIN)),
      chaveDeCifraConfigurada: Boolean(env.STRAVA_TOKEN_ENCRYPTION_KEY),
      provedores: await Promise.all(Object.values(PROVIDERS).map(async p => ({ id: p.id, label: p.label, disponivel: await providerIsReady(env, p), estado: await providerStatusLabel(env, p) }))),
    },
    contas: contas.results,
    sessoes: sessoes.results,
    erros: erros.results,
    eventos: eventos.results,
    limites: limites.results,
    atividadesPorProvedor: atividades.results,
    volumes,
  });
}


/**
 * Treinadores existentes e visita a um deles.
 *
 * A visita é registrada na sessão da manutenção, não no navegador: assim é o
 * servidor que decide o recorte dos dados, e não a interface. Quem age continua
 * sendo a conta de manutenção, e é o e-mail dela que vai para a auditoria.
 */
async function equipeApi(request: Request, env: Env): Promise<Response> {
  await ensureTables(env, schema.userAccounts, schema.userSessions, schema.athletes, schema.customPlans);
  await atribuiAlunosSemDono(env);

  const quemPede = resolvedIdentities.get(request) ?? null;
  /* A manutenção enxerga a equipe inteira, proprietário incluído, porque ela
     responde pelo sistema. O proprietário enxerga só os treinadores: listar os
     pares dele — ou a manutenção — não é supervisão, é vazamento de estrutura. */
  const papeisVisiveis = quemPede?.role === "dev" ? ["coach", "owner"] : ["coach"];
  const marcadores = papeisVisiveis.map(() => "?").join(",");

  if (request.method === "GET") {
    const treinadores = await env.DB.prepare(
      `SELECT user_accounts.id, user_accounts.email, user_accounts.name, user_accounts.role, user_accounts.status, user_accounts.last_login_at,
              (SELECT COUNT(*) FROM athletes WHERE athletes.coach_email = user_accounts.email AND athletes.archived_at IS NULL) AS alunos_ativos,
              (SELECT COUNT(*) FROM custom_plans WHERE custom_plans.coach_email = user_accounts.email) AS planilhas
         FROM user_accounts WHERE role IN (${marcadores}) ORDER BY name`,
    ).bind(...papeisVisiveis).all();
    const semDono = await env.DB.prepare("SELECT COUNT(*) AS total FROM athletes WHERE coach_email IS NULL").first() as { total?: number } | null;
    const sessao = await identityFromRequest(env.DB, request);
    return Response.json({
      coaches: treinadores.results,
      visitando: sessao && (sessao.role === "dev" || sessao.role === "owner") ? sessao.visitando ?? null : null,
      alunosSemDono: Number(semDono?.total ?? 0),
    });
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const input = await request.json() as Record<string, unknown>;
  const acao = boundedText(input.action, 20) || "visit";
  const token = readSessionToken(request);
  if (!token) return Response.json({ error: "authentication_required" }, { status: 401 });

  if (acao === "stop") {
    await setImpersonation(env.DB, token, null);
    return Response.json({ visitando: null });
  }

  if (acao === "create") {
    const email = boundedText(input.email, 254).toLowerCase();
    const name = boundedText(input.name, 120);
    const senha = boundedText(input.password, 200);
    if (!isValidEmail(email)) return Response.json({ error: "invalid_email" }, { status: 400 });
    if (name.length < 3) return Response.json({ error: "name_too_short" }, { status: 400 });
    const problema = passwordProblem(senha || generateTemporaryPassword() + "a1");
    const senhaFinal = senha || `${generateTemporaryPassword()}a1`;
    if (senha && problema) return Response.json({ error: problema, minLength: MIN_PASSWORD_LENGTH }, { status: 400 });
    if (await accountByEmail(env.DB, email)) return Response.json({ error: "email_already_registered" }, { status: 409 });

    /* O papel é escolhido na criação, e "dev" não está entre as opções.
       Criar manutenção é dar acesso irrestrito, e quem pudesse fazê-lo por esta
       porta daria a si mesmo o que a hierarquia existe para negar: a conta de
       manutenção continua nascendo só do DEV_LOGIN do ambiente.
       "owner" é só para a manutenção: proprietário criando proprietário é criar
       um par, não um subordinado. */
    const papel = boundedText(input.role, 10) || "coach";
    const papeisAceitos = quemPede?.role === "dev" ? ["owner", "coach", "student"] : ["coach", "student"];
    if (!papeisAceitos.includes(papel)) return Response.json({ error: "invalid_role", allowed: papeisAceitos }, { status: 400 });

    if (papel === "student") {
      /* Conta de aluno sem `athlete_name` não entra: `identityFromRequest`
         devolve null e a pessoa fica presa numa sessão que não resolve. E sem
         `athlete_access` ativo ela é recusada na porta. Quem sabe fazer isso
         certo é `criaContaDeAluno`, o mesmo caminho que o treinador usa —
         escrever um segundo aqui daria duas maneiras de criar aluno, que é como
         uma delas fica para trás. */
      const athleteName = boundedText(input.athleteName, 120);
      if (!athleteName) return Response.json({ error: "athlete_required" }, { status: 400 });
      const dono = await env.DB.prepare("SELECT coach_email FROM athletes WHERE name = ? LIMIT 1").bind(athleteName).first() as { coach_email?: string } | null;
      if (!dono) return Response.json({ error: "athlete_not_found" }, { status: 404 });
      const resultado = await criaContaDeAluno(env, request, { email, name, athleteName, senha: senhaFinal });
      if (resultado instanceof Response) return resultado;
      await registraNaSeguranca(env, request, "Nova conta de aluno", `Criada por quem tinha permissão: ${email} · atleta ${athleteName}`, "/api/equipe");
      return Response.json({ created: true, email, name, role: papel, athleteName, temporaryPassword: senhaFinal }, { status: 201 });
    }

    /* Treinador e proprietário nascem sem aluno e sem planilha — a carteira e a
       biblioteca são deles, e começam vazias. */
    await createAccount(env.DB, { email, name, role: papel as "owner" | "coach", password: senhaFinal, mustChangePassword: true, status: "Ativo" });
    await registraNaSeguranca(env, request, papel === "owner" ? "Nova conta de proprietário" : "Nova conta de treinador", `Criada por quem tinha permissão: ${email}`, "/api/equipe");
    return Response.json({ created: true, email, name, role: papel, temporaryPassword: senhaFinal }, { status: 201 });
  }

  if (acao === "visit") {
    const email = boundedText(input.email, 254).toLowerCase();
    /* O alvo tem de estar entre os papéis que quem pede pode ver. Sem isto, o
       proprietário poderia entrar na área de outro proprietário informando o
       e-mail direto, sem passar pela lista — subir na hierarquia por um campo
       de formulário. */
    const alvo = await env.DB.prepare(`SELECT id, email, name FROM user_accounts WHERE email = ? AND role IN (${marcadores}) AND status = 'Ativo' LIMIT 1`)
      .bind(email, ...papeisVisiveis).first() as { id?: string; email?: string; name?: string } | null;
    if (!alvo?.id) return Response.json({ error: "coach_not_found" }, { status: 404 });
    if (alvo.email === quemPede?.email) return Response.json({ error: "cannot_visit_self" }, { status: 400 });
    if ((quemPede?.role === "dev" || quemPede?.role === "owner") && quemPede.visitandoEmail !== alvo.email) {
      await setImpersonation(env.DB, token, alvo.id);
      await registraNaSeguranca(env, request, quemPede.role === "owner" ? "Proprietário conferiu um treinador" : "Manutenção visitou um treinador", `Área de ${alvo.email}`, "/api/equipe");
    }
    return Response.json({ visitando: { email: alvo.email, name: alvo.name, userId: alvo.id } });
  }

  return Response.json({ error: "unknown_action" }, { status: 400 });
}

/**
 * Contas vistas pela manutenção.
 *
 * O `/api/accounts` do treinador cuida apenas dos alunos da carteira dele: cria
 * sempre com papel de aluno e recusa bloquear um treinador. A manutenção
 * precisa alcançar qualquer conta, e por isso a autorização é outra — daí um
 * caminho próprio, e não um ramo dentro daquele.
 *
 * Excluir é a única ação sem volta, e por isso é a mais restrita: só sai de
 * cena quem não é dono de nada. Um treinador com alunos, a conta configurada no
 * ambiente e a própria sessão de quem está agindo continuam de pé — para esses
 * existe bloquear, que derruba as sessões e pode ser desfeito.
 */
async function devAccountsApi(request: Request, env: Env): Promise<Response> {
  await ensureTables(env, schema.userAccounts, schema.userSessions, schema.athletes, schema.securityEvents);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const input = await request.json() as Record<string, unknown>;
  const acao = boundedText(input.action, 20);
  const email = boundedText(input.email, 254).toLowerCase();
  const conta = await accountByEmail(env.DB, email);
  if (!conta) return Response.json({ error: "account_not_found" }, { status: 404 });

  const autor = normalizedAuthenticatedEmail(request) ?? "manutenção";
  const registra = (evento: string, detalhe: string) => env.DB.prepare(
    "INSERT INTO security_events (id, actor_email, event_type, route, details, created_at) VALUES (?, ?, ?, '/api/dev/accounts', ?, ?)",
  ).bind(crypto.randomUUID(), autor, evento, detalhe, Date.now()).run();

  if (acao === "set_role") {
    /* Promover é ato do dev, e só dele: quem promove define quem manda. O papel
       aceito é curto de propósito — "owner" e "coach" e mais nada. Criar outra
       manutenção por aqui daria a qualquer proprietário promovido o caminho
       para virar dev, que é exatamente o que a hierarquia existe para impedir. */
    const papel = boundedText(input.role, 10);
    if (papel !== "owner" && papel !== "coach") return Response.json({ error: "invalid_role" }, { status: 400 });
    if (conta.role === "dev") return Response.json({ error: "cannot_change_dev_role" }, { status: 403 });
    if (conta.role === papel) return Response.json({ changed: false, email: conta.email, role: papel });
    await env.DB.prepare("UPDATE user_accounts SET role = ? WHERE id = ?").bind(papel, conta.id).run();
    /* A sessão aberta carrega o papel antigo. Derrubá-la é o que faz a mudança
       valer agora, em vez de na próxima vez que a pessoa entrar. */
    await destroySessionsForUser(env.DB, conta.id);
    await registra(papel === "owner" ? "Conta promovida a proprietário" : "Proprietário voltou a treinador", `Conta ${conta.email}`);
    return Response.json({ changed: true, email: conta.email, role: papel });
  }

  if (acao === "reset_password") {
    const senhaTemporaria = generateTemporaryPassword();
    await setPassword(env.DB, conta.id, senhaTemporaria, true);
    await destroySessionsForUser(env.DB, conta.id);
    await registra("Manutenção redefiniu uma senha", `Conta ${conta.email}`);
    return Response.json({ reset: true, email: conta.email, temporaryPassword: senhaTemporaria });
  }

  if (acao === "block" || acao === "unblock") {
    if (acao === "block" && conta.email === autor) {
      return Response.json({ error: "cannot_block_self" }, { status: 400 });
    }
    if (acao === "block" && conta.role === "dev" && await ehUltimaManutencaoAtiva(env, conta.id)) {
      return Response.json({ error: "last_dev_account" }, { status: 400 });
    }
    const status = acao === "block" ? "Bloqueado" : "Ativo";
    await env.DB.prepare("UPDATE user_accounts SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, Date.now(), conta.id).run();
    if (acao === "block") await destroySessionsForUser(env.DB, conta.id);
    if (conta.athlete_name) {
      await linkAthleteAccess(env, conta.athlete_name, conta.email, status, autor);
    }
    await registra(acao === "block" ? "Manutenção bloqueou uma conta" : "Manutenção liberou uma conta", `Conta ${conta.email}`);
    return Response.json({ status });
  }

  if (acao === "delete") {
    const impedimento = await impedimentoParaExcluir(env, request, conta, autor);
    if (impedimento) return Response.json(impedimento, { status: 409 });
    await destroySessionsForUser(env.DB, conta.id);
    await env.DB.prepare("DELETE FROM user_accounts WHERE id = ?").bind(conta.id).run();
    await registra("Manutenção excluiu uma conta", `Conta ${conta.email} · papel ${conta.role}`);
    return Response.json({ deleted: true, email: conta.email });
  }

  return Response.json({ error: "unknown_action" }, { status: 400 });
}

/** A última conta de manutenção ativa não pode ser fechada: ninguém reabriria. */
async function ehUltimaManutencaoAtiva(env: Env, id: string): Promise<boolean> {
  const restantes = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM user_accounts WHERE role = 'dev' AND status = 'Ativo' AND id <> ?",
  ).bind(id).first() as { total?: number } | null;
  return Number(restantes?.total ?? 0) === 0;
}

/**
 * Por que esta conta não pode ser excluída.
 *
 * Devolve `null` quando a exclusão é segura. Cada recusa diz o motivo e o que
 * fazer antes, porque "não foi possível excluir" sem explicação obriga a
 * adivinhar.
 */
async function impedimentoParaExcluir(
  env: Env,
  request: Request,
  conta: { id: string; email: string; role: string },
  autor: string,
): Promise<{ error: string; motivo: string; saida: string } | null> {
  if (conta.email === autor) {
    return { error: "cannot_delete_self", motivo: "Esta é a conta com que você está usando o painel agora.", saida: "Entre com outra conta de manutenção para excluir esta." };
  }
  if (conta.email === coachEmailOf(env)) {
    return { error: "configured_coach", motivo: "Esta é a conta definida em COACH_EMAIL.", saida: "A aplicação a recriaria na próxima chamada. Troque a variável de ambiente antes." };
  }
  if (conta.role === "dev" && await ehUltimaManutencaoAtiva(env, conta.id)) {
    return { error: "last_dev_account", motivo: "É a última conta de manutenção ativa.", saida: "Crie outra conta de manutenção antes de excluir esta." };
  }
  if (conta.role === "coach") {
    const alunos = await env.DB.prepare("SELECT COUNT(*) AS total FROM athletes WHERE coach_email = ?").bind(conta.email).first() as { total?: number } | null;
    const total = Number(alunos?.total ?? 0);
    if (total > 0) {
      return {
        error: "coach_has_athletes",
        motivo: `Este treinador ainda é dono de ${total === 1 ? "1 aluno" : `${total} alunos`}.`,
        saida: "Sem dono, esses alunos sumiriam de todas as listas. Transfira a carteira ou bloqueie a conta em vez de excluir.",
      };
    }
  }
  void request;
  return null;
}

/**
 * Planilhas-base criadas pelo treinador.
 *
 * As semanas de cada uma continuam em `plan_template_overrides`, o mesmo lugar
 * que já guarda as edições das planilhas de fábrica: uma planilha própria é uma
 * planilha sem versão original, não um mecanismo à parte.
 */
async function customPlansApi(request: Request, env: Env): Promise<Response> {
  await separaBibliotecasDePlanilhas(env);
  /* Toda consulta daqui é recortada pelo dono. Um treinador criado agora vê
     zero planilhas, e é assim que tem de ser: a biblioteca dele é dele. */
  const dono = carteiraDe(request);
  if (!dono) return Response.json({ error: "coach_scope_required" }, { status: 403 });

  if (request.method === "GET") {
    const planos = await env.DB.prepare("SELECT id,name,distance,weeks,frequency,level,goal,phases,updated_at FROM custom_plans WHERE coach_email = ? ORDER BY name").bind(dono).all();
    return Response.json({ plans: planos.results });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const input = await request.json() as Record<string, unknown>;
  const acao = boundedText(input.action, 20) || "save";
  const now = Date.now();

  if (acao === "delete") {
    const id = boundedText(input.planId, 40);
    const plano = await env.DB.prepare("SELECT name FROM custom_plans WHERE id = ? AND coach_email = ? LIMIT 1").bind(id, dono).first() as { name?: string } | null;
    if (!plano?.name) return Response.json({ error: "plan_not_found" }, { status: 404 });
    /* Aluno apontando para uma planilha que sumiu ficaria sem base nenhuma. */
    const emUso = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM athlete_planning JOIN athletes ON athletes.name = athlete_planning.athlete_name WHERE athlete_planning.plan = ? AND athletes.coach_email = ?",
    ).bind(plano.name, dono).first() as { total?: number } | null;
    if (Number(emUso?.total ?? 0) > 0) {
      return Response.json({
        error: "plan_in_use",
        motivo: `${Number(emUso?.total)} aluno(s) usam esta planilha.`,
        saida: "Mude a base desses alunos antes de excluir.",
      }, { status: 409 });
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM plan_template_overrides WHERE plan_name = ? AND coach_email = ?").bind(plano.name, dono),
      env.DB.prepare("DELETE FROM custom_plans WHERE id = ?").bind(id),
    ]);
    return Response.json({ deleted: true });
  }

  if (acao === "import") {
    /* Importação de biblioteca.
     *
     * O formato é o mesmo que a exportação produz, e é deliberadamente simples:
     * uma lista de planilhas, cada uma com as semanas e os treinos dentro. Nada
     * de id, dono ou data — esses são de quem importa, não de quem exportou, e
     * aceitar id de fora deixaria um arquivo sobrescrever a planilha de outro.
     *
     * Nome que já existe não vira erro nem duplicata: a planilha é substituída
     * inteira, semanas incluídas. É o que "importar de novo" deve fazer — quem
     * corrige o arquivo e reimporta espera o resultado do arquivo, não a soma
     * dele com o que estava lá.
     */
    const planilhas = Array.isArray(input.plans) ? input.plans : [];
    if (!planilhas.length) return Response.json({ error: "no_plans" }, { status: 400 });
    if (planilhas.length > 40) return Response.json({ error: "too_many_plans" }, { status: 413 });

    const comandos: Array<ReturnType<typeof env.DB.prepare>> = [];
    let semanasImportadas = 0;
    const nomes: string[] = [];

    for (const bruta of planilhas as Array<Record<string, unknown>>) {
      const nome = boundedText(bruta.name, 60);
      const semanasDeclaradas = Number(bruta.weeks);
      if (nome.length < 3) return Response.json({ error: "plan_name_too_short", plano: nome }, { status: 400 });
      if (!Number.isInteger(semanasDeclaradas) || semanasDeclaradas < 1 || semanasDeclaradas > 52) {
        return Response.json({ error: "invalid_week_count", plano: nome }, { status: 400 });
      }
      const fases = Array.isArray(bruta.phases) ? bruta.phases.map(f => boundedText(f, 30)).filter(Boolean).slice(0, 8) : [];
      nomes.push(nome);

      /* Substituir e não somar: apaga a versão anterior desta biblioteca antes
         de escrever a nova, senão as semanas velhas sobreviveriam à importação. */
      comandos.push(env.DB.prepare("DELETE FROM plan_template_overrides WHERE plan_name = ? AND coach_email = ?").bind(nome, dono));
      comandos.push(env.DB.prepare("DELETE FROM custom_plans WHERE name = ? AND coach_email = ?").bind(nome, dono));
      comandos.push(env.DB.prepare(
        `INSERT INTO custom_plans (id,name,distance,weeks,frequency,level,goal,phases,created_by,coach_email,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(crypto.randomUUID(), nome, boundedText(bruta.distance, 30) || "Livre", semanasDeclaradas,
        boundedText(bruta.frequency, 40) || `${semanasDeclaradas} semanas`,
        boundedText(bruta.level, 30) || "Importada", boundedText(bruta.goal, 160) || "Planilha importada",
        JSON.stringify(fases.length ? fases : ["Base", "Desenvolvimento", "Específica"]),
        normalizedAuthenticatedEmail(request) ?? "importação", dono, now));

      const semanas = (bruta.weeksContent && typeof bruta.weeksContent === "object") ? bruta.weeksContent as Record<string, unknown> : {};
      for (const [numero, sessoes] of Object.entries(semanas)) {
        const semana = Number(numero);
        if (!Number.isInteger(semana) || semana < 1 || semana > semanasDeclaradas) continue;
        if (!Array.isArray(sessoes) || sessoes.length > 10 || !validStructuredValue(sessoes)) {
          return Response.json({ error: "invalid_template", plano: nome, semana }, { status: 400 });
        }
        const json = JSON.stringify(sessoes);
        if (json.length > 200_000) return Response.json({ error: "template_too_large", plano: nome, semana }, { status: 413 });
        comandos.push(env.DB.prepare(
          `INSERT INTO plan_template_overrides (id,plan_name,week_number,sessions_json,updated_by,coach_email,updated_at)
           VALUES (?,?,?,?,?,?,?)`,
        ).bind(crypto.randomUUID(), nome, semana, json, normalizedAuthenticatedEmail(request) ?? "importação", dono, now));
        semanasImportadas += 1;
      }
    }

    /* Em lote e não uma a uma: são centenas de comandos, e cada ida ao D1 é
       rede. Vai tudo ou não vai nada, que é o que se espera de uma importação. */
    for (let i = 0; i < comandos.length; i += 50) await env.DB.batch(comandos.slice(i, i + 50));
    return Response.json({ imported: true, planilhas: nomes.length, semanas: semanasImportadas, nomes });
  }

  const id = boundedText(input.planId, 40) || crypto.randomUUID();
  const name = boundedText(input.name, 60);
  const weeks = Number(input.weeks);
  if (name.length < 3) return Response.json({ error: "plan_name_too_short" }, { status: 400 });
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 52) return Response.json({ error: "invalid_week_count" }, { status: 400 });
  const conflito = await env.DB.prepare("SELECT id FROM custom_plans WHERE name = ? AND coach_email = ? AND id <> ? LIMIT 1").bind(name, dono, id).first();
  if (conflito) return Response.json({ error: "plan_name_already_used" }, { status: 409 });
  const fases = Array.isArray(input.phases) ? input.phases.map(fase => boundedText(fase, 30)).filter(Boolean).slice(0, 8) : [];

  /* O WHERE no ON CONFLICT é o que impede tomar a planilha de outro treinador
     mandando o id dela: sem ele, o UPDATE gravaria por cima de uma linha alheia. */
  await env.DB.prepare(`INSERT INTO custom_plans (id,name,distance,weeks,frequency,level,goal,phases,created_by,coach_email,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,distance=excluded.distance,weeks=excluded.weeks,frequency=excluded.frequency,level=excluded.level,goal=excluded.goal,phases=excluded.phases,updated_at=excluded.updated_at
    WHERE custom_plans.coach_email = excluded.coach_email`)
    .bind(id, name, boundedText(input.distance, 30) || "Livre", weeks, boundedText(input.frequency, 40) || `${weeks} semanas`,
      boundedText(input.level, 30) || "Personalizada", boundedText(input.goal, 160) || "Planilha do treinador",
      JSON.stringify(fases.length ? fases : ["Base", "Desenvolvimento", "Específica"]),
      normalizedAuthenticatedEmail(request) ?? "treinador", dono, now)
    .run();
  return Response.json({ saved: true, id, name });
}

async function racesRecordsApi(request: Request, env: Env): Promise<Response> {
  const carteira = recorteDaCarteira(carteiraDe(request));
  await ensureTables(env, schema.athleteRaces, schema.personalRecords);
  const url=new URL(request.url);
  if(request.method==="GET"){
    const athlete=String(url.searchParams.get("athlete")||"");
    if(!athlete){const races=await env.DB.prepare(`SELECT * FROM athlete_races WHERE ${carteira.clausula} ORDER BY race_date ASC,created_at DESC`).bind(...carteira.valores).all();return Response.json({races:races.results,records:[]})}
    const [races,records]=await Promise.all([
      env.DB.prepare(`SELECT * FROM athlete_races WHERE athlete_name = ? AND ${carteira.clausula} ORDER BY race_date ASC`).bind(athlete,...carteira.valores).all(),
      env.DB.prepare(`SELECT * FROM personal_records WHERE athlete_name = ? AND ${carteira.clausula} ORDER BY updated_at DESC`).bind(athlete,...carteira.valores).all(),
    ]);
    return Response.json({races:races.results,records:records.results});
  }
  if(request.method==="POST"){
    const input=await request.json() as Record<string,unknown>; const kind=boundedText(input.kind,20); const athlete=boundedText(input.athleteName,120);
    const action=boundedText(input.action,30);
    if(action==="review_race"){
      const id=boundedText(input.id,80);const status=boundedText(input.status,30);const priority=boundedText(input.priority,30);
      if(!id||!["Aprovada","Aguardando análise","Descartada"].includes(status)||!["Prova A","Prova B","Treino"].includes(priority))return Response.json({error:"invalid_race_review"},{status:400});
      await env.DB.prepare(`UPDATE athlete_races SET status = ?, priority = ? WHERE id = ? AND ${carteira.clausula}`).bind(status,priority,id,...carteira.valores).run();
      return Response.json({id,status,priority});
    }
    if(!athlete)return Response.json({error:"athlete_required"},{status:400});
    const id=crypto.randomUUID(); const now=Date.now();
    if(kind==="race"){
      const name=boundedText(input.name,120); const raceDate=boundedText(input.raceDate,10); const distance=boundedText(input.distance,30);
      if(!name||!raceDate||!distance)return Response.json({error:"required_fields"},{status:400});
      if(!isIsoDate(raceDate))return Response.json({error:"invalid_race_date"},{status:400});
      const priority=boundedText(input.priority,30)||"Prova A";
      const existing=await env.DB.prepare("SELECT id FROM athlete_races WHERE athlete_name = ? AND name = ? AND race_date = ? LIMIT 1").bind(athlete,name,raceDate).first() as {id?:string}|null;
      if(existing?.id){
        await env.DB.prepare("UPDATE athlete_races SET distance = ?, city = ?, goal = ?, priority = ? WHERE id = ?").bind(distance,boundedText(input.city,100)||null,boundedText(input.goal,160)||null,priority,existing.id).run();
      }else{
        await env.DB.prepare("INSERT INTO athlete_races (id,athlete_name,name,race_date,distance,city,goal,priority,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").bind(id,athlete,name,raceDate,distance,boundedText(input.city,100)||null,boundedText(input.goal,160)||null,priority,"Aguardando análise",now).run();
      }
    }else if(kind==="record"){
      const distance=boundedText(input.distance,30); const resultTime=boundedText(input.resultTime,20); const raceDate=boundedText(input.raceDate,10);
      if(!distance||!resultTime)return Response.json({error:"required_fields"},{status:400});
      if(raceDate&&!isIsoDate(raceDate))return Response.json({error:"invalid_race_date"},{status:400});
      if(!/^\d{1,2}:\d{2}(?::\d{2})?$/.test(resultTime))return Response.json({error:"invalid_result_time"},{status:400});
      await env.DB.prepare("INSERT INTO personal_records (id,athlete_name,distance,result_time,race_date,event_name,updated_at) VALUES (?,?,?,?,?,?,?)").bind(id,athlete,distance,resultTime,raceDate||null,boundedText(input.eventName,120)||null,now).run();
    }else return Response.json({error:"kind_required"},{status:400});
    return Response.json({id,createdAt:now},{status:201});
  }
  return new Response("Method not allowed",{status:405});
}

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self' https://chatgpt.com https://*.chatgpt.com https://chat.openai.com",
  "form-action 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
].join("; ");

function withSecurityHeaders(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", contentSecurityPolicy);
  headers.set("X-Content-Type-Options", "nosniff");
  // Sites opens the app inside ChatGPT. CSP above allows only that trusted
  // host and the app itself; the legacy X-Frame-Options header is omitted
  // because it cannot express this narrow allowlist.
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (new URL(request.url).protocol === "https:") {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (new URL(request.url).pathname.startsWith("/api/")) {
    headers.set("Cache-Control", "no-store, private");
    headers.set("Pragma", "no-cache");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function routeRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Rotas de autenticação: são as únicas alcançáveis sem sessão, e por isso
    // ficam antes de qualquer resolução de identidade.
    if (url.pathname.startsWith("/api/auth/")) {
      try {
        await ensureTables(env, schema.userAccounts, schema.userSessions);
        await ensureCoachAccount(env.DB, coachEmailOf(env), env.COACH_INITIAL_PASSWORD);
        await ensureDevAccount(env.DB, env.DEV_LOGIN, env.DEV_INITIAL_PASSWORD);
        const invalid = await validateApiEnvelope(request, env, url); if (invalid) return invalid;
        if (url.pathname === "/api/auth/login") {
          const limited = await enforceAuthThrottle(request, url, env); if (limited) return limited;
          return await authLoginApi(request, url, env);
        }
        if (url.pathname === "/api/auth/logout") return await authLogoutApi(request, url, env);
        if (url.pathname === "/api/auth/register") {
          const limited = await enforceAuthThrottle(request, url, env); if (limited) return limited;
          return await authRegisterApi(request, url, env);
        }
        if (url.pathname === "/api/auth/password") return await authPasswordApi(request, env);
        return Response.json({ error: "not_found" }, { status: 404 });
      } catch (falha) { return await applicationFailure(env, request, "autenticação", "auth_unavailable", falha); }
    }

    // A partir daqui toda rota precisa saber quem está falando.
    if (url.pathname.startsWith("/api/")) {
      try {
        await ensureTables(env, schema.userAccounts, schema.userSessions);
        await ensureCoachAccount(env.DB, coachEmailOf(env), env.COACH_INITIAL_PASSWORD);
        await ensureDevAccount(env.DB, env.DEV_LOGIN, env.DEV_INITIAL_PASSWORD);
        resolvedIdentities.set(request, await resolveApiIdentity(request, env));
      } catch (falha) { return await applicationFailure(env, request, "sessão", "database_unavailable", falha); }
    }

    if (url.pathname === "/api/session") {
      try {
        const email = normalizedAuthenticatedEmail(request);
        if (email) { const limited = await enforceTrafficProtection(request, url, env, email); if (limited) return limited; }
        return await sessionApi(request, env);
      }
      catch (falha) { return await applicationFailure(env, request, "sessão", "database_unavailable", falha); }
    }

    // Chamado pelo Strava, não pelo navegador: autentica-se pelo token de
    // verificação combinado, não por sessão.
    if (url.pathname === "/api/integrations/strava/webhook") {
      try { return await stravaWebhookApi(request, url, env, ctx); }
      catch (falha) { return await applicationFailure(env, request, "webhook do Strava", "strava_webhook_failed", falha); }
    }

    if (url.pathname.startsWith("/api/integrations/callback/")) {
      try { return await integrationCallbackApi(request, url, env, url.pathname.split("/").pop() || ""); }
      catch (falha) { return await applicationFailure(env, request, "conexão com o aplicativo", "integration_connection_failed", falha); }
    }

    // Chamado pelo Atalho do iOS, autenticado por token de ingestão.
    /* O relógio busca o treino do dia pelo mesmo token com que envia o
       resultado: um token, os dois sentidos. */
    if (url.pathname === "/api/ingest/device/workout") {
      try { return await deviceWorkoutApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "treino do aparelho", "device_workout_unavailable", falha); }
    }

    if (url.pathname === "/api/ingest/device") {
      try { return await deviceIngestApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "envio do Apple Saúde", "device_ingest_failed", falha); }
    }

    if (url.pathname.startsWith("/api/student/")) {
      try {
        const identity = resolvedIdentities.get(request) ?? null;
        if (!identity) return Response.json({ error: "authentication_required" }, { status: 401 });
        if (identity.role !== "student") return Response.json({ error: "student_access_required" }, { status: 403 });
        const limited = await enforceTrafficProtection(request, url, env, identity.email); if (limited) return limited;
        const invalid = await validateApiEnvelope(request, env, url); if (invalid) return invalid;
        const duplicate = await preventDuplicateSubmission(request, url, env, identity.email); if (duplicate) return duplicate;
        if (url.pathname === "/api/student/dashboard") return await studentDashboardApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/profile") return await studentProfileApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/performance-tests") return await studentPerformanceTestsApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/pain-reports") return await studentPainApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/feedbacks") return await studentFeedbacksApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/workout-messages") return await workoutMessagesApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/workout-executions") return await studentWorkoutExecutionsApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/integration-preference") return await studentIntegrationPreferenceApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/integrations") return await studentIntegrationsApi(request, env, identity.athleteName, identity.email);
        if (url.pathname === "/api/student/financial") return await studentFinancialApi(request, env, identity.athleteName);
        if (url.pathname === "/api/student/races-records") return await studentRacesRecordsApi(request, env, identity.athleteName);
        return Response.json({ error: "not_found" }, { status: 404 });
      } catch (falha) { return await applicationFailure(env, request, "área do aluno", "database_unavailable", falha); }
    }

    // Quem acabou de se cadastrar tem sessão mas ainda não é um aluno ativo,
    // então esta rota lê a sessão bruta em vez da identidade de aluno.
    if (url.pathname === "/api/access-request") {
      try {
        const session = await identityFromRequest(env.DB, request);
        if (!session) return Response.json({ error:"authentication_required" }, { status:401 });
        const limited = await enforceTrafficProtection(request,url,env,session.email); if(limited)return limited;
        const invalid = await validateApiEnvelope(request, env, url); if(invalid)return invalid;
        const duplicate = await preventDuplicateSubmission(request,url,env,session.email); if(duplicate)return duplicate;
        return await accessRequestApi(request,env,session.email,session.name);
      } catch (falha) { return await applicationFailure(env,request,"solicitação de cadastro","database_unavailable",falha); }
    }

    if (url.pathname.startsWith("/api/")) {
      const accessDenied = requireCoachApiAccess(request);
      if (accessDenied) return accessDenied;
      const actorEmail = normalizedAuthenticatedEmail(request) as string;
      const limited = await enforceTrafficProtection(request, url, env, actorEmail);
      if (limited) return limited;
      const invalid = await validateApiEnvelope(request, env, url); if (invalid) return invalid;
      const duplicate = await preventDuplicateSubmission(request, url, env, actorEmail); if (duplicate) return duplicate;
    }

    if (url.pathname === "/api/dev/accounts") {
      const negado = requireDevApiAccess(request);
      if (negado) return negado;
      try { return await devAccountsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "contas de manutenção", "dev_accounts_unavailable", falha); }
    }

    /* Dois caminhos, um handler. A manutenção chega por /api/dev/coaches, que já
       existia; o proprietário chega por /api/equipe, que é o nome do que ele vê.
       Quem separa o que cada um enxerga é o papel, não a rota. */
    if (url.pathname === "/api/convite") {
      if (!isCoachLevel(resolvedIdentities.get(request) ?? null)) return Response.json({ error: "coach_access_required" }, { status: 403 });
      try { return await conviteApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "convite", "invite_unavailable", falha); }
    }

    if (url.pathname === "/api/dev/coaches" || url.pathname === "/api/equipe") {
      const negado = requireOwnerApiAccess(request);
      if (negado) return negado;
      try {
        const invalido = await validateApiEnvelope(request, env, url); if (invalido) return invalido;
        return await equipeApi(request, env);
      } catch (falha) { return await applicationFailure(env, request, "equipe", "team_unavailable", falha); }
    }

    if (url.pathname === "/api/dev/overview") {
      const negado = requireDevApiAccess(request);
      if (negado) return negado;
      try { return await devOverviewApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "diagnóstico", "dev_overview_unavailable", falha); }
    }

    if (url.pathname === "/api/integrations/strava/subscription") {
      try { return await stravaSubscriptionApi(request, url, env); }
      catch (falha) { return await applicationFailure(env, request, "inscrição do Strava", "strava_subscription_failed", falha); }
    }

    if (url.pathname === "/api/integrations") {
      try { return await integrationsCoachApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "integrações", "database_unavailable", falha); }
    }

    if (url.pathname === "/api/accounts") {
      try { return await coachAccountsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "contas de acesso", "database_unavailable", falha); }
    }

    if (url.pathname === "/api/plans") {
      try { return await customPlansApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "planilhas-base", "plans_unavailable", falha); }
    }

    if (url.pathname === "/api/athletes") {
      try { return await athletesApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "alunos", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/athlete-profile") {
      try { return await athleteProfileApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "cadastro do aluno", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/athlete-planning") {
      try { return await athletePlanningApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "planejamento do aluno", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/plan-template-overrides") {
      try { return await planTemplateOverridesApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "biblioteca de treinos", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/training-zone-defaults") {
      try{return await trainingZoneDefaultsApi(request,env)}catch(error){return await applicationFailure(env,request,"zonas padrão","database_unavailable",error)}
    }
    if(url.pathname==="/api/athlete-pace-zones"){
      try{return await athletePaceZonesApi(request,env)}catch(error){return await applicationFailure(env,request,"zonas individuais","database_unavailable",error)}
    }
    if (url.pathname === "/api/performance-tests") {
      try { return await performanceTestsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "testes de desempenho", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/training-weeks") {
      try { return await trainingWeeksApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "semanas de treino", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/pain-reports") {
      try { return await painReportsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "relatos de dor", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/feedbacks") {
      try { return await feedbacksApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "feedbacks", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/workout-messages") {
      try { return await workoutMessagesApi(request, env); }
      catch (falha) { return await applicationFailure(env,request,"conversa do treino","database_unavailable",falha); }
    }
    if (url.pathname === "/api/workout-executions") {
      try { return await workoutExecutionsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "análise dos treinos", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/integration-overview") {
      try { return await integrationOverviewApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "integrações dos alunos", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/strava-settings") {
      try { return await stravaSettingsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "configuração Strava", "integration_settings_unavailable", falha); }
    }
    if (url.pathname === "/api/integration-readiness") {
      try { return await integrationReadinessApi(request, env); }
      catch { return Response.json({ error:"integration_readiness_unavailable" }, { status:503 }); }
    }
    if (url.pathname === "/api/financial") {
      try { return await financialApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "financeiro", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/races-records") {
      try { return await racesRecordsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "provas e recordes", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/athlete-access") {
      try { return await athleteAccessApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "acesso dos alunos", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/access-requests") {
      try { return await accessRequestsCoachApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "solicitações de cadastro", "database_unavailable", falha); }
    }
    if (url.pathname === "/api/backups") {
      try { return await backupsApi(request, env); }
      catch (falha) { return await applicationFailure(env, request, "backup", "backup_unavailable", falha); }
    }
    if (url.pathname === "/api/security-events") {
      try { return await securityEventsApi(request, env); }
      catch { return Response.json({ error: "security_events_unavailable" }, { status: 503 }); }
    }
    if (url.pathname === "/api/application-errors") {
      try { return await applicationErrorsApi(request, env); }
      catch { return Response.json({ error: "monitoring_unavailable" }, { status: 503 }); }
    }

    if (url.pathname === "/_vinext/image") {
      const allowedWidths = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES];
      return handleImageOptimization(request, {
        fetchAsset: (path) => env.ASSETS.fetch(new Request(new URL(path, request.url))),
        transformImage: async (body, { width, format, quality }) => {
          const result = await env.IMAGES.input(body).transform(width > 0 ? { width } : {}).output({ format, quality });
          return result.response();
        },
      }, allowedWidths);
    }

    return handler.fetch(request, env, ctx);
}

const worker = {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === "*/10 * * * *") ctx.waitUntil((async()=>{await garanteEsquema(env);const pending=await refreshPendingPaces(env);await receberResultadosGarminAutomaticamente(env,pending?3:5)})());
    else ctx.waitUntil(liberarSemanaVigenteAutomaticamente(env, controller.scheduledTime));
  },
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    /* Falhar aqui não pode derrubar a resposta: se o banco estiver fora, quem
       reporta isso é o handler, com a área e o código dele — não uma exceção
       genérica antes de qualquer rota ser escolhida. */
    try { await garanteEsquema(env); } catch { /* o handler reporta */ }
    const response = await routeRequest(request, env, ctx);
    return withSecurityHeaders(request, response);
  },
};

export default worker;
