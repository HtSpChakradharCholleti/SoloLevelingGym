import {
  migrateDatabase,
  migrateAllFromMMKV,
  loadAllRecordsFromDB,
  insertWorkoutSession,
  upsertWeightEntry,
  upsertMeasurementEntry,
  savePlayerProfile,
  saveActiveWorkout,
  replaceDailyQuests,
  updateDailyQuestsCompletion,
  clearAllRecords,
} from '../../../src/db';
import { storage } from '../../../src/store/storage';

const STORAGE_KEY = '@solo_leveling_gym';
const BACKUP_KEY = '@solo_leveling_gym_backup';
const MIGRATION_FLAG_KEY = '@solo_leveling_gym_history_migrated_to_sql';

describe('SQLite database & MMKV config split', () => {
  beforeEach(async () => {
    storage.clearAll();
    await migrateDatabase();
    await clearAllRecords();
  });

  afterAll(async () => {
    storage.clearAll();
    await clearAllRecords();
  });

  it('migrates all domain records from MMKV to SQLite and leaves MMKV config-only', async () => {
    const legacyState = {
      playerName: 'Sung Jinwoo',
      level: 15,
      xp: 300,
      rank: 'C',
      stats: { STR: 400, VIT: 200, AGI: 300, END: 250, INT: 150, PER: 350 },
      totalWorkouts: 12,
      currentStreak: 3,
      bestStreak: 7,
      lastWorkoutDate: '2026-12-05',
      lastQuestDate: '2026-12-05',
      dailyQuests: [
        {
          id: 'quest_2026-12-05_0',
          date: '2026-12-05',
          text: 'Complete 50 Push-ups',
          stat: 'STR',
          xpReward: 50,
          exerciseId: 'push_ups',
          completed: true,
          count: 50,
        },
      ],
      workoutHistory: [
        {
          id: 'workout_100',
          date: '2026-12-05',
          startTime: 1700000000000,
          endTime: 1700003600000,
          duration: 3600000,
          xpEarned: 180,
          statXPEarned: { STR: 180 },
          exercises: [{ id: 'push_ups', name: 'Push-ups', completedSets: 3, totalSets: 3 }],
        },
      ],
      weightHistory: [{ date: '2026-12-05', weight: 165, unit: 'lbs' }],
      measurementsHistory: [{ date: '2026-12-05', unit: 'cm', bicep: 36, chest: 102 }],
      settings: {
        animationsEnabled: false,
        bgmEnabled: true,
        hapticsEnabled: true,
        weightUnit: 'lbs',
        notificationsEnabled: true,
        geofenceEnabled: false,
        shapeMode: 'square',
      },
      gymLocation: { latitude: 37.77, longitude: -122.41, radius: 200 },
      schemaVersion: 4,
    };

    storage.set(STORAGE_KEY, JSON.stringify(legacyState));

    const didMigrate = await migrateAllFromMMKV();
    expect(didMigrate).toBe(true);
    expect(storage.getBoolean(MIGRATION_FLAG_KEY)).toBe(true);

    // MMKV now contains configuration only
    const mmkvAfter = JSON.parse(storage.getString(STORAGE_KEY)!);
    expect(Object.keys(mmkvAfter).sort()).toEqual(['gymLocation', 'schemaVersion', 'settings']);
    expect(mmkvAfter.schemaVersion).toBe(5);
    expect(mmkvAfter.settings.shapeMode).toBe('square');
    expect(mmkvAfter.gymLocation).toEqual({ latitude: 37.77, longitude: -122.41, radius: 200 });

    // Backup key matches config-only payload
    expect(storage.getString(BACKUP_KEY)).toBe(storage.getString(STORAGE_KEY));

    // SQLite holds all migrated records
    const loaded = await loadAllRecordsFromDB();
    expect(loaded.profile).toMatchObject({
      playerName: 'Sung Jinwoo',
      level: 15,
      xp: 300,
      rank: 'C',
      totalWorkouts: 12,
      currentStreak: 3,
      bestStreak: 7,
    });
    expect(loaded.dailyQuests).toHaveLength(1);
    expect(loaded.dailyQuests[0].completed).toBe(true);
    expect(loaded.workoutHistory).toHaveLength(1);
    expect(loaded.workoutHistory[0]).toMatchObject({
      id: 'workout_100',
      duration: 3600000,
      xpEarned: 180,
    });
    expect(loaded.weightHistory).toEqual([{ date: '2026-12-05', weight: 165, unit: 'lbs' }]);
    expect(loaded.measurementsHistory).toEqual([{ date: '2026-12-05', unit: 'cm', bicep: 36, chest: 102 }]);
  });

  it('persists and loads profile, activeWorkout, quests, workouts, weights, and measurements', async () => {
    await savePlayerProfile({
      playerName: 'Igris',
      level: 5,
      xp: 50,
      rank: 'E',
      stats: { STR: 100, VIT: 0, AGI: 0, END: 0, INT: 0, PER: 0 },
      totalWorkouts: 1,
      currentStreak: 1,
      bestStreak: 1,
      lastWorkoutDate: '2026-12-05',
      lastQuestDate: '2026-12-05',
    });
    await saveActiveWorkout({ startTime: 12345, exercises: [{ id: 'push_ups' }] });
    await replaceDailyQuests([
      {
        id: 'q1',
        date: '2026-12-05',
        text: 'Push-ups',
        stat: 'STR',
        xpReward: 50,
        exerciseId: 'push_ups',
        completed: false,
      },
    ]);
    await updateDailyQuestsCompletion([
      {
        id: 'q1',
        date: '2026-12-05',
        text: 'Push-ups',
        stat: 'STR',
        xpReward: 50,
        exerciseId: 'push_ups',
        completed: true,
      },
    ]);
    await insertWorkoutSession({
      id: 'w1',
      date: '2026-12-05',
      startTime: 1000,
      endTime: 2000,
      duration: 1000,
      xpEarned: 90,
      statXPEarned: { STR: 90 },
      exercises: [],
    });
    await upsertWeightEntry({ date: '2026-12-05', weight: 75.5, unit: 'kg' });
    await upsertMeasurementEntry({ date: '2026-12-05', unit: 'cm', belly: 80 });

    const loaded = await loadAllRecordsFromDB();
    expect(loaded.profile?.playerName).toBe('Igris');
    expect(loaded.activeWorkout).toEqual({ startTime: 12345, exercises: [{ id: 'push_ups' }] });
    expect(loaded.dailyQuests[0].completed).toBe(true);
    expect(loaded.workoutHistory[0].xpEarned).toBe(90);
    expect(loaded.weightHistory[0]).toEqual({ date: '2026-12-05', weight: 75.5, unit: 'kg' });
    expect(loaded.measurementsHistory[0]).toEqual({ date: '2026-12-05', unit: 'cm', belly: 80 });
  });
});
