# Portal does not declare `android.hardware.bluetooth_le`, so apps cannot use Bluetooth LE

A bug report for Meta. Everything below was observed on one Portal+; the commands are there so it
can be checked on any other. No serial number, Bluetooth address or account detail is included.

## Summary

The Portal's Android build has a working Bluetooth LE radio and a running GATT service, but it
does not declare the system feature `android.hardware.bluetooth_le`. On Android 9 the system's
Bluetooth manager hands the GATT service to apps only when that feature is declared. So on a
Portal every Bluetooth LE call an app makes through the public SDK fails: `startScan` reports
`SCAN_FAILED_INTERNAL_ERROR` and `connectGatt` returns `null`. Nothing tells the app why.

Declaring the feature is a one-line change to a permissions file the build already ships.

## Device and build

| | |
| --- | --- |
| Model | Portal+ (`ro.product.device` = `aloha`, `ro.product.name` = `aloha_prod`) |
| Android | 9 (API 28), security patch 2019-08-01 |
| Build | `PKQ1.191202.001.1041552900018050`, `user` / `prod-keys`, built 2026-10-29 |
| Fingerprint | `Facebook/aloha_prod/aloha:9/PKQ1.191202.001/1041552900018050:user/prod-keys` |
| Portal software | launcher `1207.0.0.0.5`; features `com.facebook.portal.sdk=1206`, `com.facebook.portal.apps.1206.0.0.0.62` |
| Platform | `msm8998`, Bluetooth library `libbluetooth_qti.so` |
| Observed | 2026-12-13 and 2026-12-19 |

Other Portal models were not tested.

## Steps to reproduce

1. Install any app that holds `BLUETOOTH`, `BLUETOOTH_ADMIN` and `ACCESS_FINE_LOCATION` (granted)
   and runs this, with Bluetooth on and Location on:

   ```java
   BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();   // not null, isEnabled() is true

   adapter.getBluetoothLeScanner().startScan(new ScanCallback() {
       @Override public void onScanResult(int type, ScanResult result) { Log.i("repro", "heard " + result); }
       @Override public void onScanFailed(int errorCode) { Log.e("repro", "scan failed " + errorCode); }
   });

   BluetoothGatt gatt = adapter.getRemoteDevice("AA:BB:CC:DD:EE:FF")     // any LE peripheral's address
           .connectGatt(context, false, new BluetoothGattCallback() { }, BluetoothDevice.TRANSPORT_LE);
   Log.i("repro", "connectGatt returned " + gatt);
   ```

2. Read the log.

## Expected

The scan reports nearby LE advertisers, and `connectGatt` returns a `BluetoothGatt` that goes on to
connect, as on any Android 9 device with an LE radio.

## Actual

- `onScanFailed(3)` (`SCAN_FAILED_INTERNAL_ERROR`) within about 100 ms, every time, for every
  combination of scan mode, filter and legacy setting. `onScanResult` is never called.
- `connectGatt` returns `null`, for a direct and for a background (`autoConnect`) connection.
- `adb shell dumpsys bluetooth_manager` shows `0 BLE apps registered` and no scanner: the request
  never reaches the Bluetooth stack.
- `BluetoothAdapter.startDiscovery()` runs but reports only BR/EDR devices.

## Cause

The feature is not declared:

```console
$ adb shell pm list features | grep -i bluetooth
feature:android.hardware.bluetooth

$ adb shell "grep -n 'hardware.bluetooth' /vendor/etc/permissions/*.xml"
/vendor/etc/permissions/aloha_core_hardware.xml:35:    <feature name="android.hardware.bluetooth" />
/vendor/etc/permissions/default_features.xml:26:    <feature name="android.hardware.bluetooth" />

$ adb shell ls /system/etc/permissions/android.hardware.bluetooth_le.xml /vendor/etc/permissions/android.hardware.bluetooth_le.xml
ls: ... No such file or directory
```

and in Android 9 that decides whether apps get the GATT service. The paths are in
`platform/frameworks/base` at tag `android-9.0.0_r1`:

1. [`services/core/java/com/android/server/BluetoothManagerService.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-9.0.0_r1/services/core/java/com/android/server/BluetoothManagerService.java),
   `bluetoothStateChangeHandler`: when the adapter reaches `STATE_BLE_ON`, the service binds
   `IBluetoothGatt` only if `hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)` is true.
   Otherwise it goes straight on to `continueFromBleOnState()`. This is the only place the file
   binds the GATT service, so `mBluetoothGatt` stays null and `getBluetoothGatt()` returns null.
2. [`core/java/android/bluetooth/le/BluetoothLeScanner.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-9.0.0_r1/core/java/android/bluetooth/le/BluetoothLeScanner.java),
   `startScan`: a null `getBluetoothGatt()` is answered with `SCAN_FAILED_INTERNAL_ERROR`.
3. [`core/java/android/bluetooth/BluetoothDevice.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-9.0.0_r1/core/java/android/bluetooth/BluetoothDevice.java),
   `connectGatt`: a null `getBluetoothGatt()` makes it return null (the code comments it as BLE
   not being supported).

Those are exactly the two failures seen.

## The radio and the stack do support LE

The adapter comes up through the LE states, and the GATT service is running:

```console
$ adb shell dumpsys bluetooth_manager
  enabled: true
  state: ON
  ...
AdapterState:
 ... dest=TurningBleOnState what=3(0x3) BLE_TURN_ON
 ... dest=BleOnState what=7(0x7) BLE_STARTED
 ... dest=TurningOnState what=1(0x1) USER_TURN_ON
 ... dest=OnState what=5(0x5) BREDR_STARTED
  ...
Profile: GattService

$ adb shell 'dumpsys activity services com.android.bluetooth | grep gatt'
  * ServiceRecord{... u0 com.android.bluetooth/.gatt.GattService}
```

And it works when the missing step is supplied by hand. A test app bound
`com.android.bluetooth/.gatt.GattService` itself (it is exported, with no permission on it) and
gave that binder to the adapter in place of the null one. With no other change, the same public
SDK calls as in the steps above then worked on the same Portal:

| Call | Result |
| --- | --- |
| `startScan`, 70 s | 4,693 advertisements from 116 devices |
| `connectGatt` to an advertising LE peripheral | connected, status 0 |
| `discoverServices` | 5 services, status 0, about 1.5 s |
| `requestMtu(517)` | MTU 247, status 0 |
| PHY | updated to LE 2M both ways |
| CCCD write, characteristic read, notifications | all status 0; notifications arrive |
| Connection | held until closed; interval 11.25 ms |

So the only thing between an app and Bluetooth LE on this device is the feature declaration.

## Impact

- No third-party or sideloaded app can use a Bluetooth LE accessory on a Portal: controllers,
  sensors, toys, beacons, hearing devices, anything that is LE only.
- The failure is opaque. `BluetoothAdapter` exists and is enabled, the permissions are granted, and
  the app is told only that there was an "internal error". An app that checks
  `hasSystemFeature(FEATURE_BLUETOOTH_LE)` first is told the device has no LE at all, which is not
  true of the hardware.
- The build declares `android.software.companion_device_setup`, whose device discovery includes LE
  scanning.
- For reference, the Android 9 Compatibility Definition, section 7.4.3, requirement [C-3-1], says
  that a device with Bluetooth Low Energy "MUST declare the hardware feature
  `android.hardware.bluetooth_le`".

We do not know whether leaving the feature out was intended. If it was, it would help to have that
documented, since the hardware and the service are otherwise fully present.

## Also worth knowing: a killed scanner makes later scans deaf

Declaring the feature would let apps scan, and they would then meet a fault in Android 9's own
Bluetooth app. We saw it on this Portal through the workaround below.

If an app dies while it is scanning, its entry can stay in the service's scanner list after its number
has been released. The next scan can be given the same number. `ContextMap.getById()` and
`ContextMap.remove()` both take the first entry with that number, so results go to the dead entry, and
stopping the new scan removes the old entry instead of the new one. The new scan reports success,
`dumpsys bluetooth_manager` counts results for it, and `onScanResult` is never called. With two or more
such entries it does not recover by restarting the scan, because each scan inherits the entry of the
one before it. Here an app stayed deaf for nearly 17 hours like that.

One more `IBluetoothGatt.unregisterScanner(id)` for the same number clears it at once. The relevant
source is [`ContextMap.java`](https://android.googlesource.com/platform/packages/apps/Bluetooth/+/refs/tags/android-9.0.0_r1/src/com/android/bluetooth/gatt/ContextMap.java)
and `GattService.unregisterScanner`.

## And: a full-strength scan overruns the Bluetooth service

With about 55 LE devices in range, one `SCAN_MODE_LOW_LATENCY` scan keeps a thread of
`com.android.bluetooth` at 100% of a core, and it still handles only around 50 advertisements a
second. We measured the delay by the time from `startScan` to `onScannerRegistered`: 8 seconds after
16 seconds of scanning, and 4.5 minutes after 10 minutes. From then on every `startScan` fails with
`SCAN_FAILED_APPLICATION_REGISTRATION_FAILED`, because the framework waits only 2 seconds for the
answer, and connections are reported minutes after they were made. It recovers once the scan is
stopped and the queue has drained. `SCAN_MODE_LOW_POWER` uses about 20% of a core.

## Suggested fix

Declare the feature. Either add one line beside the existing Bluetooth line in
`/vendor/etc/permissions/aloha_core_hardware.xml`:

```xml
<feature name="android.hardware.bluetooth" />
<feature name="android.hardware.bluetooth_le" />
```

or ship AOSP's `frameworks/native/data/etc/android.hardware.bluetooth_le.xml` into
`/vendor/etc/permissions/` with `PRODUCT_COPY_FILES`, as other Android 9 devices do.

To confirm the fix: `pm list features` shows `android.hardware.bluetooth_le`, and the code in the
steps above scans and connects.

## Workaround we use meanwhile

[`LeAccess.java`](app/src/main/java/io/github/rayhe/tvwand/LeAccess.java) does what the test app
did: on a device that has Bluetooth but does not declare LE, it binds the Bluetooth app's GATT
service and stands in for the manager's `getBluetoothGatt()`. It works on this build, but it
depends on a private field and on interfaces outside the SDK, so it is not something an app should
have to do, and it would stop working from Android 11 on, which closes the way it reaches them.
