// Headless background task: periodically wakes (Android enforces a ~15min
// floor on this regardless of what we request), does a short BLE scan,
// checks any heard tank against its persisted thresholds, and fires a local
// notification on a crossing — all without the app being open.
//
// Uses expo-background-task (NOT the deprecated expo-background-fetch —
// blocked by this project's own install guard, scripts/cmd-guard/rules.js).
//
// This runs in a separate headless JS context each time, so it can't use
// the live TankStore (React state) at all. It talks directly to the same
// lower-level modules TankStore itself uses (TankMeshBle, persist.ts,
// notifications/local.ts) — including the SAME shared, AsyncStorage-backed
// alert-state and name cache in persist.ts that the foreground store
// reads and writes. That sharing matters: this used to keep its own,
// separate alert-state copy, so a crossing seen by both the foreground
// app and a background wake in the same rough window would fire two
// independent notifications for the one event. Routing both through the
// same persisted state means whichever path notices first "claims" the
// crossing and the other has nothing left to fire.

import { Platform } from 'react-native';
import * as TaskManager from 'expo-task-manager';
import * as BackgroundTask from 'expo-background-task';

import { TankMeshBle, AdvEvent, isScanActive } from '../ble/tankMeshBle';
import { loadSettings, getThresholds, getAlertState, setAlertState, getTankName } from '../store/persist';
import { fireTankAlert } from '../notifications/local';

export const BACKGROUND_SCAN_TASK = 'tankmesh-background-scan';

// How long each background wake spends actively scanning. Long enough to
// have a reasonable chance of catching sensors on a ~30-60s wake interval;
// sensors on a much longer interval may occasionally be missed on any one
// cycle, which is fine given we run again in ~15 minutes regardless.
const SCAN_WINDOW_MS = 20_000;

function classify(levelPercent: number, min: number | null, max: number | null): 'ok' | 'below' | 'above' {
  if (min != null && levelPercent < min) return 'below';
  if (max != null && levelPercent > max) return 'above';
  return 'ok';
}

async function handleAdvert(e: AdvEvent) {
  const { min, max } = await getThresholds(e.mac);
  const was = await getAlertState(e.mac);
  const now = classify(e.adv.levelPercent, min, max);
  if (now === was) return;
  await setAlertState(e.mac, now);
  if (now === 'ok') return; // only alert when entering below/above, not when leaving it

  // The background task has no GATT access, so it can't read a tank's
  // name itself — it reads back whatever the foreground app last learned
  // and cached here. Falls back to the MAC only if the app has never
  // successfully synced this tank's settings yet.
  const name = (await getTankName(e.mac)) || `Tank ${e.mac.slice(-5)}`;
  const title = now === 'below' ? `${name} is low` : `${name} is high`;
  const body =
    now === 'below'
      ? `Level ${e.adv.levelPercent}% dropped below your ${min}% alert threshold.`
      : `Level ${e.adv.levelPercent}% rose above your ${max}% alert threshold.`;
  await fireTankAlert(title, body);
}

TaskManager.defineTask(BACKGROUND_SCAN_TASK, async () => {
  try {
    // iOS: background scans without a service-UUID filter receive nothing
    // (our sensors advertise manufacturer data only), and iOS runs this task
    // inside the live app process, where the shared BLE manager is busy with
    // the foreground scan. Never touch BLE here on iOS.
    if (Platform.OS === 'ios') return BackgroundTask.BackgroundTaskResult.Success;
    // Any platform: if the app's own scan is already running in this
    // process, it's handling alerts — starting/stopping a second scan on the
    // shared manager would hijack and then kill it.
    if (isScanActive()) return BackgroundTask.BackgroundTaskResult.Success;

    const settings = await loadSettings();
    if (!settings.notificationsEnabled || !settings.notificationsPermitted) {
      return BackgroundTask.BackgroundTaskResult.Success; // nothing to do, not a failure
    }

    const ble = new TankMeshBle();

    await new Promise<void>((resolve) => {
      ble.init(
        (e) => {
          handleAdvert(e).catch(() => { /* one bad advert shouldn't kill the cycle */ });
        },
        () => { /* ignore status changes - nothing to show the user here */ },
      );
      ble.startScan().catch(() => resolve());
      setTimeout(() => {
        ble.stopScan();
        ble.destroy();
        resolve();
      }, SCAN_WINDOW_MS);
    });

    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

export async function registerBackgroundScan(): Promise<void> {
  // Not useful on iOS (see task comment) - also remove any registration an
  // earlier build left behind.
  if (Platform.OS === 'ios') {
    await unregisterBackgroundScan();
    return;
  }
  try {
    const already = await TaskManager.isTaskRegisteredAsync(BACKGROUND_SCAN_TASK);
    if (already) return;
    await BackgroundTask.registerTaskAsync(BACKGROUND_SCAN_TASK, {
      minimumInterval: 15, // MINUTES — the package's own floor regardless of a lower value
    });
  } catch {
    /* background task registration can fail on some OEM skins even with
       permissions granted — nothing actionable to show the user here, the
       foreground path still works as a fallback */
  }
}

export async function unregisterBackgroundScan(): Promise<void> {
  try {
    const already = await TaskManager.isTaskRegisteredAsync(BACKGROUND_SCAN_TASK);
    if (already) await BackgroundTask.unregisterTaskAsync(BACKGROUND_SCAN_TASK);
  } catch {
    /* ignore */
  }
}
