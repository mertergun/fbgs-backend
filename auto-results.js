const leagues = { UCL: 2, UEL: 3, UECL: 848 };
const aliases = new Map([
  ['marseille', 'olympiquemarseille'], ['unionstgilloise', 'unionsaintgilloise'],
  ['royalunionsg', 'unionsaintgilloise'],
  ['omonianicosia', 'omonia'],
  ['sportinglisbon', 'sportingcp'],
  ['vfbstuttgart', 'stuttgart'], ['aekathensfc', 'aekathens'],
  ['kups', 'kupskuopio'], ['fkcrvenazvezda', 'redstarbelgrade'],
  ['crvenazvezda', 'redstarbelgrade'], ['lasklinz', 'lask'],
  ['slaviapraha', 'slaviaprague']
]);

function club(name) {
  if (typeof name !== 'string') return '';
  const key = name.normalize('NFD').toLowerCase().replace(/ı/g, 'i').replace(/[^a-z0-9]/g, '');
  return aliases.get(key) || key;
}

function resolveResult(match, fixtures) {
  const away = match.home_or_away === 'Away';
  if (!away && match.home_or_away !== 'Home') return;
  const [home, visitor] = away ? [match.opponent, match.team] : [match.team, match.opponent];
  const candidates = fixtures.filter(f =>
    f?.league?.id === leagues[match.tournament] &&
    /^League (?:Stage|Phase)(?: - \d+)?$/i.test(f.league.round) &&
    f.fixture?.date?.slice(0, 10) === match.fixture_date &&
    club(f.teams?.home?.name) === club(home) &&
    club(f.teams?.away?.name) === club(visitor)
  );
  if (candidates.length !== 1 || candidates[0].fixture.status?.short !== 'FT') return;
  const { home: h, away: a } = candidates[0].goals || {};
  if (![h, a].every(n => Number.isInteger(n) && n >= 0 && n <= 99)) return;
  const [scored, conceded] = away ? [a, h] : [h, a];
  return { score: scored + '-' + conceded, points: scored === conceded ? 1 : scored > conceded ? 3 : 0 };
}

async function fetchFixtures(date, key) {
  const response = await fetch('https://v3.football.api-sports.io/fixtures?date=' + date, {
    headers: { 'x-apisports-key': key }, signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('API-Football HTTP ' + response.status);
  const data = await response.json();
  if (Object.keys(data.errors || {}).length || !Array.isArray(data.response) || data.paging?.total > 1) {
    throw new Error('Invalid or incomplete API-Football response. Check plan, season and quota.');
  }
  return data.response;
}

function createResultChecker({ pool, key, notify, fetchDay = fetchFixtures, warn = console.warn }) {
  let nextAttempt = 0;
  return async function check(matches) {
    const now = Date.now();
    if (!key || now < nextAttempt) return;
    const pending = matches.filter(m => !m.played && Object.hasOwn(leagues, m.tournament)
      && Date.parse(m.fixture_date) <= now);
    if (!pending.length) return;
    nextAttempt = now + 60000;
    // One atomic claim across all processes. Never hold a connection during HTTP.
    const claim = await pool.query(`
      INSERT INTO result_poll (id, checked_at, cycle) VALUES (1, now(), 0)
      ON CONFLICT (id) DO UPDATE SET checked_at = now(), cycle = result_poll.cycle + 1
      WHERE result_poll.checked_at <= now() - interval '30 minutes'
      RETURNING cycle`);
    if (!claim.rows.length) return;
    nextAttempt = now + 30 * 60000;
    // Prioritize the newest date and rotate through older unresolved dates.
    const dates = [...new Set(pending.map(m => m.fixture_date))].sort().reverse();
    const selected = [dates.shift()];
    if (dates.length) selected.push(dates[claim.rows[0].cycle % dates.length]);
    const saved = [];
    for (const date of selected) {
      try {
        const fixtures = await fetchDay(date, key);
        for (const m of pending.filter(row => row.fixture_date === date)) {
          const result = resolveResult(m, fixtures);
          if (!result) continue;
          const { score, points } = result;
          const update = await pool.query(`
            UPDATE matches SET played = true, result_score = $1, result_points = $2
            WHERE id = $3 AND played IS NOT TRUE AND match_date = $4
              AND team = $5 AND opponent = $6 AND tournament = $7 AND home_or_away = $8
            RETURNING id`, [score, points, m.id, date, m.team, m.opponent, m.tournament, m.home_or_away]);
          if (update.rows.length) saved.push({ id: m.id, score, points });
        }
      } catch (error) {
        warn('Automatic result check failed for ' + date, error.message);
      }
    }
    if (saved.length) await notify(saved);
  };
}

module.exports = { createResultChecker, resolveResult };
