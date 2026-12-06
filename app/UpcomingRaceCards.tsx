"use client";
import { useEffect, useState } from "react";
import { api, describeError } from "./api-client";
import { daysUntilRace, raceDateLabel, saoPauloDate, upcomingRaces, type AthleteRace } from "../shared/races";

export default function UpcomingRaceCards({ athleteName }: { athleteName: string }) {
  const [data, setData] = useState<{ races: AthleteRace[]; today: string } | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    api.get<{ races: AthleteRace[] }>(`/api/races-records?athlete=${encodeURIComponent(athleteName)}`)
      .then(result => {
        if (active) setData({ races: result.races ?? [], today: saoPauloDate(new Date()) });
      })
      .catch(error => {
        if (active) setError(describeError(error, "Não foi possível consultar as próximas provas."));
      });
    return () => { active = false; };
  }, [athleteName, retry]);

  const races = data ? upcomingRaces(data.races, data.today) : [];

  return (
    <section className="upcoming-races" aria-label="Próximas provas do aluno">
      <span className="overline">{races.length === 1 ? "Próxima prova" : "Próximas provas"}</span>
      {error ? (
        <div className="upcoming-race-card">
          <p role="alert">{error}</p>
          <button type="button" onClick={() => { setError(""); setData(null); setRetry(value => value + 1); }}>
            Tentar novamente
          </button>
        </div>
      ) : !data ? (
        <p role="status">Consultando provas…</p>
      ) : races.length === 0 ? (
        <p>Nenhuma prova futura cadastrada para este aluno.</p>
      ) : (
        <div className="upcoming-race-list">
          {races.map(race => {
            const days = daysUntilRace(race.race_date, data.today);
            const countdown = days === 0 ? "Hoje" : days === 1 ? "Em 1 dia" : `Em ${days} dias`;
            return (
              <article key={race.id} className="upcoming-race-card">
                <header><h3>{race.name}</h3><b>{countdown}</b></header>
                <dl>
                  <div><dt>Data</dt><dd><time dateTime={race.race_date}>{raceDateLabel(race.race_date)}</time></dd></div>
                  <div><dt>Distância</dt><dd>{race.distance}</dd></div>
                  {race.city && <div><dt>Local</dt><dd>{race.city}</dd></div>}
                </dl>
                <p>{race.priority || "Prioridade a definir"} · {race.status || "Aguardando análise"}</p>
                {race.goal && <p>Objetivo: {race.goal}</p>}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
