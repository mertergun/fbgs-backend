const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { parseHTML } = require('linkedom');
const { PGlite } = require('@electric-sql/pglite');

test('inactive predictions stay on individual matches only, and return on activation', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE players (id int, name text, is_active int);
    CREATE TABLE rooms (id int, invite_token text, is_locked boolean);
    CREATE TABLE room_players (room_id int, player_id int);
    CREATE TABLE matches (id varchar, team text, opponent text, match_date date,
      tournament text, played boolean, result_points int);
    CREATE TABLE guesses (id int, player_id int, match_id varchar, points int,
      bonus_points int default 0, bonus_reason text, guessed_at timestamp);
    INSERT INTO players VALUES (1,'Ada',1),(2,'Ben',0),(3,'Ada',0),(4,'Cem',1);
    INSERT INTO rooms VALUES (1,'room_test',true);
    INSERT INTO room_players SELECT 1,id FROM players;
    INSERT INTO matches VALUES ('gs','Galatasaray','Barcelona','2026-10-13','UCL',true,3);
    INSERT INTO guesses (id,player_id,match_id,points) VALUES (1,2,'gs',1),(2,3,'gs',0),(3,1,'gs',3);
  `);
  const { pool } = require('../db');
  t.mock.method(pool, 'query', async (...args) => {
    const result = await db.query(...args);
    return { ...result, rowCount: result.affectedRows };
  });
  process.env.ADMIN_CODE = 'test-admin';
  const { server } = require('../server');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  async function api(path, options) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, options);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  }
  const weekly = () => api('weekly-competition?roomId=1&roundId=round-gs');
  const leaderboard = () => api('leaderboard?roomId=1');
  const active = await leaderboard();
  assert.deepEqual(active.map(p => p.playerId), [1,4]);
  assert.deepEqual((await weekly()).standings.map(p => p.playerId), [1,4]);

  const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
  const { document } = parseHTML(html);
  const context = vm.createContext({
    document, currentPlayer: null, currentRoom: { isLocked: true }, aiBubbleHTML: () => '',
    allMatches: [{ id:'gs', team:'Galatasaray', opponent:'Barcelona', tournament:'UCL',
      played:true, actualPoints:3, matchDate:'2026-10-13' }],
    allGuesses: await api('guesses?token=room_test'), allLeaderboard: active
  });
  vm.runInContext(html.slice(html.indexOf('const TEAM_META'), html.indexOf('function populateMatchesCarousel()'))
    + html.slice(html.indexOf('function renderWeeklyPredictions('), html.indexOf('function showView(')), context);
  context.renderLeaderboard();
  context.renderWeeklyPredictions({ matchIds:['gs'] });
  context.populateMatchList('all');
  const text = selector => document.querySelector(selector).textContent;
  assert.doesNotMatch(text('#leaderboardList'), /Ben/);
  assert.match(text('#leaderboardList'), /Cem/);
  assert.match(text('#teamSummaryRow'), /ortalaması: 3.0/);
  assert.doesNotMatch(text('#weeklyPredictionsContent'), /Ben/);
  assert.equal(text('.weekly-guess'), '3');
  assert.match(text('#guess-list-gs'), /Ben/);
  assert.equal(document.querySelectorAll('#guess-list-gs .player-name').length, 3);

  await api('admin/players/2', { method:'PUT', headers:{ 'x-admin-code':'test-admin',
    'content-type':'application/json' }, body: JSON.stringify({isActive:true}) });
  context.allLeaderboard = await leaderboard();
  context.renderLeaderboard();
  context.renderWeeklyPredictions({ matchIds:['gs'] });
  assert.match(text('#leaderboardList'), /Ben/);
  assert.match(text('#weeklyPredictionsContent'), /Ben/);
  assert.ok((await weekly()).standings.some(p => p.playerId === 2));
});
