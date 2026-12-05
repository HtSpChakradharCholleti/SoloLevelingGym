import { open } from '@op-engineering/op-sqlite';
import { storage } from '../store/storage';
import {
  markMigrationAttempted,
  markMigrationSucceeded,
  markMigrationFailed,
} from './migrationStatus';

const DB_NAME = 'sololevelinggym.db';
const STORAGE_KEY = '@solo_leveling_gym';
const BACKUP_KEY = '@solo_leveling_gym_backup';
const MIGRATION_FLAG_KEY = '@solo_leveling_gym_history_migrated_to_sql';

export { getMigrationStatus } from './migrationStatus';

export const db = open({
  name: DB_NAME,
});

export type StatMap = Record<string, number>;

export type PlayerProfileRecord = {
  playerName: string;
  level: number;
  xp: number;
  rank: string;
  stats: StatMap;
  totalWorkouts: number;
  currentStreak: number;
  bestStreak: number;
  lastWorkoutDate: string | null;
  lastQuestDate: string | null;
};

export type DailyQuestRecord = {
  id: string;
  date: string;
  text: string;
  stat: string;
  xpReward: number;
  exerciseId: string | null;
  completed: boolean;
  count?: number;
  isBonus?: boolean;
};

export type WorkoutHistoryRecord = {
  id: string;
  date: string;
  startTime: number;
  endTime: number | null;
  duration: number;
  xpEarned: number;
  statXPEarned: StatMap;
  exercises: unknown[];
};

export type WeightHistoryRecord = {
  date: string;
  weight: number;
  unit: string;
};

export type MeasurementHistoryRecord = {
  date: string;
  unit: string;
  bicep?: number;
  chest?: number;
  belly?: number;
};

export type LoadedRecords = {
  profile: PlayerProfileRecord | null;
  activeWorkout: Record<string, unknown> | null;
  dailyQuests: DailyQuestRecord[];
  workoutHistory: WorkoutHistoryRecord[];
  weightHistory: WeightHistoryRecord[];
  measurementsHistory: MeasurementHistoryRecord[];
};

function extractRows(result: { rows?: unknown }): Record<string, unknown>[] {
  const rows = result?.rows;
  if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  if (rows && typeof rows === 'object' && Array.isArray((rows as { _array?: unknown[] })._array)) {
    return (rows as { _array: Record<string, unknown>[] })._array;
  }
  return [];
}

async function ensureColumns(tableName: string, columns: { name: string; definition: string }[]): Promise<void> {
  const info = await db.execute(`PRAGMA table_info(${tableName});`);
  const existing = new Set(extractRows(info).map((r) => String(r.name)));
  // If table was just created and PRAGMA returned empty in mock, skip ALTERs.
  if (existing.size === 0) return;

  for (const col of columns) {
    if (!existing.has(col.name)) {
      await db.execute(`ALTER TABLE ${tableName} ADD COLUMN ${col.name} ${col.definition};`);
    }
  }
}

export async function migrateDatabase(): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS player_profile (
      id TEXT PRIMARY KEY NOT NULL,
      player_name TEXT NOT NULL DEFAULT 'Hunter',
      level INTEGER NOT NULL DEFAULT 1,
      xp INTEGER NOT NULL DEFAULT 0,
      rank TEXT NOT NULL DEFAULT 'E',
      stats_json TEXT NOT NULL,
      total_workouts INTEGER NOT NULL DEFAULT 0,
      current_streak INTEGER NOT NULL DEFAULT 0,
      best_streak INTEGER NOT NULL DEFAULT 0,
      last_workout_date TEXT,
      last_quest_date TEXT,
      active_workout_json TEXT
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS daily_quests (
      id TEXT PRIMARY KEY NOT NULL,
      date TEXT NOT NULL,
      text TEXT NOT NULL,
      stat TEXT NOT NULL,
      xp_reward INTEGER NOT NULL DEFAULT 0,
      exercise_id TEXT,
      completed INTEGER NOT NULL DEFAULT 0,
      count INTEGER,
      is_bonus INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS workout_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      date TEXT NOT NULL DEFAULT '',
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      xp_earned INTEGER NOT NULL DEFAULT 0,
      stat_xp_earned_json TEXT NOT NULL DEFAULT '{}',
      exercises_json TEXT NOT NULL
    );
  `);

  await ensureColumns('workout_sessions', [
    { name: 'date', definition: "TEXT NOT NULL DEFAULT ''" },
    { name: 'duration_ms', definition: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'xp_earned', definition: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'stat_xp_earned_json', definition: "TEXT NOT NULL DEFAULT '{}'" },
  ]);

  await db.execute(`
    CREATE INDEX IF NOT EXISTS idx_workout_sessions_started_at
    ON workout_sessions(started_at DESC);
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS weight_entries (
      date TEXT PRIMARY KEY NOT NULL,
      recorded_at INTEGER NOT NULL,
      weight REAL NOT NULL DEFAULT 0,
      unit TEXT NOT NULL DEFAULT 'kg',
      weight_kg REAL NOT NULL,
      notes TEXT
    );
  `);

  await ensureColumns('weight_entries', [
    { name: 'date', definition: "TEXT NOT NULL DEFAULT ''" },
    { name: 'weight', definition: 'REAL NOT NULL DEFAULT 0' },
    { name: 'unit', definition: "TEXT NOT NULL DEFAULT 'kg'" },
  ]);

  await db.execute(`
    CREATE INDEX IF NOT EXISTS idx_weight_entries_recorded_at
    ON weight_entries(recorded_at DESC);
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS measurement_entries (
      date TEXT PRIMARY KEY NOT NULL,
      unit TEXT NOT NULL DEFAULT 'cm',
      bicep REAL,
      chest REAL,
      belly REAL
    );
  `);
}

function parseISODateToTimestamp(dateString: string | undefined): number {
  if (!dateString) return Date.now();
  const parsed = Date.parse(dateString);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function toKg(weight: number, unit?: string): number {
  if (Number.isNaN(weight)) return 0;
  return unit === 'lbs' || unit === 'lb' ? weight * 0.45359237 : weight;
}

function hasLegacyDomainData(state: Record<string, unknown>): boolean {
  return (
    'playerName' in state ||
    'level' in state ||
    'xp' in state ||
    'stats' in state ||
    'workoutHistory' in state ||
    'weightHistory' in state ||
    'measurementsHistory' in state ||
    'dailyQuests' in state ||
    'activeWorkout' in state
  );
}

/**
 * One-time migration moving all player, quest, workout, weight, and measurement
 * records from MMKV into op-sqlite, leaving MMKV with configuration only.
 */
export async function migrateAllFromMMKV(): Promise<boolean> {
  const saved = storage.getString(STORAGE_KEY) || storage.getString(BACKUP_KEY);
  if (!saved) {
    if (!storage.getBoolean(MIGRATION_FLAG_KEY)) {
      markMigrationAttempted();
      markMigrationSucceeded(0, 0);
      storage.set(MIGRATION_FLAG_KEY, true);
    }
    return false;
  }

  let state: Record<string, unknown>;
  try {
    state = JSON.parse(saved);
  } catch (e) {
    console.warn('Failed to parse existing MMKV state for migration', e);
    markMigrationAttempted();
    markMigrationFailed(e);
    storage.set(MIGRATION_FLAG_KEY, true);
    return false;
  }

  const alreadyMigrated = storage.getBoolean(MIGRATION_FLAG_KEY);
  const containsDomainData = hasLegacyDomainData(state);

  if (alreadyMigrated && !containsDomainData) {
    return false;
  }

  markMigrationAttempted();

  const weightHistory = Array.isArray(state.weightHistory) ? state.weightHistory as Record<string, unknown>[] : [];
  const workoutHistory = Array.isArray(state.workoutHistory) ? state.workoutHistory as Record<string, unknown>[] : [];
  const measurementsHistory = Array.isArray(state.measurementsHistory) ? state.measurementsHistory as Record<string, unknown>[] : [];
  const dailyQuests = Array.isArray(state.dailyQuests) ? state.dailyQuests as DailyQuestRecord[] : [];

  await db.execute('BEGIN TRANSACTION');

  try {
    await savePlayerProfileInternal({
      playerName: typeof state.playerName === 'string' ? state.playerName : 'Hunter',
      level: typeof state.level === 'number' ? state.level : 1,
      xp: typeof state.xp === 'number' ? state.xp : 0,
      rank: typeof state.rank === 'string' ? state.rank : 'E',
      stats: (state.stats as StatMap) || { STR: 0, VIT: 0, AGI: 0, END: 0, INT: 0, PER: 0 },
      totalWorkouts: typeof state.totalWorkouts === 'number' ? state.totalWorkouts : 0,
      currentStreak: typeof state.currentStreak === 'number' ? state.currentStreak : 0,
      bestStreak: typeof state.bestStreak === 'number' ? state.bestStreak : 0,
      lastWorkoutDate: typeof state.lastWorkoutDate === 'string' ? state.lastWorkoutDate : null,
      lastQuestDate: typeof state.lastQuestDate === 'string' ? state.lastQuestDate : null,
    }, (state.activeWorkout as Record<string, unknown> | null) ?? null);

    await replaceDailyQuestsInternal(dailyQuests);

    for (const entry of weightHistory) {
      const date = String(entry.date || '');
      if (!date) continue;
      const weight = Number(entry.weight) || 0;
      const unit = typeof entry.unit === 'string' ? entry.unit : 'kg';
      await db.execute(
        `
          INSERT OR REPLACE INTO weight_entries (date, recorded_at, weight, unit, weight_kg, notes)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        [date, parseISODateToTimestamp(date), weight, unit, toKg(weight, unit), null],
      );
    }

    for (const entry of measurementsHistory) {
      const date = String(entry.date || '');
      if (!date) continue;
      await db.execute(
        `
          INSERT OR REPLACE INTO measurement_entries (date, unit, bicep, chest, belly)
          VALUES (?, ?, ?, ?, ?)
        `,
        [
          date,
          typeof entry.unit === 'string' ? entry.unit : 'cm',
          typeof entry.bicep === 'number' ? entry.bicep : null,
          typeof entry.chest === 'number' ? entry.chest : null,
          typeof entry.belly === 'number' ? entry.belly : null,
        ],
      );
    }

    for (const entry of workoutHistory) {
      const id = String(entry.id || `workout_${entry.startTime || Date.now()}`);
      const startedAt = typeof entry.startTime === 'number'
        ? entry.startTime
        : typeof entry.startedAt === 'number'
          ? entry.startedAt
          : parseISODateToTimestamp(entry.date as string | undefined);
      const completedAt = typeof entry.endTime === 'number'
        ? entry.endTime
        : typeof entry.completedAt === 'number'
          ? entry.completedAt
          : null;
      const durationMs = typeof entry.duration === 'number'
        ? entry.duration
        : typeof entry.durationSeconds === 'number'
          ? entry.durationSeconds * 1000
          : 0;
      const xpEarned = typeof entry.xpEarned === 'number'
        ? entry.xpEarned
        : typeof entry.totalXP === 'number'
          ? entry.totalXP
          : 0;
      const date = typeof entry.date === 'string'
        ? entry.date
        : new Date(startedAt).toISOString().split('T')[0];

      await db.execute(
        `
          INSERT OR REPLACE INTO workout_sessions
            (id, date, started_at, completed_at, duration_ms, xp_earned, stat_xp_earned_json, exercises_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          id,
          date,
          startedAt,
          completedAt,
          durationMs,
          xpEarned,
          JSON.stringify(entry.statXPEarned || {}),
          JSON.stringify(Array.isArray(entry.exercises) ? entry.exercises : []),
        ],
      );
    }

    await db.execute('COMMIT');

    // Strip domain data from MMKV so MMKV stores configuration only.
    const configOnly = {
      settings: state.settings || {
        animationsEnabled: true,
        bgmEnabled: true,
        hapticsEnabled: true,
        weightUnit: 'kg',
        notificationsEnabled: true,
        geofenceEnabled: true,
        shapeMode: 'rounded',
      },
      gymLocation: state.gymLocation ?? null,
      schemaVersion: 5,
    };
    const configJson = JSON.stringify(configOnly);
    storage.set(STORAGE_KEY, configJson);
    storage.set(BACKUP_KEY, configJson);

    markMigrationSucceeded(weightHistory.length, workoutHistory.length);
    storage.set(MIGRATION_FLAG_KEY, true);
    return true;
  } catch (e) {
    await db.execute('ROLLBACK').catch(() => {});
    markMigrationFailed(e);
    console.error('History migration failed', e);
    throw e;
  }
}

async function savePlayerProfileInternal(
  profile: PlayerProfileRecord,
  activeWorkout?: Record<string, unknown> | null,
): Promise<void> {
  const existing = await db.execute(
    'SELECT active_workout_json FROM player_profile WHERE id = ?',
    ['default'],
  );
  const rows = extractRows(existing);
  const resolvedActiveWorkoutJson = activeWorkout !== undefined
    ? (activeWorkout ? JSON.stringify(activeWorkout) : null)
    : (rows[0]?.active_workout_json as string | null ?? null);

  await db.execute(
    `
      INSERT OR REPLACE INTO player_profile
        (id, player_name, level, xp, rank, stats_json, total_workouts, current_streak, best_streak, last_workout_date, last_quest_date, active_workout_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      'default',
      profile.playerName,
      profile.level,
      profile.xp,
      profile.rank,
      JSON.stringify(profile.stats),
      profile.totalWorkouts,
      profile.currentStreak,
      profile.bestStreak,
      profile.lastWorkoutDate,
      profile.lastQuestDate,
      resolvedActiveWorkoutJson,
    ],
  );
}

async function replaceDailyQuestsInternal(quests: DailyQuestRecord[]): Promise<void> {
  await db.execute('DELETE FROM daily_quests');
  for (let i = 0; i < quests.length; i += 1) {
    const q = quests[i];
    await db.execute(
      `
        INSERT OR REPLACE INTO daily_quests
          (id, date, text, stat, xp_reward, exercise_id, completed, count, is_bonus, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        q.id,
        q.date,
        q.text,
        q.stat,
        q.xpReward,
        q.exerciseId ?? null,
        q.completed ? 1 : 0,
        q.count ?? null,
        q.isBonus ? 1 : 0,
        i,
      ],
    );
  }
}

export function savePlayerProfile(profile: PlayerProfileRecord): Promise<void> {
  return savePlayerProfileInternal(profile);
}

export async function saveActiveWorkout(activeWorkout: Record<string, unknown> | null): Promise<void> {
  const json = activeWorkout ? JSON.stringify(activeWorkout) : null;
  const res = await db.execute(
    'UPDATE player_profile SET active_workout_json = ? WHERE id = ?',
    [json, 'default'],
  );
  if (!res?.rowsAffected) {
    await savePlayerProfileInternal({
      playerName: 'Hunter',
      level: 1,
      xp: 0,
      rank: 'E',
      stats: { STR: 0, VIT: 0, AGI: 0, END: 0, INT: 0, PER: 0 },
      totalWorkouts: 0,
      currentStreak: 0,
      bestStreak: 0,
      lastWorkoutDate: null,
      lastQuestDate: null,
    }, activeWorkout);
  }
}

export async function replaceDailyQuests(quests: DailyQuestRecord[]): Promise<void> {
  await replaceDailyQuestsInternal(quests);
}

export async function updateDailyQuestsCompletion(quests: DailyQuestRecord[]): Promise<void> {
  for (const q of quests) {
    await db.execute(
      'UPDATE daily_quests SET completed = ? WHERE id = ?',
      [q.completed ? 1 : 0, q.id],
    );
  }
}

export function insertWorkoutSession(entry: WorkoutHistoryRecord): Promise<void> {
  return db.execute(
    `
      INSERT OR REPLACE INTO workout_sessions
        (id, date, started_at, completed_at, duration_ms, xp_earned, stat_xp_earned_json, exercises_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      entry.id,
      entry.date,
      entry.startTime,
      entry.endTime,
      entry.duration,
      entry.xpEarned,
      JSON.stringify(entry.statXPEarned || {}),
      JSON.stringify(Array.isArray(entry.exercises) ? entry.exercises : []),
    ],
  ).then(() => undefined);
}

export function upsertWeightEntry(entry: WeightHistoryRecord): Promise<void> {
  return db.execute(
    `
      INSERT OR REPLACE INTO weight_entries (date, recorded_at, weight, unit, weight_kg, notes)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    [
      entry.date,
      parseISODateToTimestamp(entry.date),
      entry.weight,
      entry.unit || 'kg',
      toKg(entry.weight, entry.unit),
      null,
    ],
  ).then(() => undefined);
}

export function upsertMeasurementEntry(entry: MeasurementHistoryRecord): Promise<void> {
  return db.execute(
    `
      INSERT OR REPLACE INTO measurement_entries (date, unit, bicep, chest, belly)
      VALUES (?, ?, ?, ?, ?)
    `,
    [
      entry.date,
      entry.unit || 'cm',
      entry.bicep ?? null,
      entry.chest ?? null,
      entry.belly ?? null,
    ],
  ).then(() => undefined);
}

export async function loadAllRecordsFromDB(): Promise<LoadedRecords> {
  const [profileRes, questsRes, workoutsRes, weightsRes, measurementsRes] = await Promise.all([
    db.execute('SELECT * FROM player_profile WHERE id = ?', ['default']),
    db.execute('SELECT * FROM daily_quests'),
    db.execute('SELECT * FROM workout_sessions ORDER BY started_at DESC'),
    db.execute('SELECT * FROM weight_entries ORDER BY recorded_at DESC'),
    db.execute('SELECT * FROM measurement_entries'),
  ]);

  const profileRow = extractRows(profileRes)[0];
  let profile: PlayerProfileRecord | null = null;
  let activeWorkout: Record<string, unknown> | null = null;

  if (profileRow) {
    profile = {
      playerName: String(profileRow.player_name || 'Hunter'),
      level: Number(profileRow.level || 1),
      xp: Number(profileRow.xp || 0),
      rank: String(profileRow.rank || 'E'),
      stats: safeParseJson(profileRow.stats_json, { STR: 0, VIT: 0, AGI: 0, END: 0, INT: 0, PER: 0 }),
      totalWorkouts: Number(profileRow.total_workouts || 0),
      currentStreak: Number(profileRow.current_streak || 0),
      bestStreak: Number(profileRow.best_streak || 0),
      lastWorkoutDate: profileRow.last_workout_date == null ? null : String(profileRow.last_workout_date),
      lastQuestDate: profileRow.last_quest_date == null ? null : String(profileRow.last_quest_date),
    };
    activeWorkout = profileRow.active_workout_json
      ? safeParseJson(profileRow.active_workout_json, null)
      : null;
  }

  const dailyQuests: DailyQuestRecord[] = extractRows(questsRes)
    .sort((a, b) => Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0))
    .map((row) => {
      const quest: DailyQuestRecord = {
        id: String(row.id),
        date: String(row.date),
        text: String(row.text),
        stat: String(row.stat),
        xpReward: Number(row.xp_reward || 0),
        exerciseId: row.exercise_id == null ? null : String(row.exercise_id),
        completed: Boolean(row.completed),
      };
      if (row.count != null) quest.count = Number(row.count);
      if (row.is_bonus) quest.isBonus = true;
      return quest;
    });

  const workoutHistory: WorkoutHistoryRecord[] = extractRows(workoutsRes).map((row) => {
    const startTime = Number(row.started_at || 0);
    const date = row.date ? String(row.date) : new Date(startTime).toISOString().split('T')[0];
    return {
      id: String(row.id),
      date,
      startTime,
      endTime: row.completed_at == null ? null : Number(row.completed_at),
      duration: Number(row.duration_ms || 0),
      xpEarned: Number(row.xp_earned || 0),
      statXPEarned: safeParseJson(row.stat_xp_earned_json, {}),
      exercises: safeParseJson(row.exercises_json, []),
    };
  });

  const weightHistory: WeightHistoryRecord[] = extractRows(weightsRes).map((row) => {
    const date = row.date ? String(row.date) : new Date(Number(row.recorded_at || Date.now())).toISOString().split('T')[0];
    const unit = row.unit ? String(row.unit) : 'kg';
    const weight = Number(row.weight || row.weight_kg || 0);
    return { date, weight, unit };
  });

  const measurementsHistory: MeasurementHistoryRecord[] = extractRows(measurementsRes)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .map((row) => {
      const entry: MeasurementHistoryRecord = {
        date: String(row.date),
        unit: String(row.unit || 'cm'),
      };
      if (row.bicep != null) entry.bicep = Number(row.bicep);
      if (row.chest != null) entry.chest = Number(row.chest);
      if (row.belly != null) entry.belly = Number(row.belly);
      return entry;
    });

  return {
    profile,
    activeWorkout,
    dailyQuests,
    workoutHistory,
    weightHistory,
    measurementsHistory,
  };
}

export async function clearAllRecords(): Promise<void> {
  await db.execute('BEGIN TRANSACTION');
  try {
    await db.execute('DELETE FROM player_profile');
    await db.execute('DELETE FROM daily_quests');
    await db.execute('DELETE FROM workout_sessions');
    await db.execute('DELETE FROM weight_entries');
    await db.execute('DELETE FROM measurement_entries');
    await db.execute('COMMIT');
  } catch (e) {
    await db.execute('ROLLBACK').catch(() => {});
    throw e;
  }
}

export async function importAllRecords(data: {
  profile: PlayerProfileRecord;
  dailyQuests: DailyQuestRecord[];
  workoutHistory: WorkoutHistoryRecord[];
  weightHistory: WeightHistoryRecord[];
  measurementsHistory: MeasurementHistoryRecord[];
}): Promise<void> {
  await clearAllRecords();
  await db.execute('BEGIN TRANSACTION');
  try {
    await savePlayerProfileInternal(data.profile, null);
    await replaceDailyQuestsInternal(data.dailyQuests);
    for (const w of data.workoutHistory) {
      await insertWorkoutSession(w);
    }
    for (const wt of data.weightHistory) {
      await upsertWeightEntry(wt);
    }
    for (const m of data.measurementsHistory) {
      await upsertMeasurementEntry(m);
    }
    await db.execute('COMMIT');
  } catch (e) {
    await db.execute('ROLLBACK').catch(() => {});
    throw e;
  }
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
