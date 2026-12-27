const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { createResultChecker, resolveResult, resultStatus } = require('../auto-results');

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
    CREATE TABLE result_poll (id integer primary key, checked_at timestamptz, cycle integer, report jsonb);
    CREATE TABLE matches (id text primary key, played boolean, match_date date, team text,
      opponent text, tournament text, home_or_away text, result_score text, result_points integer);
    INSERT INTO matches VALUES ('gs', false, '2025-01-20', 'Galatasaray', 'Barcelona', 'UCL', 'Away');
  `);
  const saved = [];
  let calls = 0;
  const options = { pool, clock: () => Date.parse(match.fixture_date), key: 'test', notify: rows => saved.push(...rows),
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
  const status = await resultStatus(pool, [], 'test');
  assert.equal(status.report.saved, 1);
  assert.equal(status.report.manual, false);
  await pool.exec("UPDATE matches SET played=false, result_score=null, result_points=null");
  await createResultChecker({ ...options, fetchDay: async () => { await correct(); return [fixture]; } })([match], true);
  assert.deepEqual(await read(), manual);
  assert.equal(saved.length, 1);
  assert.equal((await resultStatus(pool, [], 'test')).report.manual, true);
  await pool.exec('UPDATE result_poll SET report=null');
  await createResultChecker(options)([match], true);
  assert.equal(calls, 1);
});

test('skip expired dates and isolate provider failures', async () => {
  const calls = [], warnings = [], saved = [];
  let cycle = 0;
  const pool = { query: async sql => sql.includes('INSERT INTO result_poll')
    ? { rows: [{ cycle: cycle++ }] } : { rows: [{ id: 'gs' }] } };
  const options = { pool, clock: () => Date.parse(match.fixture_date), key: 'test', notify: rows => saved.push(...rows),
    warn: message => warnings.push(message),
    fetchDay: async date => {
      calls.push(date);
      if (date !== match.fixture_date) throw new Error('timeout');
      return [fixture];
    } };
  const matches = [match, ...['2025-01-18', '2025-01-19'].map(fixture_date => ({ ...match, fixture_date }))];
  await createResultChecker(options)(matches);
  assert.deepEqual(calls, ['2025-01-20', '2025-01-19']);
  assert.equal(warnings.length, 1);
  assert.equal(saved.length, 1);
});

test('UTC year boundary and unresolved fixture diagnostics', async () => {
  const now = Date.parse('2028-01-01T00:00:01Z');
  const matches = ['2027-12-30','2027-12-31','2028-01-01','2028-01-02'].map(fixture_date =>
    ({ ...match, fixture_date, id: fixture_date }));
  let report;
  const pool = { query: async (sql, params) => {
    if (sql.startsWith('UPDATE result_poll')) report = JSON.parse(params[0]);
    return { rows: [{ cycle: 0, report }] };
  } };
  const calls = [];
  await createResultChecker({ pool, key: 'secret', clock: () => now, warn() {},
    fetchDay: async date => {
      calls.push(date);
      if (date === '2027-12-31') throw new Error('secret');
      return [{ ...fixture, fixture: { date, status: { short: '2H' } } }];
    }
  })(matches);
  assert.deepEqual(calls, ['2028-01-01','2027-12-31']);
  const data = await resultStatus(pool, matches, 'secret', now);
  assert.equal(data.pending.length, 3);
  assert.match(data.pending[0].reason, /manually/);
  assert.match(data.pending[1].reason, /Provider error/);
  assert.match(data.pending[2].reason, /2H/);
  assert.equal(data.report.errors.length, 1);
  assert.ok(!JSON.stringify(data).includes('secret'));
});

test('admin shows diagnostics, retries once and refreshes the match list', async () => {
  const { parseHTML } = require('linkedom');
  const vm = require('node:vm');
  const html = require('node:fs').readFileSync(require.resolve('../public/admin.html'), 'utf8');
  const { document } = parseHTML(html);
  const calls = [];
  const context = vm.createContext({
    document, window: { location: { origin: '' }, addEventListener() {} },
    localStorage: { getItem() { return ''; } }, tailwind: {}, console,
    fetch: async (url, opts) => {
      calls.push([url, opts.method]);
      const data = url === '/api/matches' ? [] : {
        enabled: true, checkedAt: '2027-01-19T23:00:00Z',
        report: { manual: opts.method === 'POST', saved: 0, errors: [{ date: '2027-01-19', message: 'Provider error' }] },
        pending: [{ eligible: true, title: 'Galatasaray vs Feyenoord', date: '2027-01-19', reason: 'Provider error' }]
      };
      return { ok: true, json: async () => data };
    }
  });
  vm.runInContext(html.split('<script>')[1].split('</script>')[0], context);
  await context.loadCheck();
  const button = document.getElementById('check-results');
  assert.match(document.getElementById('check-pending').textContent, /Galatasaray vs Feyenoord/);
  assert.match(document.getElementById('check-status').textContent, /Provider error/);
  assert.equal(button.disabled, false);
  button.click();
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['/api/admin/result-check', 'GET'], ['/api/admin/result-check', 'POST'], ['/api/matches', undefined]]);
  assert.match(document.getElementById('check-status').textContent, /Manual/);
  context.renderCheck({ enabled: false, pending: [] });
  assert.equal(button.disabled, true);
});
