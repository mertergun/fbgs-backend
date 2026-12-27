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
  return inspectFixture(match, fixtures).result;
}

function inspectFixture(match, fixtures) {
  const away = match.home_or_away === 'Away';
  if (!away && match.home_or_away !== 'Home') return { reason: 'Unknown venue' };
  const [home, visitor] = away ? [match.opponent, match.team] : [match.team, match.opponent];
  const candidates = fixtures.filter(f =>
    f?.league?.id === leagues[match.tournament] &&
    /^League (?:Stage|Phase)(?: - \d+)?$/i.test(f.league.round) &&
    f.fixture?.date?.slice(0, 10) === match.fixture_date &&
    club(f.teams?.home?.name) === club(home) &&
    club(f.teams?.away?.name) === club(visitor)
  );
  if (!candidates.length) return { reason: 'No matching league fixture. Verify names, date and venue.' };
  if (candidates.length > 1) return { reason: 'Multiple matching fixtures' };
  const status = candidates[0].fixture.status?.short;
  if (status !== 'FT') return { reason: 'Awaiting full time (' + (status || 'unknown') + ')' };
  const { home: h, away: a } = candidates[0].goals || {};
  if (![h, a].every(n => Number.isInteger(n) && n >= 0 && n <= 99)) return { reason: 'Missing or invalid score' };
  const [scored, conceded] = away ? [a, h] : [h, a];
  return { result: { score: scored + '-' + conceded, points: scored === conceded ? 1 : scored > conceded ? 3 : 0 } };
}

async function fetchFixtures(date, key) {
  const response = await fetch('https://v3.football.api-sports.io/fixtures?date=' + date, {
    headers: { 'x-apisports-key': key }, signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('API-Football HTTP ' + response.status);
  const data = await response.json();
  if (data.errors?.plan) throw new Error('API-Football plan does not cover this date.');
  if (data.errors?.requests || data.errors?.rateLimit) throw new Error('API-Football request limit reached.');
  if (Object.keys(data.errors || {}).length || !Array.isArray(data.response) || data.paging?.total > 1) {
    throw new Error('Invalid or incomplete API-Football response. Check plan, season and quota.');
  }
  return data.response;
}

function pendingMatches(matches, now) {
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - 86400000).toISOString().slice(0, 10);
  return matches.filter(m => !m.played && Object.hasOwn(leagues, m.tournament)
    && m.fixture_date && m.fixture_date <= today)
    .map(m => ({ ...m, eligible: m.fixture_date === today || m.fixture_date === yesterday }));
}

async function resultStatus(pool, matches, key, now = Date.now()) {
  const { rows } = await pool.query('SELECT checked_at, report FROM result_poll WHERE id = 1');
  const last = rows[0];
  const pending = pendingMatches(matches, now).map(m => {
    const prior = last?.report?.unresolved.find(r => r.id === m.id && r.date === m.fixture_date);
    const reason = !m.eligible ? 'Outside free window. Enter manually.'
      : !key ? 'API key missing' : prior?.reason || 'Awaiting check';
    return { id: m.id, title: m.team + ' vs ' + m.opponent, date: m.fixture_date, eligible: m.eligible, reason };
  });
  return { enabled: Boolean(key), checkedAt: last?.checked_at, report: last?.report, pending };
}

function createResultChecker({ pool, key, notify, fetchDay = fetchFixtures, warn = console.warn, clock = Date.now }) {
  let nextAttempt = 0;
  return async function check(matches, manual = false) {
    const now = clock();
    if (!key) return 'API key missing';
    if (!manual && now < nextAttempt) return;
    const pending = pendingMatches(matches, now).filter(m => m.eligible);
    if (!pending.length) return 'No eligible matches today or yesterday (UTC).';
    nextAttempt = now + 60000;
    // Manual retries bypass the cooldown once complete. Recover abandoned claims after a minute.
    const claim = await pool.query(`
      INSERT INTO result_poll (id, checked_at, cycle) VALUES (1, now(), 0)
      ON CONFLICT (id) DO UPDATE SET checked_at = now(), cycle = result_poll.cycle + 1, report = NULL
      WHERE result_poll.checked_at <= now() - interval '30 minutes'
         OR ($1::boolean AND (result_poll.report IS NOT NULL
             OR result_poll.checked_at <= now() - interval '1 minute'))
      RETURNING cycle`, [manual]);
    if (!claim.rows.length) return 'A check is already running. Refresh shortly.';
    nextAttempt = now + 30 * 60000;
    const dates = [...new Set(pending.map(m => m.fixture_date))].sort().reverse();
    const saved = [];
    const report = { manual, saved: 0, errors: [], unresolved: [] };
    const skip = (m, reason) => report.unresolved.push({ id: m.id, date: m.fixture_date, reason });
    for (const date of dates) {
      const group = pending.filter(m => m.fixture_date === date);
      let fixtures;
      try {
        fixtures = await fetchDay(date, key);
      } catch (error) {
        const message = error.message?.startsWith('API-Football ') ? error.message
          : 'Provider request failed. Check connection, API key and quota.';
        report.errors.push({ date, message });
        warn('Automatic result check failed for ' + date, message);
        for (const m of group) skip(m, 'Provider error');
        continue;
      }
      for (const m of group) {
        try {
          const { result, reason } = inspectFixture(m, fixtures);
          if (!result) { skip(m, reason); continue; }
          const { score, points } = result;
          const update = await pool.query(`
            UPDATE matches SET played = true, result_score = $1, result_points = $2
            WHERE id = $3 AND played IS NOT TRUE AND match_date = $4
              AND team = $5 AND opponent = $6 AND tournament = $7 AND home_or_away = $8
            RETURNING id`, [score, points, m.id, date, m.team, m.opponent, m.tournament, m.home_or_away]);
          if (update.rows.length) saved.push({ id: m.id, score, points });
          else skip(m, 'Fixture changed during check');
        } catch (error) {
          warn('Result processing failed for ' + m.id, error.message);
          report.errors.push({ date, message: 'Could not process ' + m.id });
          skip(m, 'Processing error');
        }
      }
    }
    report.saved = saved.length;
    await pool.query('UPDATE result_poll SET report = $1::jsonb WHERE id = 1 AND cycle = $2',
      [JSON.stringify(report), claim.rows[0].cycle]);
    if (saved.length) await notify(saved);
    return report.errors.length ? 'Check finished with errors.' : 'Check complete.';
  };
}

module.exports = { createResultChecker, resolveResult, resultStatus };
