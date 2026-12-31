// TankMesh BLE central. Wraps react-native-ble-plx with:
//   * safe dynamic import so Expo Go doesn't crash
//   * passive scan for manufacturer 0xFFFF "TM" adverts
//   * on-demand connect() to read/write NameColor/Cal/Mesh/Diag characteristics
//
// UI code talks to this through the TankStore hook, never directly.

import { Platform, PermissionsAndroid } from 'react-native';
import {
  TANKMESH_SERVICE_UUID,
  TANKMESH_NAMECOLOR_UUID,
  TANKMESH_CAL_UUID,
  TANKMESH_MESH_UUID,
  TANKMESH_DIAG_UUID,
  TANKMESH_MFG_ID,
  TankCal,
  TankMesh,
} from '../types';
import {
  tryParseAdvAnyFormat,
  decodeNameColor,
  encodeNameColor,
  decodeCal,
  encodeCal,
  decodeMesh,
  encodeMesh,
  decodeDiag,
  ParsedAdv,
} from './protocol';

// Dynamically load the native module. If it's not present (Expo Go / web),
// the manager stays null and every call becomes a no-op — the UI falls back
// to demo mode.
let BleManager: any = null;
if (Platform.OS === 'android' || Platform.OS === 'ios') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-ble-plx');
    BleManager = mod?.BleManager ?? null;
  } catch {
    BleManager = null;
  }
}

// react-native-ble-plx v3 makes BleManager a SINGLETON: every
// `new BleManager()` returns the same native client. So two TankMeshBle
// instances (foreground store + background task) share one manager, one
// scan and one scan callback. Calling destroy() or stopDeviceScan() from
// one silently kills the other's scan. Track which instance owns the scan
// so nobody tears down someone else's.
let scanOwner: TankMeshBle | null = null;

/** True while some TankMeshBle instance has a live scan running. */
export function isScanActive(): boolean {
  return scanOwner !== null;
}

export type AdvEvent = {
  mac: string;
  rssi: number | null;
  adv: ParsedAdv;
};

export type TankMeshBleStatus =
  | 'unsupported'
  | 'idle'
  | 'requesting'
  | 'permission-denied'
  | 'powered-off'
  | 'scanning'
  | 'error';

export class TankMeshBle {
  private manager: any = null;
  private onAdv: ((e: AdvEvent) => void) | null = null;
  private onStatus: ((s: TankMeshBleStatus, msg?: string) => void) | null = null;
  private started = false;
  private wantScan = false;          // caller asked for scanning; survive BT power cycles
  private stateSub: any = null;      // permanent adapter-state listener

  get available(): boolean {
    return !!BleManager && (Platform.OS === 'android' || Platform.OS === 'ios');
  }

  init(
    onAdv: (e: AdvEvent) => void,
    onStatus: (s: TankMeshBleStatus, msg?: string) => void,
  ) {
    this.onAdv = onAdv;
    this.onStatus = onStatus;
    if (!this.available) {
      onStatus('unsupported', 'react-native-ble-plx not linked (Expo Go build)');
      return;
    }
    if (!this.manager) {
      try {
        this.manager = new BleManager();
      } catch (err: any) {
        // Native module registration fails in Expo Go — degrade gracefully.
        BleManager = null;
        this.manager = null;
        onStatus('unsupported', `BLE native module missing: ${err?.message ?? err}`);
      }
    }
    // Permanent adapter-state watcher. If Bluetooth is turned off (incl.
    // Airplane Mode) the OS kills any running scan and never restarts it,
    // so we must notice and resume ourselves when it comes back on.
    if (this.manager && !this.stateSub) {
      this.stateSub = this.manager.onStateChange((s: string) => {
        if (s === 'PoweredOff' || s === 'Resetting' || s === 'Unauthorized') {
          if (this.started) {
            this.started = false;
            if (scanOwner === this) scanOwner = null;
          }
          if (this.wantScan) {
            this.onStatus?.(s === 'Unauthorized' ? 'permission-denied' : 'powered-off');
          }
        } else if (s === 'PoweredOn') {
          if (this.wantScan && !this.started) this.beginScan();
        }
      }, false);
    }
  }

  private async ensureAndroidPermissions(): Promise<boolean> {
    if (Platform.OS !== 'android') return true;
    const perms: any[] = [];
    // Android 12+
    perms.push('android.permission.BLUETOOTH_SCAN');
    perms.push('android.permission.BLUETOOTH_CONNECT');
    // Legacy fine location fallback (Android < 12)
    perms.push(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
    const res = await PermissionsAndroid.requestMultiple(perms);
    const allGranted = Object.values(res).every(
      (v) => v === PermissionsAndroid.RESULTS.GRANTED,
    );
    return allGranted;
  }

  async startScan(): Promise<void> {
    if (!this.available || !this.manager) {
      this.onStatus?.('unsupported');
      return;
    }
    this.wantScan = true;
    if (this.started) return;
    this.onStatus?.('requesting');
    const ok = await this.ensureAndroidPermissions();
    if (!ok) {
      this.onStatus?.('permission-denied');
      return;
    }
    // If not powered on yet, the permanent state listener (set up in
    // init) starts the scan as soon as the adapter reports PoweredOn.
    const state = await this.manager.state();
    if (state !== 'PoweredOn') {
      if (state === 'PoweredOff') this.onStatus?.('powered-off');
      return;
    }
    this.beginScan();
  }

  /** Force a fresh scan, e.g. when the app returns to the foreground or the
   *  scan has gone quiet. Cheap and safe to call repeatedly. */
  async restartScan(): Promise<void> {
    if (!this.available || !this.manager) return;
    if (this.started) {
      try { this.manager.stopDeviceScan(); } catch { /* ignore */ }
      this.started = false;
      if (scanOwner === this) scanOwner = null;
    }
    await this.startScan();
  }

  private beginScan() {
    if (!this.manager || this.started) return;
    this.started = true;
    scanOwner = this;
    this.onStatus?.('scanning');
    // scan with null UUID filter — we filter by manufacturer bytes ourselves,
    // matches the ESP firmware which does the same.
    this.manager.startDeviceScan(
      null,
      { allowDuplicates: true, scanMode: 2 /* low latency */ },
      (error: any, device: any) => {
        if (error) {
          // The native scan has ended; let restart/state logic bring it back.
          this.started = false;
          if (scanOwner === this) scanOwner = null;
          this.onStatus?.('error', String(error?.message ?? error));
          return;
        }
        if (!device) return;
        const mfgB64 = device.manufacturerData;
        if (!mfgB64) return;
        const adv = tryParseAdvAnyFormat(mfgB64);
        if (!adv) return;
        this.onAdv?.({
          mac: device.id,
          rssi: device.rssi ?? null,
          adv,
        });
      },
    );
  }

  stopScan() {
    this.wantScan = false;
    if (this.manager && this.started) {
      // Only stop the shared native scan if it's actually ours.
      if (scanOwner === this) {
        try { this.manager.stopDeviceScan(); } catch { /* ignore */ }
        scanOwner = null;
      }
      this.started = false;
    }
  }

  destroy() {
    this.stopScan();
    if (this.stateSub) {
      try { this.stateSub.remove(); } catch { /* ignore */ }
      this.stateSub = null;
    }
    // Do NOT call manager.destroy(): the manager is a process-wide singleton
    // (ble-plx v3) and destroying it kills every other user's scan and
    // connections. Just drop our reference.
    this.manager = null;
  }

  // Bundle a fetch + optional writes into one connection, mirroring the
  // Arduino performBleAction() function.
  async syncTank(
    mac: string,
    opts: {
      writeNameColor?: { name: string; colorRGB: number };
      writeCal?: TankCal;
      writeMesh?: TankMesh;
    } = {},
  ): Promise<{
    name?: string;
    colorRGB?: number;
    cal?: TankCal;
    mesh?: TankMesh;
    diag?: ReturnType<typeof decodeDiag>;
  }> {
    if (!this.available || !this.manager) throw new Error('BLE unsupported');
    // Stop scanning during connect to reduce radio contention.
    const wasScanning = this.wantScan;
    this.stopScan();

    let device: any = null;
    try {
      device = await this.manager.connectToDevice(mac, { timeout: 8000 });
      await device.discoverAllServicesAndCharacteristics();

      // Writes first, so subsequent reads reflect the new state.
      if (opts.writeNameColor) {
        await device.writeCharacteristicWithResponseForService(
          TANKMESH_SERVICE_UUID,
          TANKMESH_NAMECOLOR_UUID,
          encodeNameColor(opts.writeNameColor.name, opts.writeNameColor.colorRGB),
        );
        await sleep(150);
      }
      if (opts.writeCal) {
        await device.writeCharacteristicWithResponseForService(
          TANKMESH_SERVICE_UUID,
          TANKMESH_CAL_UUID,
          encodeCal(opts.writeCal),
        );
        await sleep(150);
      }
      if (opts.writeMesh) {
        await device.writeCharacteristicWithResponseForService(
          TANKMESH_SERVICE_UUID,
          TANKMESH_MESH_UUID,
          encodeMesh(opts.writeMesh),
        );
        await sleep(150);
      }

      const [nc, cal, mesh, diag] = await Promise.all([
        safeRead(device, TANKMESH_NAMECOLOR_UUID),
        safeRead(device, TANKMESH_CAL_UUID),
        safeRead(device, TANKMESH_MESH_UUID),
        safeRead(device, TANKMESH_DIAG_UUID),
      ]);

      const result: any = {};
      if (nc)   { const p = decodeNameColor(nc); result.name = p.name; result.colorRGB = p.colorRGB; }
      if (cal)  { result.cal  = decodeCal(cal); }
      if (mesh) { result.mesh = decodeMesh(mesh); }
      if (diag) { result.diag = decodeDiag(diag); }
      return result;
    } finally {
      if (device) {
        try { await device.cancelConnection(); } catch { /* ignore */ }
      }
      if (wasScanning) {
        this.wantScan = true;
        this.beginScan();
      }
    }
  }
}

async function safeRead(device: any, uuid: string): Promise<string | null> {
  try {
    const c = await device.readCharacteristicForService(TANKMESH_SERVICE_UUID, uuid);
    return c?.value ?? null;
  } catch {
    return null;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// Re-export the manufacturer ID for anyone that might advertise-emulate a
// fake sensor for testing.
export { TANKMESH_MFG_ID };
