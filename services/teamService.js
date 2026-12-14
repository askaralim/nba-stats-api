/**
 * Team Service (ESPN API)
 * Fetches team data and statistics from ESPN API endpoints
 */

const snapshots = require('./nbaSnapshots');
const dateFormatter = require('../utils/dateFormatter');
const { getTeamNameZhCn, getTeamCityZhCn } = require('../utils/teamTranslations');
const { formatPlayerNameForDisplay } = require('../utils/playerName');
const { fetchWithRetry } = require('../utils/retry');
const logger = require('../utils/logger');
const { NotFoundError } = require('../middleware/errorHandler');
const teamRepository = require('../repositories/teamRepository');

/** DB-backed cache TTL for team basics (matches ESPN read-through slice). */
const TEAM_DB_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const ESPN_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9'
};

const ESPN_RETRY_OPTIONS = {
  maxRetries: 2,
  initialDelay: 800,
  maxDelay: 4000
};

class TeamService {
  constructor() {
    this.baseUrl = 'https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba/teams';
    this.cache = new Map();
    this.cacheTimeout = 300000; // 5 minutes cache
    
    // All 30 NBA team abbreviations
    this.allTeamAbbreviations = [
      'atl', 'bos', 'bkn', 'cha', 'chi', 'cle', 'dal', 'den', 'det', 'gs',
      'hou', 'ind', 'lac', 'lal', 'mem', 'mia', 'mil', 'min', 'no', 'ny',
      'okc', 'orl', 'phi', 'phx', 'por', 'sac', 'sa', 'tor', 'utah', 'was'
    ];
  }

  /**
   * Fetch JSON from ESPN with retry-on-5xx, timeout, and standard headers.
   * @param {string} url - Fully formed ESPN URL
   * @returns {Promise<Object>} Parsed JSON body
   */
  async fetchEspnJson(url) {
    const response = await fetchWithRetry(
      url,
      { headers: ESPN_FETCH_HEADERS, timeout: 30000 },
      ESPN_RETRY_OPTIONS
    );
    if (!response.ok) {
      throw new Error(`ESPN API error: ${response.status} ${response.statusText}`);
    }
    return response.json();
  }

  /**
   * Fetch all NBA teams (basic info)
   * Uses ESPN API: /apis/site/v2/sports/basketball/nba/teams
   * @returns {Promise<Array>} Array of team objects with id, abbreviation, name, displayName, logo, etc.
   */
  /**
   * When Postgres has one row per NBA team and all rows are within TTL, serve list without ESPN.
   * @returns {Promise<object[]|null>}
   */
  async tryGetAllTeamsFromDb() {
    const rows = await teamRepository.listAll();
    if (rows.length < 30) return null;

    const now = Date.now();
    for (const row of rows) {
      const age = now - new Date(row.fetched_at).getTime();
      if (!snapshots.enabled('teams') && age >= TEAM_DB_CACHE_TTL_MS) return null;
    }

    const mapped = rows.map((row) => this.mapDbRowToListTeam(row));
    mapped.sort((a, b) =>
      String(a.abbreviation || '').localeCompare(String(b.abbreviation || ''))
    );
    return mapped;
  }

  /**
   * Persist list shape to DB (warm cache for Swish without calling /by-id).
   * @param {object[]} teamList — items like getAllTeams() returns
   */
  async persistTeamListToDb(teamList) {
    for (const t of teamList) {
      try {
        await teamRepository.upsertTeam({
          espn_team_id: String(t.id),
          abbreviation: t.abbreviation,
          slug: t.slug ?? null,
          name: t.name,
          city: t.city ?? null,
          logo_url: t.logo ?? null,
        });
      } catch (err) {
        logger.warn(
          { component: 'teamService', task: 'persistTeamList', teamId: t.id, errorMessage: err.message },
          'teams upsert skipped'
        );
      }
    }
  }

  /** Map raw ESPN `team` node to teams-table upsert payload */
  normalizeRawTeamForDb(t) {
    if (!t?.id || !t.abbreviation) return null;
    const displayName = t.displayName || `${t.location || ''} ${t.name || ''}`.trim();
    const parts = displayName.split(/\s+/).filter(Boolean);
    const city = parts.length > 1 ? parts.slice(0, -1).join(' ') : (t.location || '');
    const name = parts.length ? parts[parts.length - 1] : displayName;
    return {
      espn_team_id: String(t.id),
      abbreviation: String(t.abbreviation),
      slug: t.slug ?? null,
      name,
      city: city || null,
      logo_url: t.logos?.[0]?.href ?? null,
    };
  }

  async getAllTeams() {
    const cacheKey = 'all_teams_list';
    const cached = this.cache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    const fromDb = await this.tryGetAllTeamsFromDb();
    if (fromDb) {
      this.cache.set(cacheKey, { data: fromDb, timestamp: Date.now() });
      return fromDb;
    }

    try {
      if (snapshots.enabled('teams')) throw snapshots.pending();
      const url = `${this.baseUrl}?region=us&lang=en`;
      const data = await this.fetchEspnJson(url);
      const teams = data.sports?.[0]?.leagues?.[0]?.teams ?? [];
      const result = teams
        .map((item) => {
          const t = item.team || item;
          const displayName = t.displayName || `${t.location || ''} ${t.name || ''}`.trim();
          const parts = displayName.split(' ');
          const city = parts.slice(0, -1).join(' ') || t.location || '';
          const name = parts[parts.length - 1] || displayName;
          return {
            id: t.id,
            abbreviation: t.abbreviation || t.slug?.split('-').pop()?.toUpperCase(),
            slug: t.slug,
            name,
            displayName,
            city,
            nameZhCN: getTeamNameZhCn(name),
            cityZhCN: getTeamCityZhCn(city),
            logo: t.logos?.[0]?.href || null
          };
        })
        .filter((t) => t.id && t.abbreviation);

      await this.persistTeamListToDb(result);

      this.cache.set(cacheKey, { data: result, timestamp: Date.now() });
      return result;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'allTeams', err: error }, 'Error fetching all teams');
      throw error;
    }
  }

  /**
   * Map a `teams` table row to the same shape as items from getAllTeams().
   * @param {import('pg').QueryResultRow} row
   * @returns {object}
   */
  mapDbRowToListTeam(row) {
    return {
      id: row.espn_team_id,
      abbreviation: row.abbreviation,
      slug: row.slug,
      name: row.name,
      displayName: row.city ? `${row.city} ${row.name}` : row.name,
      city: row.city || '',
      nameZhCN: getTeamNameZhCn(row.name),
      cityZhCN: getTeamCityZhCn(row.city || ''),
      logo: row.logo_url,
    };
  }

  /**
   * Read-through cache: team list row by ESPN team id (string or number).
   * Uses Postgres `teams` when configured and row is fresh; else fetches ESPN list and upserts.
   * @param {string|number} espnTeamId
   * @returns {Promise<object>} Same shape as getAllTeams() item
   */
  async getTeamBasicByEspnId(espnTeamId) {
    const idStr = String(espnTeamId);
    const row = await teamRepository.getByEspnTeamId(idStr);
    if (row) {
      const age = Date.now() - new Date(row.fetched_at).getTime();
      if (snapshots.enabled('teams') || age < TEAM_DB_CACHE_TTL_MS) {
        return this.mapDbRowToListTeam(row);
      }
    }

    const teams = await this.getAllTeams();
    const match = teams.find((t) => String(t.id) === idStr);
    if (!match) {
      throw new NotFoundError(`NBA team (${idStr})`);
    }

    await teamRepository.upsertTeam({
      espn_team_id: idStr,
      abbreviation: match.abbreviation,
      slug: match.slug ?? null,
      name: match.name,
      city: match.city ?? null,
      logo_url: match.logo ?? null,
    });

    return match;
  }

  /**
   * Fetch team roster (basic player info)
   * Uses ESPN API: /apis/site/v2/sports/basketball/nba/teams/{team}/roster
   * @param {string} teamAbbreviation - Team abbreviation/slug (e.g., 'gs', 'lal')
   * @returns {Promise<Object>} { team, roster: [{ id, name, position, jersey, headshot }] }
   */
  async getTeamRoster(teamAbbreviation) {
    if (snapshots.enabled('teams')) return snapshots.read('roster', snapshots.teamId(teamAbbreviation));
    const cacheKey = `team_roster_${teamAbbreviation}`;
    const cached = this.cache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const slug = teamAbbreviation.toLowerCase();
      const url = `${this.baseUrl}/${slug}/roster?region=us&lang=en`;
      const data = await this.fetchEspnJson(url);
      const athletes = data.athletes || [];
      const teamInfo = data.team || {};

      const roster = athletes.map((a) => ({
        id: a.id,
        name: formatPlayerNameForDisplay(a.fullName || a.displayName || a.shortName || 'Unknown'),
        position: a.position?.abbreviation || a.position?.name || null,
        jersey: a.jersey ? String(a.jersey) : null,
        headshot: a.headshot?.href || null
      }));

      const result = {
        team: {
          id: teamInfo.id,
          abbreviation: teamInfo.abbreviation,
          displayName: teamInfo.displayName || null
        },
        roster
      };

      this.cache.set(cacheKey, { data: result, timestamp: Date.now() });
      return result;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'roster', teamAbbreviation, err: error }, 'Error fetching roster');
      throw error;
    }
  }

  /**
   * Fetch team information
   * @param {string} teamAbbreviation - Team abbreviation (e.g., 'bos', 'lal')
   * @returns {Promise<Object>} Team information
   */
  async getTeamInfo(teamAbbreviation) {
    if (snapshots.enabled('teams')) return snapshots.read('team', snapshots.teamId(teamAbbreviation));
    const cacheKey = `team_info_${teamAbbreviation}`;
    const cached = this.cache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const url = `${this.baseUrl}/${teamAbbreviation.toLowerCase()}?region=us&lang=en`;
      const data = await this.fetchEspnJson(url);

      this.cache.set(cacheKey, {
        data: data.team,
        timestamp: Date.now()
      });

      const normalized = this.normalizeRawTeamForDb(data.team);
      if (normalized) {
        try {
          await teamRepository.upsertTeam(normalized);
        } catch (err) {
          logger.warn(
            { component: 'teamService', task: 'info', teamAbbreviation, errorMessage: err.message },
            'teams upsert after getTeamInfo failed'
          );
        }
      }

      return data.team;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'info', teamAbbreviation, err: error }, 'Error fetching team info');
      throw error;
    }
  }

  /**
   * Fetch team statistics and player statistics
   * @param {string} teamAbbreviation - Team abbreviation (e.g., 'bos', 'lal')
   * @returns {Promise<Object>} Team statistics with players
   */
  async getTeamStatistics(teamAbbreviation) {
    if (snapshots.enabled('teams')) return snapshots.read('statistics', snapshots.teamId(teamAbbreviation));
    const cacheKey = `team_stats_${teamAbbreviation.toLowerCase()}`;
    const cached = this.cache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const url = `${this.baseUrl}/${teamAbbreviation.toLowerCase()}/athletes/statistics?region=us&lang=en&contentorigin=espn`;
      const data = await this.fetchEspnJson(url);

      this.cache.set(cacheKey, {
        data,
        timestamp: Date.now()
      });

      return data;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'statistics', teamAbbreviation, err: error }, 'Error fetching team statistics');
      throw error;
    }
  }

  /**
   * Fetch team schedule (raw ESPN data)
   * @param {string} teamAbbreviation - Team abbreviation (e.g., 'bos', 'lal')
   * @param {number} seasonType - Season type (2 = regular season, 3 = playoffs)
   * @returns {Promise<Object>} Raw ESPN schedule data
   */
  async getTeamScheduleRaw(teamAbbreviation, seasonType = 2) {
    if (snapshots.enabled('teams')) return snapshots.read('schedule', snapshots.teamId(teamAbbreviation) + ':' + seasonType);
    const cacheKey = `team_schedule_raw_${teamAbbreviation}_${seasonType}`;
    const cached = this.cache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const url = `${this.baseUrl}/${teamAbbreviation.toLowerCase()}/schedule?region=us&lang=en&seasontype=${seasonType}`;
      const data = await this.fetchEspnJson(url);

      this.cache.set(cacheKey, {
        data,
        timestamp: Date.now()
      });

      return data;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'scheduleRaw', teamAbbreviation, err: error }, 'Error fetching team schedule');
      throw error;
    }
  }

  /**
   * Transform team schedule to minimal format for frontend
   * Returns only what's needed: gameId, date, status, teams, scores
   * @param {string} teamAbbreviation - Team abbreviation (e.g., 'bos', 'lal')
   * @param {number} seasonType - Season type (2 = regular season, 3 = playoffs)
   * @returns {Promise<Array>} Transformed schedule events array
   */
  async getTeamSchedule(teamAbbreviation, seasonType = 2) {
    const cacheKey = `team_schedule_${teamAbbreviation}_${seasonType}`;
    const cached = this.cache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const scheduleData = await this.getTeamScheduleRaw(teamAbbreviation, seasonType);
      const events = scheduleData.events || [];

      // Transform events to minimal format
      const transformedEvents = events.map(event => {
        const competition = event.competitions?.[0];
        if (!competition) return null;

        const status = competition.status?.type || {};
        const homeTeam = competition.competitors?.find(t => t?.homeAway === 'home');
        const awayTeam = competition.competitors?.find(t => t?.homeAway === 'away');

        // Extract score value
        const getScoreValue = (scoreObj) => {
          if (scoreObj === null || scoreObj === undefined) return null;
          if (typeof scoreObj === 'number') return scoreObj;
          if (typeof scoreObj === 'string') {
            const parsed = parseInt(scoreObj, 10);
            return isNaN(parsed) ? null : parsed;
          }
          if (typeof scoreObj === 'object') {
            const value = scoreObj.displayValue || scoreObj.value;
            if (value === null || value === undefined) return null;
            const parsed = parseInt(value, 10);
            return isNaN(parsed) ? null : parsed;
          }
          return null;
        };

        return {
          id: event.id,
          date: event.date,
          dateFormatted: event.date 
            ? dateFormatter.formatScheduleDate(event.date, { locale: 'zh-CN', timezone: 'Asia/Shanghai' })
            : null,
          competitions: [{
            status: {
              type: {
                completed: status.completed === true,
                description: status.description || status.name || (status.completed ? 'Final' : 'Scheduled')
              }
            },
            competitors: [
              awayTeam ? {
                homeAway: 'away',
                team: {
                  id: awayTeam.team?.id || '',
                  abbreviation: awayTeam.team?.abbreviation || ''
                },
                score: getScoreValue(awayTeam.score)
              } : null,
              homeTeam ? {
                homeAway: 'home',
                team: {
                  id: homeTeam.team?.id || '',
                  abbreviation: homeTeam.team?.abbreviation || ''
                },
                score: getScoreValue(homeTeam.score)
              } : null
            ].filter(Boolean)
          }]
        };
      }).filter(Boolean); // Remove null entries

      // Cache the transformed result
      this.cache.set(cacheKey, {
        data: transformedEvents,
        timestamp: Date.now()
      });

      return transformedEvents;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'scheduleTransform', teamAbbreviation, err: error }, 'Error transforming team schedule');
      throw error;
    }
  }

  /**
   * Extract and transform team leaders from statistics
   * Returns only what frontend needs: offense and defense leaders
   * @param {string} teamAbbreviation - Team abbreviation (e.g., 'bos', 'lal')
   * @returns {Promise<Object>} Transformed team leaders data
   */
  async getTeamLeaders(teamAbbreviation) {
    const cacheKey = `team_leaders_${teamAbbreviation}`;
    const cached = this.cache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const statsData = await this.getTeamStatistics(teamAbbreviation);
      const results = statsData.results || [];
      
      const leaders = {
        offense: {
          points: null,
          assists: null,
          fieldGoalPct: null
        },
        defense: {
          rebounds: null,
          steals: null,
          blocks: null
        }
      };

      // Extract all players with their stats from results
      const players = [];
      results.forEach(category => {
        if (!category?.leaders || !Array.isArray(category.leaders)) {
          return;
        }

        category.leaders.forEach(leader => {
          if (!leader?.athlete) return;

          const athlete = leader.athlete;
          const playerId = athlete.id;
          
          // Check if we already have this player
          let player = players.find(p => p.id === playerId);
          if (!player) {
            player = {
              id: playerId,
              name: formatPlayerNameForDisplay(athlete.fullName || athlete.displayName || athlete.shortName || 'Unknown'),
              position: athlete.position?.abbreviation || athlete.position?.name || '-',
              jersey: athlete.jersey ? String(athlete.jersey) : '',
              headshot: athlete.headshot?.href || null,
              stats: {}
            };
            players.push(player);
          }

          // Extract stats from leader.statistics
          if (Array.isArray(leader.statistics)) {
            leader.statistics.forEach(statCategory => {
              if (Array.isArray(statCategory?.stats)) {
                statCategory.stats.forEach(stat => {
                  if (stat?.name) {
                    const value = stat.displayValue || stat.value;
                    player.stats[stat.name] = typeof value === 'object'
                      ? (value.displayValue || value.value || '-')
                      : (value || '-');
                  }
                });
              }
            });
          }
        });
      });

      // Helper to get stat value as number for sorting
      const getStatValue = (statName, player) => {
        const value = player.stats[statName];
        if (value === undefined || value === '-' || value === null) return -Infinity;
        const num = parseFloat(value);
        return isNaN(num) ? -Infinity : num;
      };

      // Find leaders for each stat
      if (players.length > 0) {
        // Points leader
        const pointsLeader = [...players].sort((a, b) => getStatValue('avgPoints', b) - getStatValue('avgPoints', a))[0];
        if (pointsLeader && getStatValue('avgPoints', pointsLeader) > -Infinity) {
          leaders.offense.points = {
            id: pointsLeader.id,
            name: pointsLeader.name,
            position: pointsLeader.position,
            jersey: pointsLeader.jersey,
            headshot: pointsLeader.headshot,
            mainStat: pointsLeader.stats.avgPoints || '-',
            additionalStats: pointsLeader.stats
          };
        }

        // Assists leader
        const assistsLeader = [...players].sort((a, b) => getStatValue('avgAssists', b) - getStatValue('avgAssists', a))[0];
        if (assistsLeader && getStatValue('avgAssists', assistsLeader) > -Infinity) {
          leaders.offense.assists = {
            id: assistsLeader.id,
            name: assistsLeader.name,
            position: assistsLeader.position,
            jersey: assistsLeader.jersey,
            headshot: assistsLeader.headshot,
            mainStat: assistsLeader.stats.avgAssists || '-',
            additionalStats: assistsLeader.stats
          };
        }

        // Field Goal % leader
        const fgPctLeader = [...players].sort((a, b) => getStatValue('fieldGoalPct', b) - getStatValue('fieldGoalPct', a))[0];
        if (fgPctLeader && getStatValue('fieldGoalPct', fgPctLeader) > -Infinity) {
          leaders.offense.fieldGoalPct = {
            id: fgPctLeader.id,
            name: fgPctLeader.name,
            position: fgPctLeader.position,
            jersey: fgPctLeader.jersey,
            headshot: fgPctLeader.headshot,
            mainStat: fgPctLeader.stats.fieldGoalPct || '-',
            additionalStats: fgPctLeader.stats
          };
        }

        // Rebounds leader
        const reboundsLeader = [...players].sort((a, b) => getStatValue('avgRebounds', b) - getStatValue('avgRebounds', a))[0];
        if (reboundsLeader && getStatValue('avgRebounds', reboundsLeader) > -Infinity) {
          leaders.defense.rebounds = {
            id: reboundsLeader.id,
            name: reboundsLeader.name,
            position: reboundsLeader.position,
            jersey: reboundsLeader.jersey,
            headshot: reboundsLeader.headshot,
            mainStat: reboundsLeader.stats.avgRebounds || '-',
            additionalStats: reboundsLeader.stats
          };
        }

        // Steals leader
        const stealsLeader = [...players].sort((a, b) => getStatValue('avgSteals', b) - getStatValue('avgSteals', a))[0];
        if (stealsLeader && getStatValue('avgSteals', stealsLeader) > -Infinity) {
          leaders.defense.steals = {
            id: stealsLeader.id,
            name: stealsLeader.name,
            position: stealsLeader.position,
            jersey: stealsLeader.jersey,
            headshot: stealsLeader.headshot,
            mainStat: stealsLeader.stats.avgSteals || '-',
            additionalStats: stealsLeader.stats
          };
        }

        // Blocks leader
        const blocksLeader = [...players].sort((a, b) => getStatValue('avgBlocks', b) - getStatValue('avgBlocks', a))[0];
        if (blocksLeader && getStatValue('avgBlocks', blocksLeader) > -Infinity) {
          leaders.defense.blocks = {
            id: blocksLeader.id,
            name: blocksLeader.name,
            position: blocksLeader.position,
            jersey: blocksLeader.jersey,
            headshot: blocksLeader.headshot,
            mainStat: blocksLeader.stats.avgBlocks || '-',
            additionalStats: blocksLeader.stats
          };
        }
      }

      // Cache the transformed result
      this.cache.set(cacheKey, {
        data: leaders,
        timestamp: Date.now()
      });

      return leaders;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'leaders', teamAbbreviation, err: error }, 'Error extracting team leaders');
      throw error;
    }
  }

  /**
   * Extract and transform recent games from schedule
   * Returns only what frontend needs: last 5 completed games and next 3 upcoming games
   * @param {string} teamAbbreviation - Team abbreviation (e.g., 'bos', 'lal')
   * @param {string} teamId - Team ID for determining win/loss
   * @param {number} seasonType - Season type (2 = regular season, 3 = playoffs)
   * @returns {Promise<Object>} Transformed recent games data
   */
  async getRecentGames(teamAbbreviation, teamId, seasonType = 2) {
    const cacheKey = `team_recent_games_${teamAbbreviation}_${seasonType}`;
    const cached = this.cache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const scheduleData = await this.getTeamScheduleRaw(teamAbbreviation, seasonType);
      const events = scheduleData.events || [];

      // Helper to extract score value
      const getScoreValue = (scoreObj) => {
        if (!scoreObj) return '0';
        if (typeof scoreObj === 'string' || typeof scoreObj === 'number') {
          return String(scoreObj);
        }
        if (typeof scoreObj === 'object') {
          return String(scoreObj.displayValue || scoreObj.value || '0');
        }
        return '0';
      };

      // Get last 5 completed games
      const completedGames = events
        .filter(event => event?.competitions?.[0]?.status?.type?.completed === true)
        .sort((a, b) => new Date(b.date) - new Date(a.date))
        .slice(0, 5)
        .map(event => {
          const competition = event.competitions?.[0];
          const teams = competition?.competitors || [];
          const homeTeam = teams.find(t => t?.homeAway === 'home');
          const awayTeam = teams.find(t => t?.homeAway === 'away');
          
          const homeScore = getScoreValue(homeTeam?.score);
          const awayScore = getScoreValue(awayTeam?.score);
          const teamScore = teams.find(t => t?.team?.id === teamId)?.score;
          const opponentScore = teams.find(t => t?.team?.id !== teamId)?.score;
          const teamScoreValue = getScoreValue(teamScore);
          const opponentScoreValue = getScoreValue(opponentScore);
          const won = teamScoreValue && opponentScoreValue ? parseInt(teamScoreValue) > parseInt(opponentScoreValue) : null;

          // Extract team name and city for home team
          const homeDisplayName = homeTeam?.team?.displayName || homeTeam?.team?.name || 'Unknown';
          const homeParts = homeDisplayName.split(' ');
          const homeCity = homeParts.slice(0, -1).join(' ') || '';
          const homeName = homeParts[homeParts.length - 1] || homeDisplayName;

          // Extract team name and city for away team
          const awayDisplayName = awayTeam?.team?.displayName || awayTeam?.team?.name || 'Unknown';
          const awayParts = awayDisplayName.split(' ');
          const awayCity = awayParts.slice(0, -1).join(' ') || '';
          const awayName = awayParts[awayParts.length - 1] || awayDisplayName;

          return {
            id: event.id,
            date: event.date,
            dateFormatted: event.date 
              ? dateFormatter.formatScheduleDate(event.date, { locale: 'zh-CN', timezone: 'Asia/Shanghai' })
              : null,
            homeTeam: {
              name: homeName,
              nameZhCN: getTeamNameZhCn(homeName),
              city: homeCity,
              cityZhCN: getTeamCityZhCn(homeCity),
              abbreviation: homeTeam?.team?.abbreviation || '',
              score: homeScore
            },
            awayTeam: {
              name: awayName,
              nameZhCN: getTeamNameZhCn(awayName),
              city: awayCity,
              cityZhCN: getTeamCityZhCn(awayCity),
              abbreviation: awayTeam?.team?.abbreviation || '',
              score: awayScore
            },
            won,
            status: competition?.status?.type?.description || 'Completed'
          };
        });

      // Get next 3 upcoming games
      const upcomingGames = events
        .filter(event => {
          const status = event?.competitions?.[0]?.status?.type;
          return status && !status.completed && status.id !== '3'; // Not completed and not postponed
        })
        .sort((a, b) => new Date(a.date) - new Date(b.date))
        .slice(0, 3)
        .map(event => {
          const competition = event.competitions?.[0];
          const teams = competition?.competitors || [];
          const homeTeam = teams.find(t => t?.homeAway === 'home');
          const awayTeam = teams.find(t => t?.homeAway === 'away');

          // Extract team name and city for home team
          const homeDisplayName = homeTeam?.team?.displayName || homeTeam?.team?.name || 'Unknown';
          const homeParts = homeDisplayName.split(' ');
          const homeCity = homeParts.slice(0, -1).join(' ') || '';
          const homeName = homeParts[homeParts.length - 1] || homeDisplayName;

          // Extract team name and city for away team
          const awayDisplayName = awayTeam?.team?.displayName || awayTeam?.team?.name || 'Unknown';
          const awayParts = awayDisplayName.split(' ');
          const awayCity = awayParts.slice(0, -1).join(' ') || '';
          const awayName = awayParts[awayParts.length - 1] || awayDisplayName;

          return {
            id: event.id,
            date: event.date,
            dateFormatted: event.date 
              ? dateFormatter.formatScheduleDate(event.date, { locale: 'zh-CN', timezone: 'Asia/Shanghai' })
              : null,
            homeTeam: {
              name: homeName,
              nameZhCN: getTeamNameZhCn(homeName),
              city: homeCity,
              cityZhCN: getTeamCityZhCn(homeCity),
              abbreviation: homeTeam?.team?.abbreviation || ''
            },
            awayTeam: {
              name: awayName,
              nameZhCN: getTeamNameZhCn(awayName),
              city: awayCity,
              cityZhCN: getTeamCityZhCn(awayCity),
              abbreviation: awayTeam?.team?.abbreviation || ''
            },
            status: competition?.status?.type?.description || 'Scheduled'
          };
        });

      const result = {
        last5Games: completedGames,
        next3Games: upcomingGames
      };

      // Cache the transformed result
      this.cache.set(cacheKey, {
        data: result,
        timestamp: Date.now()
      });

      return result;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'recentGames', teamAbbreviation, err: error }, 'Error extracting recent games');
      throw error;
    }
  }

  // A team overview should never wait for all 30 teams. Cold ranks are nullable.
  getCachedStatRankings() {
    const cached = this.cache.get('all_teams_stat_rankings');
    const age = cached ? Date.now() - cached.timestamp : Infinity;
    if (age >= this.cacheTimeout * 2 && !this.rankingsRefresh) {
      this.rankingsRefresh = this.getAllTeamsStatRankings()
        .catch(() => null) // The refresh logs the upstream failure.
        .finally(() => { this.rankingsRefresh = null; });
    }
    return age < 30 * 60 * 1000 ? cached.data : null;
  }

  /**
   * Fetch all teams' statistics and calculate league-wide rankings
   * @param {boolean} forceRefresh - If true, bypass cache and fetch fresh data
   * @returns {Promise<Object>} Rankings object with stat names as keys and arrays of {teamId, value, rank} as values
   */
  async getAllTeamsStatRankings(forceRefresh = false) {
    const cacheKey = 'all_teams_stat_rankings';
    const cached = this.cache.get(cacheKey);
    
    if (cached && !forceRefresh && Date.now() - cached.timestamp < this.cacheTimeout * 2) {
      return cached.data; // Cache rankings for 10 minutes (2x normal cache)
    }

    try {
      logger.info({ component: 'teamService', task: 'statRankings' }, 'Calculating league-wide stat rankings');
      
      // Fetch statistics for all teams in parallel (with concurrency limit)
      const batchSize = 5; // Smaller batch for stats (more data)
      const allTeamStats = new Map(); // teamAbbr -> stats object
      
      for (let i = 0; i < this.allTeamAbbreviations.length; i += batchSize) {
        const batch = this.allTeamAbbreviations.slice(i, i + batchSize);
        
        await Promise.allSettled(
          batch.map(async (abbr) => {
            try {
              const stats = await this.getTeamStatistics(abbr);
              const teamTotals = {};
              
              if (stats.teamTotals && Array.isArray(stats.teamTotals)) {
                stats.teamTotals.forEach(category => {
                  if (Array.isArray(category.stats)) {
                    category.stats.forEach(stat => {
                      // Extract numeric value for ranking
                      const value = stat.value !== null && stat.value !== undefined 
                        ? parseFloat(stat.value) 
                        : null;
                      teamTotals[stat.name] = {
                        displayValue: stat.displayValue || stat.value || '-',
                        value: value
                      };
                    });
                  }
                });
              }
              
              allTeamStats.set(abbr, teamTotals);
            } catch (error) {
              logger.error({ component: 'teamService', task: 'statRankings', teamAbbreviation: abbr, errorMessage: error.message }, 'Failed to fetch stats');
            }
          })
        );
        
        // Small delay between batches
        if (!snapshots.enabled('teams') && i + batchSize < this.allTeamAbbreviations.length) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }

      if (allTeamStats.size !== this.allTeamAbbreviations.length) {
        throw new Error('Incomplete team statistics');
      }
      // Calculate rankings for each stat
      const rankings = {};
      
      // Stat names to rank (matching frontend display)
      const statNames = [
        'avgPoints', 'avgRebounds', 'avgAssists', 'avgSteals', 'avgBlocks',
        'fieldGoalPct', 'threePointPct', 'freeThrowPct', 'avgTurnovers'
      ];
      
      statNames.forEach(statName => {
        const teamsWithStat = [];
        
        // Collect all teams with this stat
        allTeamStats.forEach((stats, abbr) => {
          const stat = stats[statName];
          if (stat && stat.value !== null && !isNaN(stat.value)) {
            teamsWithStat.push({
              teamAbbr: abbr,
              value: stat.value
            });
          }
        });
        
        // Sort by value (descending for most stats, ascending for turnovers)
        const isAscending = statName === 'avgTurnovers'; // Lower is better for turnovers
        teamsWithStat.sort((a, b) => {
          return isAscending ? a.value - b.value : b.value - a.value;
        });
        
        // Assign ranks (handle ties)
        const ranked = [];
        let currentRank = 1;
        for (let i = 0; i < teamsWithStat.length; i++) {
          if (i > 0 && teamsWithStat[i].value !== teamsWithStat[i - 1].value) {
            currentRank = i + 1;
          }
          ranked.push({
            teamAbbr: teamsWithStat[i].teamAbbr,
            value: teamsWithStat[i].value,
            rank: currentRank
          });
        }
        
        rankings[statName] = ranked;
      });

      // Cache the rankings
      this.cache.set(cacheKey, {
        data: rankings,
        timestamp: Date.now()
      });

      logger.info({ component: 'teamService', task: 'statRankings' }, 'Stat rankings calculated successfully');
      return rankings;
    } catch (error) {
      logger.error({ component: 'teamService', task: 'statRankings', err: error }, 'Error calculating stat rankings');
      throw error;
    }
  }

  /**
   * Get ranking for a specific team and stat
   * @param {string} teamAbbreviation - Team abbreviation
   * @param {string} statName - Stat name
   * @param {Object} rankings - Rankings object from getAllTeamsStatRankings
   * @returns {number|null} Rank (1-based) or null if not found
   */
  getTeamStatRank(teamAbbreviation, statName, rankings) {
    if (!rankings || !rankings[statName]) return null;
    
    const ranking = rankings[statName].find(r => r.teamAbbr === snapshots.teamId(teamAbbreviation));
    return ranking ? ranking.rank : null;
  }

  /**
   * Pre-fetch all team info for all 30 NBA teams
   * @param {boolean} forceRefresh - If true, bypass cache and fetch fresh data
   * @returns {Promise<Object>} Object with success count and errors
   */
  async prefetchAllTeamInfo(forceRefresh = false) {
    const results = {
      success: 0,
      failed: 0,
      errors: []
    };

    logger.info({ component: 'teamService', task: 'prefetchAllTeamInfo', count: this.allTeamAbbreviations.length }, 'Pre-fetching team info');

    // Fetch all teams in parallel (with concurrency limit to avoid overwhelming the API)
    const batchSize = 10; // Process 10 teams at a time
    for (let i = 0; i < this.allTeamAbbreviations.length; i += batchSize) {
      const batch = this.allTeamAbbreviations.slice(i, i + batchSize);
      
      await Promise.allSettled(
        batch.map(async (abbr) => {
          try {
            if (forceRefresh) {
              // Force refresh by clearing cache first
              const cacheKey = `team_info_${abbr}`;
              this.cache.delete(cacheKey);
            }
            await this.getTeamInfo(abbr);
            results.success++;
          } catch (error) {
            results.failed++;
            results.errors.push({ team: abbr, error: error.message });
            logger.error({ component: 'teamService', task: 'prefetchAllTeamInfo', teamAbbreviation: abbr, errorMessage: error.message }, 'Failed to fetch team info');
          }
        })
      );

      // Small delay between batches to be respectful to the API
      if (i + batchSize < this.allTeamAbbreviations.length) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }

    logger.info({ component: 'teamService', task: 'prefetchAllTeamInfo', succeeded: results.success, failed: results.failed }, 'Pre-fetch completed');
    if (results.errors.length > 0) {
      logger.error({ component: 'teamService', task: 'prefetchAllTeamInfo', errors: results.errors }, 'Pre-fetch errors');
    }

    return results;
  }
}

module.exports = new TeamService();

