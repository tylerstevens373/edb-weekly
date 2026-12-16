// EDB recap data collector. Run inside a logged-in fantrax.com tab.
// Returns a compact JSON-able object; stores it on window.__edb too.
(async () => {
  const OPTS = window.__edbOpts || {};
  const LEAGUE = OPTS.league || '1v9ir5x1mqqv88hj';
  const CATS = ['FG%', '3PTM', 'FT%', 'PTS', 'REB', 'AST', 'ST', 'BLK', 'TO'];
  const now = OPTS.now || Date.now();

  async function fx(lid, method, data) {
    const r = await fetch('/fxpa/req?leagueId=' + lid, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgs: [{ method, data: Object.assign({ leagueId: lid }, data || {}) }] })
    }).then(r => r.json());
    const resp = r.responses && r.responses[0];
    if (!resp || !resp.data) throw new Error(method + ': ' + JSON.stringify(r.pageError || r).slice(0, 200));
    return resp.data;
  }
  const fxea = (path) => fetch('/fxea/general/' + path).then(r => r.json());
  const num = (s) => { if (s == null || s === '' || s === '-') return null; const n = parseFloat(String(s).replace(/[^0-9.\-]/g, '')); return isNaN(n) ? null : n; };
  const parseTs = (s) => Date.parse(s.replace(/\.0(?=[-+])/, '').replace(/([-+]\d\d)(\d\d)$/, '$1:$2'));

  // ---------- league + teams ----------
  // Fantrax's public /fxea API started requiring an API key in December 2026; when it refuses, rebuild what we used from
  // it (scoring periods, divisions, future picks, last summer's rookie draft) from the logged-in /fxpa API and last week's data.json.
  const fxeaOk = (j) => j && !j.error;
  let prevData = null;
  const previous = async () => prevData || (prevData = await fetch('https://raw.githubusercontent.com/tylerstevens373/edb-weekly/main/data.json', { cache: 'no-store' }).then(r => r.json()).catch(() => ({})));
  let info = await fxea('getLeagueInfo?leagueId=' + LEAGUE).catch(() => null);
  if (!fxeaOk(info) || !info.scoringPeriods) {
    const sched = await fx(LEAGUE, 'getStandings', { view: 'SCHEDULE' });
    const day = (str) => { const t = new Date(str.replace(/^\w{3} /, '')); t.setHours(0, 0, 0, 0); return t.getTime(); };
    const scoringPeriods = (sched.tableList || []).map((t, i) => {
      const m = /\((.+?) - (.+?)\)/.exec(t.subCaption || '') || [];
      // Fantrax closes each period Monday evening; keep that so "finished" means the same thing as before
      return { number: i + 1, startDate: day(m[1]), endDate: day(m[2]) + 86400000 + 19 * 3600000 - 1000, playoff: !/^Scoring Period/.test(t.caption) };
    });
    // divisions don't change mid-season: take them from last week's data, names from the live standings
    const prev = await previous();
    const prevDiv = {}; (prev.teams || []).forEach(t => { prevDiv[t.id] = t.division; });
    const teamInfo = {};
    const all = await fx(LEAGUE, 'getStandings', { view: 'ALL' });
    (all.tableList || []).forEach(tb => (tb.rows || []).forEach(r => { const f = r.fixedCells.find(x => x.teamId); if (f && !teamInfo[f.teamId]) teamInfo[f.teamId] = { id: f.teamId, name: f.content, division: prevDiv[f.teamId] || tb.caption }; }));
    const lastReg = scoringPeriods.filter(p => !p.playoff).length;
    info = { leagueName: null, scoringPeriods, teamInfo, playoffs: { lastRegularSeasonPeriod: lastReg, numPlayoffTeams: prev.numPlayoffTeams || 6 } };
  }
  const settings = (await fx(LEAGUE, 'getFantasyLeagueInfo')).fantasySettings || {};
  // A week counts as finished from midnight (local time) on its closing day: Fantrax closes the period Monday evening,
  // but the last games are Sunday night, so a Monday-morning run can already recap it.
  const dayStart = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const toTs = (x) => typeof x === 'number' ? x : parseTs(x);
  const periods = info.scoringPeriods.map(p => { const end = toTs(p.endDate); return { n: p.number, start: toTs(p.startDate), end, done: dayStart(end) }; });
  const lastRegular = info.playoffs ? info.playoffs.lastRegularSeasonPeriod : periods.length;
  const completed = periods.filter(p => p.done <= now).map(p => p.n);
  const lastCompleted = completed.length ? Math.max(...completed) : 0;
  const current = lastCompleted ? Math.min(lastCompleted + 1, periods.length) : 1;
  const phase = lastCompleted === 0 && now < periods[0].start ? 'preseason' : (lastCompleted >= periods.length ? 'complete' : 'inseason');

  const standingsRaw = await fx(LEAGUE, 'getStandings', { view: 'ALL' });
  const teamInfo = standingsRaw.fantasyTeamInfo || {};
  const teams = Object.values(info.teamInfo).map(t => ({
    id: t.id, name: t.name, division: t.division,
    short: (teamInfo[t.id] || {}).shortName || '', logo: (teamInfo[t.id] || {}).logoUrl512 || ''
  }));

  // ---------- standings ----------
  function parseStandings(raw) {
    return (raw.tableList || []).map(t => ({
      caption: t.caption,
      rows: (t.rows || []).map(r => {
        const c = r.cells.map(x => x.content);
        const team = r.fixedCells.find(f => f.teamId) || {};
        return { rank: num(r.fixedCells[0].content), id: team.teamId, name: team.content,
          w: num(c[0]), l: num(c[1]), t: num(c[2]), pct: c[3], div: c[4], gb: c[5], pf: num(c[7]), pa: num(c[8]), streak: c[9] };
      })
    }));
  }
  const standings = parseStandings(standingsRaw).filter(t => t.caption === 'Standings');

  // ---------- schedule / results ----------
  function parseSchedule(raw) {
    return (raw.tableList || []).map((t, i) => {
      const hdr = t.header.cells.map(c => c.shortName);
      const rows = t.rows || [];
      const out = [];
      for (let k = 0; k + 1 < rows.length; k += 2) {
        const side = (r) => {
          const f = r.fixedCells.find(x => x.teamId) || {};
          const vals = {}; hdr.forEach((h, j) => { vals[h] = r.cells[j] ? (r.cells[j].toolTip || r.cells[j].content) : null; });
          const cats = {}; CATS.forEach(cn => { cats[cn] = num(vals[cn]); });
          return { id: f.teamId, name: f.content, w: num(vals.W), l: num(vals.L), t: num(vals.T), cats };
        };
        out.push({ away: side(rows[k]), home: side(rows[k + 1]) });
      }
      return { n: i + 1, caption: t.caption, dates: t.subCaption, matchups: out };
    });
  }
  const schedRaw = await fx(LEAGUE, 'getStandings', { view: 'SCHEDULE' });
  const schedule = parseSchedule(schedRaw);
  schedule.forEach(s => { const p = periods.find(x => x.n === s.n); s.complete = !!p && p.done <= now; s.playoff = s.n > lastRegular; });

  // ---------- players ----------
  const seasonCode = (settings.season && settings.season.id) || '41n';
  async function playerTable(lid, code, extra) {
    const d = await fx(lid, 'getPlayerStats', Object.assign({ statusOrTeamFilter: 'ALL_TAKEN', pageNumber: '1', maxResultsPerPage: '500', seasonOrProjection: code, scoringCategoryType: '5' }, extra || {}));
    const hdr = d.tableHeader.cells.map(c => c.shortName);
    return d.statsTable.map(p => {
      const v = {}; hdr.forEach((h, j) => { if (!(h in v)) v[h] = p.cells[j] ? p.cells[j].content : null; }); // two columns are both called "Ros"; the first is roster status
      const owner = p.cells.find(c => c && c.teamId) || {}; // the owner sits in a different column in date-range tables
      const cats = {}; CATS.forEach(cn => { cats[cn] = num(v[cn]); });
      const inj = (p.scorer.icons || []).filter(i => /return|Out|Game-time|Day-to-Day|Indefinitely|Questionable|Doubtful|season/i.test(i.tooltip) && !/^[A-Z][a-z]{2} \d+, \d/.test(i.tooltip)).map(i => i.tooltip);
      return { id: p.scorer.scorerId, name: p.scorer.name, nba: p.scorer.teamShortName, pos: p.scorer.posShortNames,
        img: p.scorer.headshotUrl, owner: owner.teamId, ros: v.Ros === 'BN' ? 'Res' : v.Ros, age: num(v.Age), score: num(v.Score), gp: num(v.GP), cats, inj };
    });
  }
  const rostered = await playerTable(LEAGUE, 'PROJECTION_0_' + seasonCode + '_SEASON', {});
  const players = {};
  if (lastCompleted > 0) {
    const lp = periods.find(p => p.n === lastCompleted);
    const etDate = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const wk = await playerTable(LEAGUE, 'SEASON_' + seasonCode + '_BY_DATE', { timeframeTypeCode: 'BY_DATE', startDate: etDate(lp.start), endDate: etDate(lp.end) });
    players.week = wk.filter(p => p.cats.PTS).sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 40);
    const ytd = await playerTable(LEAGUE, 'SEASON_' + seasonCode + '_YEAR_TO_DATE', {});
    players.season = ytd.filter(p => p.cats.PTS).sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 60);
  }
  players.topProjected = rostered.filter(p => p.ros === 'Act' || p.ros === 'Res').sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 36)
    .map(p => ({ id: p.id, name: p.name, nba: p.nba, pos: p.pos, img: p.img, owner: p.owner, age: p.age, score: p.score }));

  // ---------- dynasty inputs: per-game projections for every rostered player, future picks, last rookie draft ----------
  // Projections, per game. Fantrax's projection tables have changed shape twice this season (whole-week totals passed off
  // as per-game numbers; a games column that holds minutes), so: read the "Standard" per-game table, sanity-check it
  // against last season and this season, and lean on this season's actual numbers as games pile up.
  const PG = { scoringCategoryType: '1', timeframeTypeCode: 'PROJECTED_WEEKLY' }; // Fantrax's "Projected - Per Game" view
  const perGameRaw = await playerTable(LEAGUE, 'PROJECTION_0_' + seasonCode + '_EVENT_PROJECTED_WEEKLY', PG);
  const ytdPg = await playerTable(LEAGUE, 'SEASON_' + seasonCode + '_YEAR_TO_DATE', { scoringCategoryType: '7', timeframeTypeCode: 'YEAR_TO_DATE' });
  const ytdTot = await playerTable(LEAGUE, 'SEASON_' + seasonCode + '_YEAR_TO_DATE', { timeframeTypeCode: 'YEAR_TO_DATE' });
  const ytdById = {}; ytdPg.forEach(p => { ytdById[p.id] = p; }); ytdTot.forEach(p => { if (ytdById[p.id]) ytdById[p.id].gpN = p.gp || 0; });
  const totById = {}; rostered.forEach(p => { totById[p.id] = p; });
  // projected games for the season: games played so far plus the rest-of-season total divided by the per-game rate
  // (the totals table's GP column now holds something else, so it is only used when it looks like a game count)
  const gpById = {}; perGameRaw.forEach(p => {
    const t = totById[p.id], played = ytdById[p.id] ? ytdById[p.id].gpN || 0 : 0;
    // a whole number is a season total; a fractional one (what Fantrax shows now) is games left in the season
    let g = t && t.gp != null && t.gp <= 82 ? (t.gp % 1 ? played + t.gp : t.gp) : null;
    if (g == null && t && t.cats.PTS && p.cats.PTS) g = played + Math.round(t.cats.PTS / p.cats.PTS);
    gpById[p.id] = g == null || !p.gp ? 55 : Math.min(82, g); // out this week (injured): assume a typical 55 games
  });
  const perGame = perGameRaw;
  // Blend Fantrax's projection with last season's per-game stats. Fantrax projections sometimes miss role changes
  // (a new starter projected as a backup), so last season gets up to 60% weight, scaled down for players who
  // played fewer than 50 games. Rookies and players with under 10 games keep the pure projection.
  const lastCode = (await (async () => {
    const d = await fx(LEAGUE, 'getPlayerStats', { statusOrTeamFilter: 'ALL_TAKEN', pageNumber: '1', maxResultsPerPage: '1' });
    const list = (d.displayedLists && d.displayedLists.displayedSeasonOrProjections) || [];
    const m = list.map(x => x.code).find(c => /^SEASON_\w+_YEAR_TO_DATE$/.test(c) && c !== 'SEASON_' + seasonCode + '_YEAR_TO_DATE');
    return m || null;
  })());
  const last = {};
  if (lastCode) {
    const lpg = await playerTable(LEAGUE, lastCode, { statusOrTeamFilter: 'ALL', timeframeTypeCode: 'YEAR_TO_DATE', maxResultsPerPage: '1500', scoringCategoryType: '7' });
    const ltot = await playerTable(LEAGUE, lastCode, { statusOrTeamFilter: 'ALL', timeframeTypeCode: 'YEAR_TO_DATE', maxResultsPerPage: '1500', scoringCategoryType: '5' });
    const lgp = {}; ltot.forEach(p => { lgp[p.id] = p.gp || 0; });
    lpg.forEach(p => { if ((lgp[p.id] || 0) >= 10) last[p.id] = { gp: lgp[p.id], cats: p.cats }; });
  }
  const dynPlayers = perGame.filter(p => p.owner).map(p => {
    const l = last[p.id], y = ytdById[p.id], yg = y ? y.gpN || 0 : 0;
    // a projection far above anything he has actually done is a data glitch: drop it
    const ref = Math.max(l ? l.cats.PTS || 0 : 0, yg >= 3 ? y.cats.PTS || 0 : 0);
    // ...and a near-zero one usually means he is hurt this week, which says nothing about his per-game value
    const projOk = p.cats.PTS != null && p.gp > 0 && !(ref && p.cats.PTS > 1.5 * ref + 6) && !(ref > 8 && p.cats.PTS < 0.4 * ref);
    const w = l ? (projOk ? 0.6 * Math.min(1, l.gp / 50) : 1) : 0;
    const wy = yg ? yg / (yg + 15) : 0;
    const cats = {};
    CATS.forEach(c => {
      let v = projOk ? (p.cats[c] || 0) : (l ? 0 : (y ? y.cats[c] || 0 : 0));
      if (l) v = w * (l.cats[c] || 0) + (1 - w) * v;
      if (wy && y && y.cats[c] != null) v = wy * y.cats[c] + (1 - wy) * v;
      cats[c] = +v.toFixed(3);
    });
    return Object.assign({ id: p.id, n: p.name, t: p.nba, pos: p.pos, own: p.owner, ros: p.ros, age: p.age, gp: gpById[p.id] || 0, sc: p.score, w: +w.toFixed(2), wy: +wy.toFixed(2), lastGp: l ? l.gp : 0 }, cats);
  });
  // projected team strength (used for previews and preseason power rankings): each team's top 10 (the starting lineup) by blended production, over projected games
  const proj = {};
  const byTeam = {};
  dynPlayers.filter(p => p.ros === 'Act' || p.ros === 'Res').forEach(p => { (byTeam[p.own] = byTeam[p.own] || []).push(p); });
  const prod = (p) => p.PTS + p.REB + p.AST + 2 * (p.ST + p.BLK) + p['3PTM'] - p.TO;
  Object.values(byTeam).flatMap(arr => arr.sort((a, b) => prod(b) - prod(a)).slice(0, 10)).forEach(p => {
    const t = proj[p.own] || (proj[p.own] = { n: 0, PTS: 0, REB: 0, AST: 0, ST: 0, BLK: 0, '3PTM': 0, TO: 0, fgw: 0, ftw: 0 });
    const g = p.gp || 60;
    t.n++; ['PTS', 'REB', 'AST', 'ST', 'BLK', '3PTM', 'TO'].forEach(k => t[k] += (p[k] || 0) * g);
    t.fgw += (p['FG%'] || 0) * p.PTS * g; t.ftw += (p['FT%'] || 0) * p.PTS * g;
  });
  Object.values(proj).forEach(t => { t['FG%'] = t.PTS ? t.fgw / t.PTS : null; t['FT%'] = t.PTS ? t.ftw / t.PTS : null; delete t.fgw; delete t.ftw; });
  const nameById = {}; perGame.forEach(p => { nameById[p.id] = p; });
  const pickData = await fxea('getDraftPicks?leagueId=' + LEAGUE).catch(() => null);
  let futurePicks = [];
  if (fxeaOk(pickData)) futurePicks = (pickData.futureDraftPicks || []).map(p => ({ year: p.year, round: p.round, owner: p.currentOwnerTeamId, orig: p.originalOwnerTeamId }));
  else for (const t of teams) {
    const r = await fx(LEAGUE, 'getTeamRosterInfo', { teamId: t.id });
    (((r.draftPicksData || {}).draftPicksPerYear) || []).forEach(y => (y.draftPickList || []).forEach(p => futurePicks.push({ year: y.year, round: p.round, owner: t.id, orig: p.origOwnerTeamId })));
  }
  let rookieDraft = null;
  try {
    const dr = await fxea('getDraftResults?leagueId=' + LEAGUE);
    if (!fxeaOk(dr)) { const prev = await previous(); rookieDraft = prev.dynasty ? prev.dynasty.draft : null; throw new Error('kept'); }
    if (dr && dr.draftPicks && dr.draftPicks.length) {
      let ids = null;
      const missing = dr.draftPicks.some(p => !nameById[p.playerId]);
      if (missing) ids = await fxea('getPlayerIds?sport=NBA');
      const flip = (s) => s && s.indexOf(', ') > 0 ? s.split(', ').reverse().join(' ') : s;
      rookieDraft = { year: dr.draftDate ? parseInt(dr.draftDate, 10) : null, picks: dr.draftPicks.filter(p => p.playerId).map(p => {
        const known = nameById[p.playerId] || {}; const alt = ids && ids[p.playerId] || {};
        return { pick: p.pick, round: p.round, team: p.teamId, id: p.playerId, n: known.name || flip(alt.name) || p.playerId, t: known.nba || alt.team || '' };
      }) };
    }
  } catch (e) { if (e.message !== 'kept') rookieDraft = null; }
  const dynasty = { lastSeason: lastCode, season: parseInt((settings.season && settings.season.displayYear) || '', 10) || new Date(now).getFullYear(), players: dynPlayers, picks: futurePicks, draft: rookieDraft };

  // ---------- awards inputs: rostered players' lines for every finished week, plus season-to-date ----------
  // Week rows: [id, owner, gp, FGM, FGA, FG%, 3PTM, FT%, PTS, REB, AST, ST, BLK, TO, fantraxScore, rookie]. FGM/FGA come
  // from the "Standard" table (per game, so times GP). Every rostered player is kept; the player cards use these as weekly logs.
  const meta = {};
  const keepMeta = (p) => { meta[p.id] = [p.name, p.nba, p.img]; };
  async function lines(code, extra) {
    const tot = await playerTable(LEAGUE, code, Object.assign({ maxResultsPerPage: '600' }, extra));
    let std = [];
    try {
      const d = await fx(LEAGUE, 'getPlayerStats', Object.assign({ statusOrTeamFilter: 'ALL_TAKEN', pageNumber: '1', maxResultsPerPage: '600', seasonOrProjection: code, scoringCategoryType: '1' }, extra));
      const hdr = d.tableHeader.cells.map(c => c.shortName);
      std = d.statsTable.map(p => { const v = {}; hdr.forEach((h, j) => { v[h] = p.cells[j] ? p.cells[j].content : null; }); return { id: p.scorer.scorerId, fgm: num(v.FGM), fga: num(v.FGA), rookie: !!p.scorer.rookie }; });
    } catch (e) { std = []; }
    const sById = {}; std.forEach(s => { sById[s.id] = s; });
    return tot.filter(p => p.gp && p.owner).map(p => {
      const s = sById[p.id] || {}; const g = p.gp || 0;
      return { p, row: [p.id, p.owner, g, s.fgm != null ? Math.round(s.fgm * g) : null, s.fga != null ? Math.round(s.fga * g) : null].concat(CATS.map(c => p.cats[c])).concat([p.score, s.rookie ? 1 : 0]) };
    });
  }
  function prune(list, nTop) {
    const keep = new Set();
    list.slice().sort((a, b) => (b.p.score || 0) - (a.p.score || 0)).slice(0, nTop).forEach(x => keep.add(x.p.id));
    list.filter(x => x.row[x.row.length - 1]).forEach(x => keep.add(x.p.id));
    list.slice().sort((a, b) => (b.row[4] || 0) - (a.row[4] || 0)).slice(0, 30).forEach(x => keep.add(x.p.id));
    return list.filter(x => keep.has(x.p.id)).map(x => { keepMeta(x.p); return x.row; });
  }
  const awardWeeks = {};
  const etDay = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  for (const n of completed) {
    const p = periods.find(x => x.n === n);
    try { awardWeeks[n] = prune(await lines('SEASON_' + seasonCode + '_BY_DATE', { timeframeTypeCode: 'BY_DATE', startDate: etDay(p.start), endDate: etDay(p.end) }), 1000); } catch (e) { /* skip a week that fails */ }
  }
  let awardSeason = [];
  if (lastCompleted > 0) {
    try {
      awardSeason = prune(await lines('SEASON_' + seasonCode + '_YEAR_TO_DATE', {}), 1000).map(r => {
        const l = last[r[0]]; return r.concat([l ? CATS.map(c => l.cats[c]) : null, l ? l.gp : 0]);
      });
    } catch (e) { awardSeason = []; }
  }
  const awards = { cols: ['id', 'owner', 'gp', 'FGM', 'FGA'].concat(CATS).concat(['score', 'rookie']), weeks: awardWeeks, season: awardSeason, meta };

  // ---------- player cards: every rostered player plus the best free agents ----------
  // c[id] = { n, t, pos, age, img, url, own, ros, inj, sc, s: season per game [GP, MIN, FGM, FGA, FTM, FTA, ...CATS],
  //           p: projection per game [GP, ...CATS], l: last season per game [GP, ...CATS] }
  const cards = {};
  async function stdTable(filter, code, extra) {
    const d = await fx(LEAGUE, 'getPlayerStats', Object.assign({ statusOrTeamFilter: filter, pageNumber: '1', maxResultsPerPage: filter === 'ALL_TAKEN' ? '600' : '150', seasonOrProjection: code, scoringCategoryType: '1' }, extra || {}));
    const hdr = d.tableHeader.cells.map(c => c.shortName);
    return d.statsTable.map(p => { const v = {}; hdr.forEach((h, j) => { if (!(h in v)) v[h] = p.cells[j] ? p.cells[j].content : null; }); return { p, v }; });
  }
  try {
    const projFA = await playerTable(LEAGUE, 'PROJECTION_0_' + seasonCode + '_EVENT_PROJECTED_WEEKLY', Object.assign({ statusOrTeamFilter: 'ALL_AVAILABLE', maxResultsPerPage: '150' }, PG));
    const projFAt = await playerTable(LEAGUE, 'PROJECTION_0_' + seasonCode + '_SEASON', { statusOrTeamFilter: 'ALL_AVAILABLE', maxResultsPerPage: '150' });
    const projGp = Object.assign({}, gpById); const faPg = {}; projFA.forEach(p => { faPg[p.id] = p; });
    projFAt.forEach(p => { const pg = faPg[p.id]; projGp[p.id] = p.gp != null && p.gp <= 82 ? p.gp : pg && pg.cats.PTS && p.cats.PTS ? Math.min(82, Math.round(p.cats.PTS / pg.cats.PTS)) : null; });
    const base = {}; perGame.concat(projFA).forEach(p => { base[p.id] = p; });
    const r1 = (x) => x == null ? null : Math.round(x * 1000) / 1000;
    Object.values(base).forEach(p => {
      const l = last[p.id];
      cards[p.id] = { n: p.name, t: p.nba, pos: p.pos, age: p.age, img: p.img, own: p.owner || null, ros: p.owner ? p.ros : 'FA', inj: p.inj[0] || null, sc: null,
        p: [projGp[p.id] || null].concat(CATS.map(c => r1(p.cats[c]))), l: l ? [l.gp].concat(CATS.map(c => r1(l.cats[c]))) : null, s: null };
    });
    const ytdCode = 'SEASON_' + seasonCode + '_YEAR_TO_DATE';
    const rows = (await stdTable('ALL_TAKEN', ytdCode, { timeframeTypeCode: 'YEAR_TO_DATE' })).concat(await stdTable('ALL_AVAILABLE', ytdCode, { timeframeTypeCode: 'YEAR_TO_DATE' }));
    rows.forEach(({ p, v }) => {
      const c = cards[p.scorer.scorerId]; if (!c) return;
      c.url = p.scorer.urlName || null; c.sc = num(v.Score);
      if (num(v.GP)) c.s = [num(v.GP), num(v.MIN), num(v.FGM), num(v.FGA), num(v.FTM), num(v.FTA)].concat(CATS.map(k => num(v[k])));
    });
  } catch (e) { /* cards are optional; the page falls back to what it has */ }

  const injuries = rostered.filter(p => p.inj.length && p.ros !== 'Min').map(p => ({ name: p.name, nba: p.nba, owner: p.owner, ros: p.ros, img: p.img, note: p.inj[0] }));

  // ---------- transactions (last 10 days) ----------
  async function tx(view) {
    const d = await fx(LEAGUE, 'getTransactionDetailsHistory', { view, maxResultsPerPage: '100' });
    return (d.table && d.table.rows) || [];
  }
  const cutoff = now - 10 * 864e5;
  const pd = (s) => Date.parse(s.replace(/,(?= \d{4})/, '').replace(/(\d)(AM|PM)$/, '$1 $2'));
  const trades = []; let cur = null;
  for (const r of await tx('TRADE')) {
    const cells = Object.fromEntries(r.cells.map(c => [c.key, c]));
    if (cells.date) { cur = { set: r.txSetId, date: cells.date.content, ts: pd(cells.date.content), moves: [] }; trades.push(cur); }
    const asset = r.draftPickDisplayParts ? (r.draftPickDisplayParts.year + ' ' + r.draftPickDisplayParts.roundInfo).replace(/<[^>]+>/g, '') : (r.scorer.name + ' (' + r.scorer.teamShortName + ')');
    cur.moves.push({ from: cells.from.teamId, to: cells.to.teamId, asset });
  }
  const moves = [];
  for (const r of await tx('CLAIM_DROP')) {
    const cells = Object.fromEntries(r.cells.map(c => [c.key, c]));
    const last = moves[moves.length - 1];
    const date = cells.date ? cells.date.content : (last && last.date);
    const team = cells.team ? cells.team.teamId : (last && last.team);
    moves.push({ team, date, ts: pd(date), type: r.transactionType, player: r.scorer.name + ' (' + r.scorer.teamShortName + ')' });
  }

  // ---------- history ----------
  const hist = await fx(LEAGUE, 'getLeagueHistory');
  const seasons = (hist.seasons || []).map(s => ({ year: s.year, champion: s.championTeamName, runnerUp: s.runnerUpTeamName, leagueId: s.leagueId }));
  let lastSeason = null;
  const prev = (hist.seasons || []).filter(s => s.leagueId && s.leagueId !== LEAGUE).sort((a, b) => b.year - a.year)[0];
  if (prev) {
    const ps = parseStandings(await fx(prev.leagueId, 'getStandings', { view: 'ALL' })).filter(t => t.caption === 'Standings');
    lastSeason = { year: prev.year, divisions: ((await fx(prev.leagueId, 'getStandings', { view: 'ALL' })).displayedLists.tabs || []).slice(0, 2).map(t => t.name), champion: prev.championTeamName, runnerUp: prev.runnerUpTeamName, standings: ps };
  }

  const data = {
    generatedAt: new Date(now).toISOString(), league: { id: LEAGUE, name: info.leagueName || settings.leagueName, season: settings.season ? settings.season.displayYear : '' },
    phase, currentPeriod: current, lastCompleted, lastRegular, numPlayoffTeams: info.playoffs ? info.playoffs.numPlayoffTeams : null,
    cats: CATS, dynasty, awards, cards, teams, divisions: ((standingsRaw.displayedLists || {}).tabs || []).slice(0, 2).map(t => t.name), standings, schedule, proj, players, injuries,
    transactions: { trades: trades.filter(t => t.ts >= cutoff), moves: moves.filter(m => m.ts >= cutoff && m.type !== 'Lineup Change') },
    history: { seasons, lastSeason }, notes: null
  };
  window.__edb = data;
  window.__edbJson = JSON.stringify(data);
  return { ok: true, phase, current, lastCompleted, bytes: window.__edbJson.length };
})()
