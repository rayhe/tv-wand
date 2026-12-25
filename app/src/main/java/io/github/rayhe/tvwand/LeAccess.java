package io.github.rayhe.tvwand;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Bluetooth LE on a device that has it but does not say so.
 *
 * Android hands an app its Bluetooth LE service only on a device that declares
 * the feature android.hardware.bluetooth_le. A Meta Portal (Android 9) leaves
 * the declaration out. Its radio does LE and its GATT service is running, but
 * the system's Bluetooth manager never binds that service, so it has none to
 * give: every startScan fails SCAN_FAILED_INTERNAL_ERROR and connectGatt
 * returns null. portal_issue.md has the detail.
 *
 * The GATT service is an ordinary exported service of the Bluetooth app, so
 * this binds it directly and gives the adapter a stand-in for the Bluetooth
 * manager: one that answers getBluetoothGatt() with the service just bound and
 * passes every other call through. BluetoothLeScanner and connectGatt then work
 * as they do on any other device, and nothing else in the app knows.
 *
 * This reaches into Android's internals (a private field and two interfaces
 * that are not in the SDK), so it is only tried where the standard way cannot
 * work, and every step that fails leaves things as they were. It was written
 * for, and tested on, Android 9. Android 11 and later close the door used here
 * to reach those internals; a device that new and still missing the feature
 * would need the relay.
 *
 * Everything here runs on the main thread.
 */
@SuppressLint({"PrivateApi", "DiscouragedPrivateApi", "SoonBlockedPrivateApi"})
final class LeAccess {
    interface Then {
        /** @param usable whether Bluetooth LE can be reached now */
        void done(boolean usable);
    }

    private static final String TAG = "WandCircle";
    private static final String GATT = "android.bluetooth.IBluetoothGatt";
    private static final long WAIT_MS = 8_000;
    private static final int MOST_SCANS = 32; // numbers the Bluetooth stack has to give
    private static final int LEFTOVERS = 4; // more than have been seen under one number

    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final List<Then> waiting = new ArrayList<>();
    private static Context app;
    private static Object real; // the system's Bluetooth manager, as the adapter first held it
    private static volatile Object gatt; // the GATT service, or null while the Bluetooth app is down
    private static boolean standing; // the adapter holds the stand-in
    private static boolean bound;
    private static boolean opened; // non-SDK members have been asked for
    private static boolean hopeless; // it cannot be done on this device; stop trying

    private LeAccess() {
    }

    /** Whether this device keeps Bluetooth LE from apps although it has Bluetooth. */
    static boolean needed(Context ctx, BluetoothAdapter adapter) {
        return adapter != null
                && !ctx.getPackageManager().hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE);
    }

    /** Reach the GATT service, then call back. Safe to call again at any time. */
    static void open(Context ctx, BluetoothAdapter adapter, Then then) {
        if (hopeless) {
            then.done(false);
            return;
        }
        if (gatt != null && standing) {
            then.done(true);
            return;
        }
        waiting.add(then);
        main.postDelayed(() -> {
            if (waiting.remove(then)) {
                Log.i(TAG, "le: the GATT service has not answered");
                then.done(false);
            }
        }, WAIT_MS);
        if (bound) return; // the answer is on its way
        app = ctx.getApplicationContext();
        try {
            if (!opened) {
                opened = true;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) openNonSdk();
            }
            if (real == null) {
                Field field = managerField();
                real = field.get(adapter);
            }
            if (!standing && real.getClass().getMethod("getBluetoothGatt").invoke(real) != null) {
                Log.i(TAG, "le: the system hands out its GATT service after all");
                answer(true);
                return;
            }
            Intent intent = gattService();
            if (intent == null) {
                Log.i(TAG, "le: this device has no GATT service to bind");
                giveUp();
                return;
            }
            // No BIND_AUTO_CREATE: the Bluetooth app starts and stops this
            // service with the radio, and this binding should not hold it up.
            bound = app.bindService(intent, new Link(adapter), 0);
            if (!bound) {
                Log.i(TAG, "le: the GATT service refused the binding");
                giveUp();
            }
        } catch (Exception | LinkageError e) {
            Log.i(TAG, "le: cannot reach Bluetooth LE here: " + e);
            giveUp();
        }
    }

    /**
     * The number the Bluetooth service gave this scan, or -1 if that cannot be told.
     * Ask before stopping it, for sweep().
     */
    static int scanNumber(BluetoothLeScanner scanner, ScanCallback callback) {
        if (!standing || scanner == null) return -1;
        try {
            Field clients = BluetoothLeScanner.class.getDeclaredField("mLeScanClients");
            clients.setAccessible(true);
            Object client = ((Map<?, ?>) clients.get(scanner)).get(callback);
            if (client == null) return -1;
            Field number = client.getClass().getDeclaredField("mScannerId");
            number.setAccessible(true);
            return number.getInt(client);
        } catch (Exception | LinkageError e) {
            Log.i(TAG, "le: cannot tell the scan's number: " + e);
            return -1;
        }
    }

    /**
     * Clear away what earlier scans left behind under a scan's number, which has
     * just been stopped.
     *
     * Android 9's Bluetooth service keeps a list of who is scanning, and an app
     * that is killed while it scans (every update does that) can stay in it. The
     * number is then given out again, and the service, which looks a number up
     * by taking the first entry that has it, hands everything it hears to the
     * dead one. Stopping a scan also takes the first entry away, not one's own;
     * so with two such leftovers each new scan inherits the entry of the one
     * before it, and the app stays deaf for as long as it runs, with nothing
     * failing anywhere. Asking again for the number to be forgotten removes the
     * rest. Asking once too often does nothing.
     */
    static void sweep(int number) {
        Object service = gatt;
        if (number <= 0 || service == null) return;
        try {
            Method forget = Class.forName(GATT).getMethod("unregisterScanner", int.class);
            for (int i = 0; i < LEFTOVERS; i++) forget.invoke(service, number);
        } catch (Exception | LinkageError e) {
            Log.i(TAG, "le: cannot clear old scans: " + e);
        }
    }

    /**
     * Close every scan that nobody is listening to any more, except `mine` (or 0).
     *
     * A scan left open by an app that was killed keeps the radio at whatever
     * strength it asked for, and the service goes on handling all it hears.
     * Nothing else can scan on a device like this one, so any scan that is not
     * the one running here is such a leftover. Closing one that does not exist
     * does nothing.
     */
    static void closeOthers(int mine) {
        Object service = gatt;
        if (!standing || service == null) return;
        try {
            Method stop = Class.forName(GATT).getMethod("stopScan", int.class);
            for (int n = 1; n <= MOST_SCANS; n++) if (n != mine) stop.invoke(service, n);
        } catch (Exception | LinkageError e) {
            Log.i(TAG, "le: cannot close old scans: " + e);
        }
    }

    private static void giveUp() {
        hopeless = true;
        answer(false);
    }

    private static void answer(boolean usable) {
        List<Then> all = new ArrayList<>(waiting);
        waiting.clear();
        for (Then then : all) then.done(usable);
    }

    /** The Bluetooth app's GATT service: a system app's, never some other app's that claims the name. */
    private static Intent gattService() {
        Intent intent = new Intent(GATT);
        for (ResolveInfo found : app.getPackageManager().queryIntentServices(intent, 0)) {
            ServiceInfo service = found.serviceInfo;
            if (service == null || !service.exported || service.applicationInfo == null) continue;
            if ((service.applicationInfo.flags & ApplicationInfo.FLAG_SYSTEM) == 0) continue;
            return intent.setComponent(new ComponentName(service.packageName, service.name));
        }
        return null;
    }

    private static Field managerField() throws NoSuchFieldException {
        Field field = BluetoothAdapter.class.getDeclaredField("mManagerService");
        field.setAccessible(true);
        return field;
    }

    private static final class Link implements ServiceConnection {
        private final BluetoothAdapter adapter;

        Link(BluetoothAdapter adapter) {
            this.adapter = adapter;
        }

        @Override
        public void onServiceConnected(ComponentName name, IBinder service) {
            try {
                gatt = Class.forName(GATT + "$Stub").getMethod("asInterface", IBinder.class)
                        .invoke(null, service);
                if (!standing) standIn(adapter);
                Log.i(TAG, "le: reached the GATT service of " + name.getPackageName());
                answer(true);
            } catch (Exception | LinkageError e) {
                Log.i(TAG, "le: cannot use the GATT service: " + e);
                gatt = null;
                release(this);
                giveUp();
            }
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            // The Bluetooth app went away. If it comes back, so does the connection.
            gatt = null;
        }

        @Override
        public void onBindingDied(ComponentName name) {
            // Bluetooth was turned off, which ends the service for good. The
            // next open(), when the radio is back, binds the new one.
            gatt = null;
            release(this);
        }

        @Override
        public void onNullBinding(ComponentName name) {
            Log.i(TAG, "le: the GATT service gave no interface");
            release(this);
            giveUp();
        }
    }

    private static void release(ServiceConnection link) {
        if (!bound) return;
        bound = false;
        try {
            app.unbindService(link);
        } catch (RuntimeException ignored) {
            // already gone
        }
    }

    /** Give the adapter a Bluetooth manager that knows where the GATT service is. */
    private static void standIn(BluetoothAdapter adapter) throws Exception {
        Class<?> type = Class.forName("android.bluetooth.IBluetoothManager");
        final Object system = real;
        Object stand = Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type},
                (proxy, method, args) -> {
                    if ("getBluetoothGatt".equals(method.getName())) return gatt;
                    try {
                        return method.invoke(system, args);
                    } catch (InvocationTargetException e) {
                        throw e.getCause() == null ? e : e.getCause();
                    }
                });
        managerField().set(adapter, stand);
        standing = true;
        try {
            // A scanner made before now would still ask the system's manager.
            Field scanner = BluetoothAdapter.class.getDeclaredField("sBluetoothLeScanner");
            scanner.setAccessible(true);
            scanner.set(null, null);
        } catch (NoSuchFieldException ignored) {
            // not kept there on this version
        }
    }

    /**
     * Android 9 and 10 refuse an app's reflection on members outside the SDK,
     * but not the platform's own, so the request to lift that goes through the
     * platform's reflection.
     */
    private static void openNonSdk() throws Exception {
        Method forName = Class.class.getDeclaredMethod("forName", String.class);
        Method find = Class.class.getDeclaredMethod("getDeclaredMethod", String.class, Class[].class);
        Class<?> vm = (Class<?>) forName.invoke(null, "dalvik.system.VMRuntime");
        Method runtime = (Method) find.invoke(vm, "getRuntime", null);
        Method exempt = (Method) find.invoke(vm, "setHiddenApiExemptions", new Class<?>[] {String[].class});
        // Only what is used here, not everything.
        exempt.invoke(runtime.invoke(null), new Object[] {new String[] {
                "Landroid/bluetooth/BluetoothAdapter;",
                "Landroid/bluetooth/IBluetoothManager",
                "Landroid/bluetooth/IBluetoothGatt",
                "Landroid/bluetooth/le/BluetoothLeScanner",
        }});
    }
}
