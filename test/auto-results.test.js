const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { createResultChecker, resolveResult } = require('../auto-results');

const match = { id: 'gs', team: 'Galatasaray', opponent: 'Barcelona',
  tournament: 'UCL', home_or_away: 'Away', fixture_date: '2025-01-20', played: false };
const fixture = {
  fixture: { status: { short: 'FT' }, date: match.fixture_date + 'T20:00:00+00:00' },
  league: { id: 2, round: 'League Stage - 7' },
  teams: { home: { name: 'Barcelona' }, away: { name: 'Galatasaray' } },
  goals: { home: 5, away: 0 }
};

test('scores follow the admin title, including away wins and zero goals', () => {
  assert.deepEqual(resolveResult(match, [fixture]), { score: '0-5', points: 0 });
  for (const [home, away, score, points] of [[1,3,'3-1',3], [0,0,'0-0',1]]) {
    assert.deepEqual(resolveResult(match, [{ ...fixture, goals: { home, away } }]), { score, points });
  }
  assert.deepEqual(resolveResult({ ...match, home_or_away: 'Home' }, [{
    ...fixture, teams: { home: fixture.teams.away, away: fixture.teams.home }
  }]), { score: '5-0', points: 3 });
});

test('reject ambiguous, unfinished, knockout, mismatched and malformed results', () => {
  assert.equal(resolveResult(match, [fixture, fixture]), undefined);
  for (const change of [
    { league: { id: 2, round: 'Round of 16' } },
    { league: { ...fixture.league, id: 3 } },
    { fixture: { ...fixture.fixture, date: '2025-01-21' } },
    { teams: { home: fixture.teams.away, away: fixture.teams.home } },
    { goals: { home: null, away: 0 } },
    ...['2H', 'PST', 'PEN', 'AET', 'ABD'].map(short => ({ fixture: { ...fixture.fixture, status: { short } } }))
  ]) assert.equal(resolveResult(match, [{ ...fixture, ...change }]), undefined);
});

test('no work without a key or eligible rows', async () => {
  let queries = 0;
  const pool = { query() { queries++; } };
  await createResultChecker({ pool })([match]);
  await createResultChecker({ pool, key: 'test' })([
    { ...match, played: true }, { ...match, fixture_date: '2999-01-01' }, { ...match, fixture_date: null }
  ]);
  assert.equal(queries, 0);
});

test('shared claim, automatic save, manual correction and concurrent admin write', async t => {
  const pool = new PGlite();
  t.after(() => pool.close());
  await pool.exec(`
    CREATE TABLE result_poll (id integer primary key, checked_at timestamptz, cycle integer);
    CREATE TABLE matches (id text primary key, played boolean, match_date date, team text,
      opponent text, tournament text, home_or_away text, result_score text, result_points integer);
    INSERT INTO matches VALUES ('gs', false, '2025-01-20', 'Galatasaray', 'Barcelona', 'UCL', 'Away');
  `);
  const saved = [];
  let calls = 0;
  const options = { pool, key: 'test', notify: rows => saved.push(...rows),
    fetchDay: async date => { calls++; assert.equal(date, match.fixture_date); return [fixture]; } };
  const check = createResultChecker(options);
  await Promise.all([check([match]), check([match]), createResultChecker(options)([match])]);
  assert.equal(calls, 1);
  assert.deepEqual(saved, [{ id: 'gs', score: '0-5', points: 0 }]);
  const read = async () => (await pool.query('SELECT played, result_score, result_points FROM matches')).rows[0];
  assert.deepEqual(await read(), { played: true, result_score: '0-5', result_points: 0 });
  const correct = () => pool.exec("UPDATE matches SET played=true, result_score='2-1', result_points=3");
  await correct();
  const manual = { played: true, result_score: '2-1', result_points: 3 };
  assert.deepEqual(await read(), manual);
  await pool.exec("UPDATE result_poll SET checked_at=now()-interval '31 minutes'; UPDATE matches SET played=false, result_score=null, result_points=null");
  await createResultChecker({ ...options, fetchDay: async () => { await correct(); return [fixture]; } })([match]);
  assert.deepEqual(await read(), manual);
  assert.equal(saved.length, 1);
});

test('limit requests to two pending dates, rotate backlog and isolate failures', async () => {
  const calls = [], warnings = [], saved = [];
  let cycle = 0;
  const pool = { query: async sql => sql.includes('INSERT INTO result_poll')
    ? { rows: [{ cycle: cycle++ }] } : { rows: [{ id: 'gs' }] } };
  const options = { pool, key: 'test', notify: rows => saved.push(...rows),
    warn: message => warnings.push(message),
    fetchDay: async date => {
      calls.push(date);
      if (date !== match.fixture_date) throw new Error('timeout');
      return [fixture];
    } };
  const matches = [match, ...['2025-01-18', '2025-01-19'].map(fixture_date => ({ ...match, fixture_date }))];
  for (let i = 0; i < 2; i++) await createResultChecker(options)(matches);
  assert.deepEqual(calls, ['2025-01-20', '2025-01-19', '2025-01-20', '2025-01-18']);
  assert.equal(warnings.length, 2);
  assert.equal(saved.length, 2);
});
