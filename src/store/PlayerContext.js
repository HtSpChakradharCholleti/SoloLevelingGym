import React, { createContext, useContext, useReducer, useEffect, useCallback, useMemo, useRef } from 'react';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import { storage } from './storage';
import {
  migrateDatabase,
  migrateAllFromMMKV,
  loadAllRecordsFromDB,
  savePlayerProfile,
  saveActiveWorkout,
  replaceDailyQuests,
  updateDailyQuestsCompletion,
  insertWorkoutSession,
  upsertWeightEntry,
  upsertMeasurementEntry,
  clearAllRecords,
  importAllRecords,
} from '../db';
import { processXPGain, getRankForLevel, getStatLevel } from '../utils/leveling';
import { generateDailyQuests, shouldResetQuests, getTodayString } from '../utils/quests';
import { matchedMilestone } from '../components/StreakMilestoneOverlay';
import SoundManager from '../utils/SoundManager';
import { showNavigationAlert } from '../utils/navigationAlerts';

const STORAGE_KEY = '@solo_leveling_gym';
const BACKUP_KEY  = '@solo_leveling_gym_backup';
const CURRENT_SCHEMA_VERSION = 5;

/**
 * Migrate persisted state from older schema versions to current.
 * Each numbered block runs exactly once when the user's stored version is behind.
 */
export function migrateState(raw) {
  const state = { ...raw };
  let version = state.schemaVersion || 0;

  // v0 → v1: ensure array fields and settings object exist
  if (version < 1) {
    state.weightHistory      = state.weightHistory      || [];
    state.measurementsHistory = state.measurementsHistory || [];
    state.settings = state.settings || { animationsEnabled: true, bgmEnabled: true, hapticsEnabled: true };
    state.schemaVersion = 1;
    version = 1;
  }

  // v1 → v2: add weightUnit to settings
  if (version < 2) {
    state.settings = {
      ...state.settings,
      weightUnit: state.settings.weightUnit || 'kg',
    };
    state.schemaVersion = 2;
    version = 2;
  }

  // v2 → v3: add notificationsEnabled to settings
  if (version < 3) {
    state.settings = {
      ...state.settings,
      notificationsEnabled: state.settings.notificationsEnabled ?? true,
    };
    state.schemaVersion = 3;
    version = 3;
  }

  // v3 → v4: add geofenceEnabled + gymLocation and shapeMode to settings.
  // Geofence and corners shipped in the same schema bump, so they share one
  // migration block — a second `version < 4` block would be dead code.
  if (version < 4) {
    state.settings = {
      ...state.settings,
      geofenceEnabled: state.settings.geofenceEnabled ?? true,
      shapeMode: state.settings.shapeMode ?? 'rounded',
    };
    state.gymLocation = state.gymLocation ?? null;
    state.schemaVersion = 4;
    version = 4;
  }

  // v4 → v5: MMKV stores configuration only (settings, gymLocation, schemaVersion).
  // All player, quest, workout, weight, and measurement records live in op-sqlite.
  if (version < 5) {
    state.schemaVersion = 5;
    version = 5;
  }

  return state;
}

const PlayerContext = createContext(null);

const DEFAULT_STATS = {
  STR: 0,
  VIT: 0,
  AGI: 0,
  END: 0,
  INT: 0,
  PER: 0,
};

const initialState = {
  // Player
  playerName: 'Hunter',
  level: 1,
  xp: 0,
  rank: 'E',
  stats: { ...DEFAULT_STATS },
  totalWorkouts: 0,
  currentStreak: 0,
  bestStreak: 0,
  lastWorkoutDate: null,

  // Daily Quests
  dailyQuests: [],
  lastQuestDate: null,

  // Active Workout
  activeWorkout: null,

  // Gym geofencing (set via "Set my gym")
  // { latitude, longitude, radius } or null when unset
  gymLocation: null,

  // History
  workoutHistory: [],
  weightHistory: [],    // [{ date: 'YYYY-MM-DD', weight: number, unit: 'kg' }]
  measurementsHistory: [], // [{ date: 'YYYY-MM-DD', bicep?: number, chest?: number, belly?: number, unit: 'cm' }]

  // UI State
  showLevelUp: false,
  levelUpData: null,
  xpToasts: [],

  // Reward overlays (gated in App.js so they queue behind LevelUp)
  workoutCompletionData: null,   // { xpEarned, duration, setsCompleted, totalSets, exerciseCount, statXPEarned }
  streakMilestoneData:   null,   // { streak, milestone }

  // Settings
  settings: {
    animationsEnabled: true,
    bgmEnabled: true,
    hapticsEnabled: true,
    weightUnit: 'kg',
    notificationsEnabled: true,
    geofenceEnabled: true,
    shapeMode: 'rounded',
  },

  // Schema version
  schemaVersion: CURRENT_SCHEMA_VERSION,

  // Loaded
  isLoaded: false,
};

const ActionTypes = {
  LOAD_STATE: 'LOAD_STATE',
  SET_PLAYER_NAME: 'SET_PLAYER_NAME',
  GAIN_XP: 'GAIN_XP',
  GAIN_STAT_XP: 'GAIN_STAT_XP',
  SET_QUESTS: 'SET_QUESTS',
  COMPLETE_QUEST: 'COMPLETE_QUEST',
  START_WORKOUT: 'START_WORKOUT',
  ADD_EXERCISE_TO_WORKOUT: 'ADD_EXERCISE_TO_WORKOUT',
  REMOVE_EXERCISE_FROM_WORKOUT: 'REMOVE_EXERCISE_FROM_WORKOUT',
  COMPLETE_EXERCISE_SET: 'COMPLETE_EXERCISE_SET',
  SET_EXERCISE_WEIGHT: 'SET_EXERCISE_WEIGHT',
  SET_EXERCISE_CARDIO_PARAMS: 'SET_EXERCISE_CARDIO_PARAMS',
  FINISH_WORKOUT: 'FINISH_WORKOUT',
  CANCEL_WORKOUT: 'CANCEL_WORKOUT',
  DISMISS_LEVEL_UP: 'DISMISS_LEVEL_UP',
  DISMISS_WORKOUT_COMPLETE: 'DISMISS_WORKOUT_COMPLETE',
  DISMISS_STREAK_MILESTONE: 'DISMISS_STREAK_MILESTONE',
  ADD_XP_TOAST: 'ADD_XP_TOAST',
  REMOVE_XP_TOAST: 'REMOVE_XP_TOAST',
  LOG_WEIGHT: 'LOG_WEIGHT',
  LOG_MEASUREMENT: 'LOG_MEASUREMENT',
  RESET_ALL: 'RESET_ALL',
  SET_SETTING: 'SET_SETTING',
  SET_GYM_LOCATION: 'SET_GYM_LOCATION',
};

export { initialState, ActionTypes };

export function playerReducer(state, action) {
  switch (action.type) {
    case ActionTypes.LOAD_STATE:
      return { ...state, ...action.payload, isLoaded: true };

    case ActionTypes.SET_PLAYER_NAME:
      return { ...state, playerName: action.payload };

    case ActionTypes.GAIN_XP: {
      const result = processXPGain(state.level, state.xp, action.payload.amount);
      return {
        ...state,
        level: result.newLevel,
        xp: result.newXP,
        rank: result.newRank,
        showLevelUp: result.levelsGained > 0,
        levelUpData: result.levelsGained > 0 ? {
          oldLevel: state.level,
          newLevel: result.newLevel,
          oldRank: result.oldRank,
          newRank: result.newRank,
          rankUp: result.rankUp,
        } : state.levelUpData,
      };
    }

    case ActionTypes.GAIN_STAT_XP: {
      const { stat, amount } = action.payload;
      return {
        ...state,
        stats: {
          ...state.stats,
          [stat]: (state.stats[stat] || 0) + amount,
        },
      };
    }

    case ActionTypes.SET_QUESTS:
      return {
        ...state,
        dailyQuests: action.payload.quests,
        lastQuestDate: action.payload.date,
      };

    case ActionTypes.COMPLETE_QUEST: {
      const questId = action.payload;
      const updatedQuests = state.dailyQuests.map(q =>
        q.id === questId ? { ...q, completed: true } : q
      );

      // Check if all non-bonus quests are completed
      const nonBonusQuests = updatedQuests.filter(q => !q.isBonus);
      const allCompleted = nonBonusQuests.every(q => q.completed);

      // Auto-complete bonus quest if all others are done
      const finalQuests = allCompleted
        ? updatedQuests.map(q => q.isBonus ? { ...q, completed: true } : q)
        : updatedQuests;

      return {
        ...state,
        dailyQuests: finalQuests,
      };
    }

    case ActionTypes.START_WORKOUT:
      return {
        ...state,
        activeWorkout: {
          exercises: action.payload.exercises,
          startTime: Date.now(),
          completedSets: {},
          exerciseWeights: {},   // { [exerciseId]: number | null }
          exerciseCardioParams: {}, // { [exerciseId]: { speed: number|null, incline: number|null } }
          xpEarned: 0,
          statXPEarned: {},
        },
      };

    case ActionTypes.SET_EXERCISE_WEIGHT: {
      const { exerciseId, weight } = action.payload;
      const workout = state.activeWorkout;
      if (!workout) return state;
      return {
        ...state,
        activeWorkout: {
          ...workout,
          exerciseWeights: {
            ...workout.exerciseWeights,
            [exerciseId]: weight,
          },
        },
      };
    }

    case ActionTypes.SET_EXERCISE_CARDIO_PARAMS: {
      const { exerciseId, speed, incline } = action.payload;
      const workout = state.activeWorkout;
      if (!workout) return state;
      const prev = (workout.exerciseCardioParams || {})[exerciseId] || {};
      return {
        ...state,
        activeWorkout: {
          ...workout,
          exerciseCardioParams: {
            ...(workout.exerciseCardioParams || {}),
            [exerciseId]: {
              // Allow partial updates (just speed OR just incline) without
              // clobbering the other field.
              speed:   speed   !== undefined ? speed   : (prev.speed   ?? null),
              incline: incline !== undefined ? incline : (prev.incline ?? null),
            },
          },
        },
      };
    }

    case ActionTypes.ADD_EXERCISE_TO_WORKOUT: {
      const workout = state.activeWorkout;
      if (!workout) return state;
      // Prevent duplicates
      if (workout.exercises.some(e => e.id === action.payload.id)) return state;
      return {
        ...state,
        activeWorkout: {
          ...workout,
          exercises: [...workout.exercises, action.payload],
        },
      };
    }

    case ActionTypes.REMOVE_EXERCISE_FROM_WORKOUT: {
      const workout = state.activeWorkout;
      if (!workout) return state;
      return {
        ...state,
        activeWorkout: {
          ...workout,
          exercises: workout.exercises.filter(e => e.id !== action.payload),
        },
      };
    }

    case ActionTypes.COMPLETE_EXERCISE_SET: {
      const { exerciseId, setIndex, xp, stat } = action.payload;
      const workout = state.activeWorkout;
      if (!workout) return state;

      const exerciseSets = workout.completedSets[exerciseId] || [];
      exerciseSets[setIndex] = true;

      return {
        ...state,
        activeWorkout: {
          ...workout,
          completedSets: {
            ...workout.completedSets,
            [exerciseId]: [...exerciseSets],
          },
          xpEarned: workout.xpEarned + xp,
          statXPEarned: {
            ...workout.statXPEarned,
            [stat]: (workout.statXPEarned[stat] || 0) + xp,
          },
        },
      };
    }

    case ActionTypes.FINISH_WORKOUT: {
      const workout = state.activeWorkout;
      if (!workout) return state;

      const now = Date.now();
      let effectiveEndTime = now;

      // If workout has been running > 3 hours, cap the recorded duration
      const THREE_HOURS = 3 * 60 * 60 * 1000;
      if (now - workout.startTime > THREE_HOURS) {
        const isFlexOnly = workout.exercises.every(
          e => e.dungeonId === 'warmup_stretching'
        );
        const maxDuration = isFlexOnly
          ? 10 * 60 * 1000       // 10 minutes for flex
          : 2 * 60 * 60 * 1000;  // 2 hours for everything else
        effectiveEndTime = workout.startTime + maxDuration;
      }

      const today = getTodayString();
      const isConsecutive = state.lastWorkoutDate &&
        isConsecutiveDay(state.lastWorkoutDate, today);

      const newStreak = isConsecutive ? state.currentStreak + 1 :
        (state.lastWorkoutDate === today ? state.currentStreak : 1);

      const historyEntry = {
        id: `workout_${Date.now()}`,
        date: today,
        startTime: workout.startTime,
        endTime: effectiveEndTime,
        duration: effectiveEndTime - workout.startTime,
        exercises: workout.exercises.map(e => {
          const cardio = (workout.exerciseCardioParams || {})[e.id];
          return {
            id: e.id,
            name: e.name,
            completedSets: (workout.completedSets[e.id] || []).filter(Boolean).length,
            totalSets: e.sets,
            weight: (workout.exerciseWeights || {})[e.id] ?? null,
            weightUnit: state.settings.weightUnit || 'kg',
            // Treadmill / cardio params — present only when the exercise
            // uses them, so weight exercises stay clean in history.
            speed:   cardio?.speed   ?? null,
            incline: cardio?.incline ?? null,
            cardio: !!e.cardio,
          };
        }),
        xpEarned: workout.xpEarned,
        statXPEarned: workout.statXPEarned,
      };

      return {
        ...state,
        activeWorkout: null,
        totalWorkouts: state.totalWorkouts + 1,
        currentStreak: newStreak,
        bestStreak: Math.max(state.bestStreak, newStreak),
        lastWorkoutDate: today,
        workoutHistory: [historyEntry, ...state.workoutHistory],
        // ── Reward overlays ─────────────────────────────────────────────
        // Surface the just-finished workout so App.js can show a
        // "Dungeon Cleared" celebration. Computed here (not in the thunk)
        // so the values come straight from the reducer's authoritative
        // numbers — no stale-closure risk.
        workoutCompletionData: {
          xpEarned: workout.xpEarned,
          duration: historyEntry.duration,
          setsCompleted: historyEntry.exercises.reduce(
            (sum, e) => sum + (e.completedSets || 0), 0
          ),
          totalSets: historyEntry.exercises.reduce(
            (sum, e) => sum + (e.totalSets || 0), 0
          ),
          exerciseCount: historyEntry.exercises.length,
          statXPEarned: workout.statXPEarned,
        },
        // Only trigger the streak flame if THIS workout pushed the streak
        // onto a milestone day (not on same-day re-finishes).
        streakMilestoneData:
          newStreak !== state.currentStreak && matchedMilestone(newStreak)
            ? { streak: newStreak, milestone: newStreak }
            : state.streakMilestoneData,
      };
    }

    case ActionTypes.CANCEL_WORKOUT:
      return { ...state, activeWorkout: null };

    case ActionTypes.DISMISS_LEVEL_UP:
      return { ...state, showLevelUp: false, levelUpData: null };

    case ActionTypes.DISMISS_WORKOUT_COMPLETE:
      return { ...state, workoutCompletionData: null };

    case ActionTypes.DISMISS_STREAK_MILESTONE:
      return { ...state, streakMilestoneData: null };

    case ActionTypes.ADD_XP_TOAST:
      return {
        ...state,
        xpToasts: [...state.xpToasts, { id: Date.now(), ...action.payload }],
      };

    case ActionTypes.REMOVE_XP_TOAST:
      return {
        ...state,
        xpToasts: state.xpToasts.filter(t => t.id !== action.payload),
      };

    case ActionTypes.LOG_WEIGHT: {
      const { weight, unit, date } = action.payload;
      const newEntry = { weight, unit, date };

      const newHistory = [...(state.weightHistory || [])];
      const existingIdx = newHistory.findIndex(entry => entry.date === date);

      if (existingIdx >= 0) {
        newHistory[existingIdx] = newEntry;
      } else {
        newHistory.push(newEntry);
        newHistory.sort((a, b) => new Date(b.date) - new Date(a.date)); // descending
      }

      return {
        ...state,
        weightHistory: newHistory,
      };
    }

    case ActionTypes.LOG_MEASUREMENT: {
      const { date, bicep, chest, belly, unit } = action.payload;
      const newEntry = { date, unit };
      if (bicep  !== undefined) newEntry.bicep  = bicep;
      if (chest  !== undefined) newEntry.chest  = chest;
      if (belly  !== undefined) newEntry.belly  = belly;

      const newHistory = [...(state.measurementsHistory || [])];
      const idx = newHistory.findIndex(e => e.date === date);
      if (idx >= 0) {
        // Merge into existing entry for the same date
        newHistory[idx] = { ...newHistory[idx], ...newEntry };
      } else {
        newHistory.push(newEntry);
        newHistory.sort((a, b) => new Date(b.date) - new Date(a.date));
      }
      return { ...state, measurementsHistory: newHistory };
    }

    case ActionTypes.RESET_ALL:
      return { ...initialState, isLoaded: true };

    case ActionTypes.SET_SETTING: {
      const { key, value } = action.payload;
      return {
        ...state,
        settings: {
          ...state.settings,
          [key]: value,
        },
      };
    }

    case ActionTypes.SET_GYM_LOCATION:
      return { ...state, gymLocation: action.payload };

    default:
      return state;
  }
}

function isConsecutiveDay(dateStr1, dateStr2) {
  const d1 = new Date(dateStr1);
  const d2 = new Date(dateStr2);
  const diff = Math.abs(d2 - d1);
  return diff <= 86400000 && diff > 0; // within 24h but not same day
}

export function PlayerProvider({ children }) {
  const [state, dispatch] = useReducer(playerReducer, initialState);
  const prevStateRef = useRef(null);
  const skipNextSyncRef = useRef(false);

  // Load saved config from MMKV and records from op-sqlite
  useEffect(() => {
    loadState();
  }, []);

  // Sync changes: MMKV for configuration only; op-sqlite for all records
  useEffect(() => {
    if (!state.isLoaded) return;

    if (skipNextSyncRef.current) {
      skipNextSyncRef.current = false;
      prevStateRef.current = state;
      return;
    }

    const prev = prevStateRef.current;
    if (!prev) {
      prevStateRef.current = state;
      return;
    }

    if (
      state.settings !== prev.settings ||
      state.gymLocation !== prev.gymLocation ||
      state.schemaVersion !== prev.schemaVersion
    ) {
      saveConfig(state);
    }

    if (state.activeWorkout !== prev.activeWorkout) {
      saveActiveWorkout(state.activeWorkout).catch((e) =>
        console.error('Failed to save active workout:', e)
      );
    }

    if (
      state.workoutHistory !== prev.workoutHistory &&
      state.workoutHistory.length > prev.workoutHistory.length
    ) {
      insertWorkoutSession(state.workoutHistory[0]).catch((e) =>
        console.error('Failed to insert workout session:', e)
      );
    }

    if (state.weightHistory !== prev.weightHistory) {
      const prevMap = new Map(prev.weightHistory.map((e) => [e.date, e]));
      for (const entry of state.weightHistory) {
        const old = prevMap.get(entry.date);
        if (!old || old.weight !== entry.weight || old.unit !== entry.unit) {
          upsertWeightEntry(entry).catch((e) =>
            console.error('Failed to upsert weight entry:', e)
          );
        }
      }
    }

    if (state.measurementsHistory !== prev.measurementsHistory) {
      const prevMap = new Map(prev.measurementsHistory.map((e) => [e.date, e]));
      for (const entry of state.measurementsHistory) {
        const old = prevMap.get(entry.date);
        if (
          !old ||
          old.bicep !== entry.bicep ||
          old.chest !== entry.chest ||
          old.belly !== entry.belly ||
          old.unit !== entry.unit
        ) {
          upsertMeasurementEntry(entry).catch((e) =>
            console.error('Failed to upsert measurement entry:', e)
          );
        }
      }
    }

    if (state.dailyQuests !== prev.dailyQuests) {
      if (state.lastQuestDate !== prev.lastQuestDate) {
        replaceDailyQuests(state.dailyQuests).catch((e) =>
          console.error('Failed to replace daily quests:', e)
        );
      } else {
        updateDailyQuestsCompletion(state.dailyQuests).catch((e) =>
          console.error('Failed to update daily quests:', e)
        );
      }
    }

    if (
      state.playerName !== prev.playerName ||
      state.level !== prev.level ||
      state.xp !== prev.xp ||
      state.rank !== prev.rank ||
      state.stats !== prev.stats ||
      state.totalWorkouts !== prev.totalWorkouts ||
      state.currentStreak !== prev.currentStreak ||
      state.bestStreak !== prev.bestStreak ||
      state.lastWorkoutDate !== prev.lastWorkoutDate ||
      state.lastQuestDate !== prev.lastQuestDate
    ) {
      savePlayerProfile({
        playerName: state.playerName,
        level: state.level,
        xp: state.xp,
        rank: state.rank,
        stats: state.stats,
        totalWorkouts: state.totalWorkouts,
        currentStreak: state.currentStreak,
        bestStreak: state.bestStreak,
        lastWorkoutDate: state.lastWorkoutDate,
        lastQuestDate: state.lastQuestDate,
      }).catch((e) => console.error('Failed to save player profile:', e));
    }

    prevStateRef.current = state;
  }, [state]);

  // Check for daily quest reset
  useEffect(() => {
    if (state.isLoaded && shouldResetQuests(state.lastQuestDate)) {
      const quests = generateDailyQuests();
      dispatch({
        type: ActionTypes.SET_QUESTS,
        payload: { quests, date: getTodayString() },
      });
    }
  }, [state.isLoaded, state.lastQuestDate]);

  // Check for level ups and play sound
  useEffect(() => {
    if (state.showLevelUp) {
      SoundManager.playLevelUp();
    }
  }, [state.showLevelUp]);

  const readConfigFromMMKV = () => {
    try {
      const saved = storage.getString(STORAGE_KEY);
      if (saved) {
        return migrateState(JSON.parse(saved));
      }
    } catch (e) {
      console.warn('Primary config corrupted, trying backup...', e);
      try {
        const backup = storage.getString(BACKUP_KEY);
        if (backup) {
          const migrated = migrateState(JSON.parse(backup));
          storage.set(STORAGE_KEY, backup);
          return migrated;
        }
      } catch (backupErr) {
        console.error('Backup config also corrupted:', backupErr);
      }
    }
    return null;
  };

  const loadState = async () => {
    try {
      await migrateDatabase();
      await migrateAllFromMMKV();
      const configState = readConfigFromMMKV();
      const dbRecords = await loadAllRecordsFromDB();

      const merged = {
        ...(configState ? prepareConfigPayload(configState) : {}),
        ...(dbRecords.profile || {}),
        activeWorkout: dbRecords.activeWorkout,
        dailyQuests: dbRecords.dailyQuests,
        workoutHistory: dbRecords.workoutHistory,
        weightHistory: dbRecords.weightHistory,
        measurementsHistory: dbRecords.measurementsHistory,
      };

      skipNextSyncRef.current = true;
      dispatch({ type: ActionTypes.LOAD_STATE, payload: merged });
      if (merged.settings?.bgmEnabled === false) SoundManager.pauseBGM();
    } catch (e) {
      console.error('Failed to load state:', e);
      skipNextSyncRef.current = true;
      dispatch({ type: ActionTypes.LOAD_STATE, payload: {} });
    }
  };

  /** Strips all domain records — MMKV stores configuration only. */
  const prepareConfigPayload = (currentState) => ({
    settings: currentState.settings || initialState.settings,
    gymLocation: currentState.gymLocation ?? null,
    schemaVersion: currentState.schemaVersion || CURRENT_SCHEMA_VERSION,
  });

  const saveConfig = (currentState) => {
    try {
      const json = JSON.stringify(prepareConfigPayload(currentState));
      storage.set(STORAGE_KEY, json);
      storage.set(BACKUP_KEY, json);
    } catch (e) {
      console.error('Failed to save config:', e);
    }
  };

  const gainXP = useCallback((amount) => {
    dispatch({ type: ActionTypes.GAIN_XP, payload: { amount } });
  }, []);

  const gainStatXP = useCallback((stat, amount) => {
    dispatch({ type: ActionTypes.GAIN_STAT_XP, payload: { stat, amount } });
  }, []);

  const completeQuest = useCallback((questId, xpReward, stat) => {
    SoundManager.playQuestComplete();
    dispatch({ type: ActionTypes.COMPLETE_QUEST, payload: questId });
    gainXP(xpReward);
    if (stat && stat !== 'ALL') {
      gainStatXP(stat, Math.floor(xpReward * 0.5));
    }
    // If bonus quest, give XP to all stats
    if (stat === 'ALL') {
      ['STR', 'VIT', 'AGI', 'END', 'INT', 'PER'].forEach(s => {
        gainStatXP(s, 20);
      });
    }

    // If completing this quest auto-completes the bonus (all non-bonus done),
    // award the bonus reward too — otherwise the reducer silently flips the
    // bonus to completed=true and the user never gets its XP.
    const bonus = state.dailyQuests.find(q => q.isBonus);
    if (bonus && !bonus.completed && bonus.id !== questId) {
      const nonBonus = state.dailyQuests.filter(q => !q.isBonus);
      const allDoneAfter = nonBonus.every(q => q.completed || q.id === questId);
      if (allDoneAfter) {
        gainXP(bonus.xpReward);
        ['STR', 'VIT', 'AGI', 'END', 'INT', 'PER'].forEach(s => {
          gainStatXP(s, 20);
        });
      }
    }
  }, [state.dailyQuests, gainXP, gainStatXP]);

  const startWorkout = useCallback((exercises) => {
    const formattedExercises = exercises.map(e => ({
      id: e.id,
      name: e.name,
      stat: e.stat,
      baseXP: e.baseXP,
      sets: e.defaultSets,
      reps: e.defaultReps,
      dungeonId: e.dungeonId,
      cardio: !!e.cardio,
    }));
    SoundManager.playTap();
    dispatch({ type: ActionTypes.START_WORKOUT, payload: { exercises: formattedExercises } });
  }, []);

  const addExerciseToWorkout = useCallback((exercise) => {
    // exercise should already be in the workout-ready format (id, name, stat, baseXP, sets, reps, repRange, muscle, icon)
    const formatted = {
      id: exercise.id,
      name: exercise.name,
      stat: exercise.stat,
      baseXP: exercise.baseXP,
      sets: exercise.defaultSets ?? exercise.sets,
      reps: exercise.defaultReps ?? exercise.reps,
      repRange: exercise.repRange,
      muscle: exercise.muscle,
      icon: exercise.icon,
      dungeonId: exercise.dungeonId,
      cardio: !!exercise.cardio,
    };
    SoundManager.playTap();
    dispatch({ type: ActionTypes.ADD_EXERCISE_TO_WORKOUT, payload: formatted });
  }, []);

  const removeExerciseFromWorkout = useCallback((exerciseId) => {
    SoundManager.playTap();
    dispatch({ type: ActionTypes.REMOVE_EXERCISE_FROM_WORKOUT, payload: exerciseId });
  }, []);

  const completeExerciseSet = useCallback((exerciseId, setIndex, xp, stat) => {
    SoundManager.playTap();
    dispatch({
      type: ActionTypes.COMPLETE_EXERCISE_SET,
      payload: { exerciseId, setIndex, xp, stat },
    });
  }, []);

  const setExerciseWeight = useCallback((exerciseId, weight) => {
    dispatch({
      type: ActionTypes.SET_EXERCISE_WEIGHT,
      payload: { exerciseId, weight },
    });
  }, []);

  /**
   * Update treadmill speed / incline for the active workout. Pass `undefined`
   * for whichever field you don't want to overwrite (the reducer preserves it).
   */
  const setExerciseCardioParams = useCallback((exerciseId, { speed, incline } = {}) => {
    dispatch({
      type: ActionTypes.SET_EXERCISE_CARDIO_PARAMS,
      payload: { exerciseId, speed, incline },
    });
  }, []);

  const finishWorkout = useCallback(() => {
    SoundManager.playQuestComplete();
    if (state.activeWorkout) {
      // Apply stat XP gains
      Object.entries(state.activeWorkout.statXPEarned).forEach(([stat, xp]) => {
        gainStatXP(stat, xp);
      });
      // Apply total XP
      gainXP(state.activeWorkout.xpEarned);
    }
    dispatch({ type: ActionTypes.FINISH_WORKOUT });
  }, [state.activeWorkout, gainXP, gainStatXP]);

  const cancelWorkout = useCallback(() => {
    SoundManager.playTap();
    dispatch({ type: ActionTypes.CANCEL_WORKOUT });
  }, []);

  const dismissLevelUp = useCallback(() => {
    SoundManager.playTap();
    dispatch({ type: ActionTypes.DISMISS_LEVEL_UP });
  }, []);

  const dismissWorkoutComplete = useCallback(() => {
    SoundManager.playTap();
    dispatch({ type: ActionTypes.DISMISS_WORKOUT_COMPLETE });
  }, []);

  const dismissStreakMilestone = useCallback(() => {
    dispatch({ type: ActionTypes.DISMISS_STREAK_MILESTONE });
  }, []);

  const setPlayerName = useCallback((name) => {
    dispatch({ type: ActionTypes.SET_PLAYER_NAME, payload: name });
  }, []);

  const logWeight = useCallback((weight, unit = 'kg', date) => {
    const today = date || getTodayString();
    SoundManager.playLevelUp();
    dispatch({
      type: ActionTypes.LOG_WEIGHT,
      payload: { weight, unit, date: today }
    });
  }, []);

  const logMeasurement = useCallback((measurements, unit = 'cm', date) => {
    const today = date || getTodayString();
    SoundManager.playTap();
    dispatch({
      type: ActionTypes.LOG_MEASUREMENT,
      payload: { ...measurements, unit, date: today },
    });
  }, []);

  const updateSetting = useCallback((key, value) => {
    dispatch({ type: ActionTypes.SET_SETTING, payload: { key, value } });
    // Handle BGM toggle immediately
    if (key === 'bgmEnabled') {
      if (value) {
        SoundManager.resumeBGM();
      } else {
        SoundManager.pauseBGM();
      }
    }
  }, []);

  /**
   * Persist the gym location for geofencing. Pass `null` to clear it.
   * The geofence region is (re)armed by the effect in app/_layout.tsx, which
   * reacts to `gymLocation` changes — this setter only updates the store.
   */
  const setGymLocation = useCallback((location) => {
    dispatch({ type: ActionTypes.SET_GYM_LOCATION, payload: location });
  }, []);

  const resetAll = useCallback(async () => {
    try {
      storage.remove(STORAGE_KEY);
      storage.remove(BACKUP_KEY);
      await clearAllRecords();
      skipNextSyncRef.current = true;
      dispatch({ type: ActionTypes.RESET_ALL });
    } catch (e) {
      console.error('Failed to reset:', e);
    }
  }, []);

  const exportData = useCallback(async () => {
    try {
      const payload = { ...state };
      delete payload.isLoaded;
      delete payload.showLevelUp;
      delete payload.levelUpData;
      delete payload.xpToasts;
      delete payload.workoutCompletionData;
      delete payload.streakMilestoneData;
      delete payload.activeWorkout; // don't export in-progress workout
      const json    = JSON.stringify(payload, null, 2);
      const fileUri = FileSystem.documentDirectory + 'solo-leveling-backup.json';
      await FileSystem.writeAsStringAsync(fileUri, json);
      await Sharing.shareAsync(fileUri, { mimeType: 'application/json', dialogTitle: 'Export Hunter Data' });
    } catch (e) {
      console.error('Export failed:', e);
      showNavigationAlert('Export Failed', 'Could not export your data. Please try again.');
    }
  }, [state]);

  const importData = useCallback(async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: 'application/json', copyToCacheDirectory: true });
      if (result.canceled) return;
      const json   = await FileSystem.readAsStringAsync(result.assets[0].uri);
      const parsed = JSON.parse(json);
      if (!parsed.playerName || typeof parsed.level !== 'number') {
        showNavigationAlert('Invalid File', 'This file is not a valid Solo Leveling Gym backup.');
        return;
      }
      showNavigationAlert(
        'Restore Data?',
        `This will replace ALL current data with the backup from "${parsed.playerName}" (Level ${parsed.level}). This cannot be undone.`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Restore',
            style: 'destructive',
            onPress: async () => {
              const migrated = migrateState(parsed);
              saveConfig(migrated);
              await importAllRecords({
                profile: {
                  playerName: migrated.playerName || 'Hunter',
                  level: migrated.level ?? 1,
                  xp: migrated.xp ?? 0,
                  rank: migrated.rank || 'E',
                  stats: migrated.stats || { ...DEFAULT_STATS },
                  totalWorkouts: migrated.totalWorkouts ?? 0,
                  currentStreak: migrated.currentStreak ?? 0,
                  bestStreak: migrated.bestStreak ?? 0,
                  lastWorkoutDate: migrated.lastWorkoutDate ?? null,
                  lastQuestDate: migrated.lastQuestDate ?? null,
                },
                dailyQuests: migrated.dailyQuests || [],
                workoutHistory: migrated.workoutHistory || [],
                weightHistory: migrated.weightHistory || [],
                measurementsHistory: migrated.measurementsHistory || [],
              });
              skipNextSyncRef.current = true;
              dispatch({ type: ActionTypes.LOAD_STATE, payload: migrated });
              showNavigationAlert('Restored', 'Your hunter data has been restored successfully.');
            },
          },
        ]
      );
    } catch (e) {
      console.error('Import failed:', e);
      showNavigationAlert('Import Failed', 'Could not read the backup file. Make sure it is a valid JSON file.');
    }
  }, []);

  const value = useMemo(() => ({
    ...state,
    weightHistory: state.weightHistory || [],
    measurementsHistory: state.measurementsHistory || [],
    gainXP,
    gainStatXP,
    completeQuest,
    startWorkout,
    addExerciseToWorkout,
    removeExerciseFromWorkout,
    completeExerciseSet,
    setExerciseWeight,
    setExerciseCardioParams,
    finishWorkout,
    cancelWorkout,
    dismissLevelUp,
    dismissWorkoutComplete,
    dismissStreakMilestone,
    setPlayerName,
    logWeight,
    logMeasurement,
    updateSetting,
    setGymLocation,
    resetAll,
    exportData,
    importData,
  }), [state, gainXP, gainStatXP, completeQuest, startWorkout,
    addExerciseToWorkout, removeExerciseFromWorkout, completeExerciseSet,
    setExerciseWeight, setExerciseCardioParams, finishWorkout, cancelWorkout,
    dismissLevelUp, dismissWorkoutComplete, dismissStreakMilestone, setPlayerName,
    logWeight, logMeasurement, updateSetting, setGymLocation, resetAll, exportData, importData]);

  return (
    <PlayerContext.Provider value={value}>
      {children}
    </PlayerContext.Provider>
  );
}

export function usePlayer() {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer must be used within PlayerProvider');
  return ctx;
}

export default PlayerContext;
