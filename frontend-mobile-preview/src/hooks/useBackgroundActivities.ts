import { useSyncExternalStore } from 'react';
import {
  getActiveBackgroundActivityCount,
  getBackgroundActivitiesSnapshot,
  subscribeBackgroundActivities,
  type BackgroundActivityItem,
} from '../services/backgroundActivityStore';

export function useBackgroundActivities(): BackgroundActivityItem[] {
  return useSyncExternalStore(
    subscribeBackgroundActivities,
    getBackgroundActivitiesSnapshot,
    getBackgroundActivitiesSnapshot,
  );
}

export function useActiveBackgroundActivityCount(): number {
  return useSyncExternalStore(
    subscribeBackgroundActivities,
    getActiveBackgroundActivityCount,
    getActiveBackgroundActivityCount,
  );
}
