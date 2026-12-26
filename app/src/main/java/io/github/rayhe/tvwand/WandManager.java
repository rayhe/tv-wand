package io.github.rayhe.tvwand;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothStatusCodes;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;
import android.os.SystemClock;
import android.util.Log;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Finds every Magic Caster Wand in range and keeps it connected.
 *
 * Scanning never stops while the app is in front, so a wand that wakes up
 * (or comes back after sleeping) is picked up within a second or two. A scan
 * can go deaf without anything failing, so it is watched: something is always
 * advertising somewhere near, and silence means a fresh scan is due.
 * Where a device has Bluetooth LE but keeps it from apps (a Meta Portal),
 * LeAccess reaches it first; the rest is the same everywhere.
 * Connections are opened one at a time, because most Bluetooth stacks fail
 * concurrent connectGatt() calls. Each wand has its own operation queue,
 * because Android allows only one outstanding GATT operation per connection.
 *
 * All state lives on the main thread; GATT callbacks hop onto it.
 */
@SuppressLint("MissingPermission") // MainActivity holds the permissions before start()
final class WandManager {
    interface Listener {
        void onStatus(String code, String text);
        void onFound(String id, String name);
        void onConnected(String id, String name);
        void onDisconnected(String id);
        void onNotify(String id, byte[] value);
        void onBattery(String id, int level);
    }

    static final UUID SERVICE = UUID.fromString("57420001-587e-48a0-974c-544d6163c577");
    static final UUID COMMAND = UUID.fromString("57420002-587e-48a0-974c-544d6163c577");
    static final UUID NOTIFY = UUID.fromString("57420003-587e-48a0-974c-544d6163c577");
    static final UUID BATTERY_SERVICE = UUID.fromString("0000180f-0000-1000-8000-00805f9b34fb");
    static final UUID BATTERY_LEVEL = UUID.fromString("00002a19-0000-1000-8000-00805f9b34fb");
    static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    static final String NAME_PREFIX = "MCW-";
    private static final String TAG = "WandCircle";

    private static final int MAX_WANDS = 16; // a controller's LE link limit is lower; a relay's is not
    private static final int MTU = 517; // IMU packets are longer than the default 23-byte MTU allows
    private static final long CONNECT_TIMEOUT_MS = 15_000;
    private static final long OP_TIMEOUT_MS = 3_000;
    private static final long RETRY_COOLDOWN_MS = 3_000;
    // Android demotes scans running past 30 minutes; restarting well before that keeps them live.
    private static final long SCAN_RESTART_MS = 10 * 60_000;
    private static final long SCAN_RETRY_MS = 5_000;
    // A wand that has failed this many times in a row is tried on quietly: the
    // page hears of it again only once it is ready.
    private static final int NOT_ANSWERING = 5;
    private static final long WATCH_MS = 1_000;
    private static final long DEAF_MS = 4_000; // hearing nobody at all for this long is not normal
    private static final long GENTLE_DEAF_MS = 12_000; // for a gentle scan, which listens half a second in five
    private static final long DEAF_MAX_MS = 5 * 60_000; // unless it goes on: then there is nobody to hear
    private static final long PENDING_MS = 4_000; // a waiting connection should have taken an awake wand by now
    private static final long GAP_MS = 5_000; // adverts further apart than this are not one waking
    private static final long ALIVE_MS = 4_000; // a wand that is there answers within this
    private static final long PING_AGAIN_MS = 60_000;
    // Starting a scan takes a few milliseconds. This long means the Bluetooth service is behind with its work.
    private static final long SLOW_START_MS = 700;
    private static final long CATCH_UP_MS = 20_000;
    // A wand that comes and goes this fast, this many times in a row, has something wrong with it.
    private static final long FAINT_MS = 45_000;
    private static final int FAINTS = 3;
    private static final long QUIET_RETRY_MS = 20_000;

    private final Context ctx;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final BluetoothAdapter adapter;
    /**
     * Scan gently: a tenth of the time instead of all of it. A Portal's
     * Bluetooth service needs some 20 ms for everything it hears, whoever sent
     * it, and with fifty devices about a full-strength scan brings in half as
     * much again as it can handle. It falls minutes behind, and then answers
     * nothing in time: no scan can start and no wand connect. A wand calls ten
     * times a second, so a gentle scan still finds one within five seconds, and
     * one that is remembered does not need the scan at all.
     */
    private final boolean gentle;

    private final Map<String, Wand> wands = new LinkedHashMap<>();
    private final ArrayDeque<Wand> connectQueue = new ArrayDeque<>();
    private final Map<String, Long> retryAfter = new HashMap<>();
    private final Map<String, Integer> failures = new HashMap<>(); // attempts in a row that did not get to ready
    private final Map<String, Integer> faints = new HashMap<>(); // visits in a row that were over at once
    private Wand connecting;
    private boolean running;
    private boolean scanning;
    private boolean receiverRegistered;

    /**
     * Wands to reach by address where scanning does not work (some Android TV
     * boxes scan badly or not at all).
     *
     * A Meta Portal scans like anything else once LeAccess has reached its
     * Bluetooth LE, but its scans have gone deaf before now, so there every
     * wand that has been in the circle is remembered here: a second way in.
     *
     * These use a background connection (autoConnect), for two reasons. It
     * waits for as long as it takes for the wand to wake up, where a direct
     * connect gives up after a few seconds. And for an address the stack has
     * never seen in a scan, a direct connect assumes a public address and never
     * reaches a wand (they use static random ones), while a background
     * connection takes the address type from the address itself.
     */
    private final Set<String> known = new LinkedHashSet<>();

    private static final String PREFS = MainActivity.PREFS;
    private static final String PREF_KNOWN = "knownWands";
    private static final long KNOWN_PUMP_MS = 10_000;
    private static final long KNOWN_RETRY_MS = 2_000;
    private static final int KNOWN_MAX = 8;

    WandManager(Context ctx, Listener listener) {
        this.ctx = ctx.getApplicationContext();
        this.listener = listener;
        BluetoothManager bm = ctx.getSystemService(BluetoothManager.class);
        this.adapter = bm == null ? null : bm.getAdapter();
        this.gentle = LeAccess.needed(ctx, adapter);
        known.addAll(ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getStringSet(PREF_KNOWN, Collections.emptySet()));
    }

    /** Remember a wand's address (AA:BB:CC:DD:EE:FF) and connect to it now. */
    void addKnown(String mac) {
        if (mac == null) return;
        String id = mac.trim().toUpperCase(Locale.US);
        if (!id.matches("([0-9A-F]{2}:){5}[0-9A-F]{2}")) {
            listener.onStatus("bad-address", "Not a Bluetooth address: " + mac);
            return;
        }
        if (known.add(id)) saveKnown();
        listener.onStatus("known-wand", "Waiting for wand " + id);
        if (running) pumpKnown();
    }

    private void saveKnown() {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putStringSet(PREF_KNOWN, new LinkedHashSet<>(known)).apply(); // a copy: prefs keep the instance
    }

    /** This wand has been in the circle. Where scans are not to be trusted, wait for it by address from now on. */
    private void remember(String id) {
        if (!gentle || !known.add(id)) return;
        for (String old : new ArrayList<>(known)) {
            if (known.size() <= KNOWN_MAX) break;
            if (!wands.containsKey(old) || !wands.get(old).linked) known.remove(old);
        }
        saveKnown();
    }

    Set<String> knownWands() {
        return new LinkedHashSet<>(known);
    }

    boolean bluetoothAvailable() {
        // Some devices (Meta Portal, for one) run a full BLE stack without
        // declaring android.hardware.bluetooth_le, so the adapter is the test.
        // LeAccess gets at the stack on those.
        return adapter != null;
    }

    boolean bluetoothEnabled() {
        return adapter != null && adapter.isEnabled();
    }

    void start() {
        if (running || adapter == null) return;
        running = true;
        IntentFilter f = new IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ctx.registerReceiver(stateReceiver, f, Context.RECEIVER_NOT_EXPORTED);
        } else {
            ctx.registerReceiver(stateReceiver, f);
        }
        receiverRegistered = true;
        if (adapter.isEnabled()) begin();
    }

    /** Look for wands, reaching Bluetooth LE first on a device that keeps it from apps. */
    private void begin() {
        if (!LeAccess.needed(ctx, adapter)) {
            startScan();
            pumpKnown();
            return;
        }
        LeAccess.open(ctx, adapter, usable -> {
            if (!running || !adapter.isEnabled()) return;
            if (!usable) Log.i(TAG, "probe: Bluetooth LE could not be reached; scanning will say so");
            if (!scanning) LeAccess.closeOthers(0); // what an earlier run of this app left open
            startScan();
            pumpKnown();
        });
    }

    void stop() {
        if (!running) return;
        running = false;
        if (receiverRegistered) {
            ctx.unregisterReceiver(stateReceiver);
            receiverRegistered = false;
        }
        stopScan();
        dropAll();
        main.removeCallbacksAndMessages(null);
    }

    /**
     * Keep a background connection pending for every remembered wand that is
     * not connected. They do not queue behind one another: the controller
     * holds them all and connects whichever wand advertises.
     */
    private void pumpKnown() {
        main.removeCallbacks(knownPump);
        if (!running || !adapter.isEnabled()) return;
        main.postDelayed(knownPump, KNOWN_PUMP_MS);
        for (String id : known) {
            if (wands.size() >= MAX_WANDS) return;
            if (wands.containsKey(id)) continue;
            Long after = retryAfter.get(id);
            if (after != null && SystemClock.elapsedRealtime() < after) continue;
            BluetoothDevice device;
            try {
                device = adapter.getRemoteDevice(id);
            } catch (IllegalArgumentException e) {
                continue;
            }
            Wand w = new Wand(device, NAME_PREFIX + id.replace(":", "").substring(8),
                    notAnswering(id) ? QUIET_RETRY_MS : KNOWN_RETRY_MS, true);
            Log.i(TAG, "probe: waiting for known wand " + id);
            wands.put(id, w);
            w.connect();
        }
    }

    private final Runnable knownPump = this::pumpKnown;

    /** Re-announce connected wands, for a page that just (re)loaded. */
    void replay() {
        for (Wand w : wands.values()) if (w.ready) w.announce();
    }

    void write(String id, byte[] bytes) {
        Wand w = wands.get(id);
        if (w != null && w.ready) w.enqueueWrite(bytes);
    }

    void disconnect(String id) {
        Wand w = wands.get(id);
        if (w != null) w.release();
    }

    private boolean notAnswering(String id) {
        Integer n = failures.get(id);
        return n != null && n >= NOT_ANSWERING;
    }

    // ---------- Scanning ----------

    /**
     * Scan configurations to try in order. Some stacks reject a filterless
     * low-latency scan with SCAN_FAILED_INTERNAL_ERROR and accept something
     * else, so fall through until one starts.
     */
    private static final int[][] VARIANTS = {
            {ScanSettings.SCAN_MODE_LOW_LATENCY, 0, 1},
            {ScanSettings.SCAN_MODE_LOW_POWER, 0, 1},
            {ScanSettings.SCAN_MODE_LOW_LATENCY, 1, 1},
            {ScanSettings.SCAN_MODE_BALANCED, 0, 1},
            {ScanSettings.SCAN_MODE_LOW_LATENCY, 0, 0},
    };
    private int variant;
    private int scanFailures;
    private long scanSince;
    private long heardAt; // when anything at all was last heard, wand or not
    private long deafAfter;

    private void startScan() {
        if (!running || scanning || !adapter.isEnabled()) return;
        BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) {
            Log.i(TAG, "probe: no BluetoothLeScanner yet");
            main.postDelayed(this::startScan, SCAN_RETRY_MS);
            return;
        }
        int[] v = VARIANTS[variant % VARIANTS.length].clone();
        if (gentle) v[0] = ScanSettings.SCAN_MODE_LOW_POWER;
        ScanSettings settings = new ScanSettings.Builder()
                .setScanMode(v[0])
                .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES)
                .setLegacy(v[2] == 1)
                .build();
        List<ScanFilter> filters = null;
        if (v[1] == 1) {
            filters = new ArrayList<>();
            filters.add(new ScanFilter.Builder().setServiceUuid(new ParcelUuid(SERVICE)).build());
        }
        Log.i(TAG, "probe: startScan variant=" + variant + " mode=" + v[0]
                + " filters=" + v[1] + " legacy=" + v[2]
                + " offloadFilters=" + adapter.isOffloadedFilteringSupported()
                + " offloadBatch=" + adapter.isOffloadedScanBatchingSupported()
                + " multiAdv=" + adapter.isMultipleAdvertisementSupported());
        long asked = SystemClock.elapsedRealtime();
        try {
            scanner.startScan(filters, settings, scanCallback); // waits for the service, two seconds at most
        } catch (RuntimeException e) {
            Log.i(TAG, "probe: startScan threw " + e);
            nextVariant();
            return;
        }
        scanning = true;
        scanSince = heardAt = SystemClock.elapsedRealtime();
        if (gentle && scanSince - asked > SLOW_START_MS) {
            Log.i(TAG, "the scan took " + (scanSince - asked) + " ms to start; the Bluetooth service is behind");
            LeAccess.closeOthers(LeAccess.scanNumber(scanner, scanCallback));
        }
        if (deafAfter == 0) deafAfter = deafMs();
        main.removeCallbacks(watchScan);
        main.postDelayed(watchScan, WATCH_MS);
        listener.onStatus("scanning", "Looking for wands");
        main.removeCallbacks(restartScan);
        main.postDelayed(restartScan, SCAN_RESTART_MS);
    }

    private void nextVariant() {
        variant = (variant + 1) % VARIANTS.length;
        main.postDelayed(this::startScan, SCAN_RETRY_MS);
    }

    private void stopScan() {
        main.removeCallbacks(restartScan);
        main.removeCallbacks(watchScan);
        if (!scanning) return;
        scanning = false;
        BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        if (scanner != null && adapter.isEnabled()) scanner.stopScan(scanCallback);
    }

    private final Runnable restartScan = () -> {
        stopScan();
        startScan();
    };

    private final Runnable watchScan = this::watchScan;

    private long deafMs() {
        return gentle ? GENTLE_DEAF_MS : DEAF_MS;
    }

    /** Is the scan hearing anything? If not, clear up after earlier ones and start again. */
    private void watchScan() {
        if (!running || !scanning) return;
        long now = SystemClock.elapsedRealtime();
        if (connecting != null) heardAt = now; // the radio is busy with that
        long silent = now - heardAt;
        if (silent < deafAfter) {
            if (silent < WATCH_MS && now - scanSince > 2 * deafMs()) deafAfter = deafMs(); // hearing well
            main.postDelayed(watchScan, WATCH_MS);
            return;
        }
        deafAfter = Math.min(deafAfter * 2, DEAF_MAX_MS); // or it may just be quiet here
        int number = LeAccess.scanNumber(adapter.getBluetoothLeScanner(), scanCallback);
        Log.i(TAG, "scan " + number + " has heard nothing for " + silent / 1000 + " s; starting a fresh one");
        stopScan();
        LeAccess.sweep(number);
        startScan();
    }

    private final ScanCallback scanCallback = new ScanCallback() {
        @Override
        public void onScanResult(int callbackType, ScanResult result) {
            onAdvert(result);
        }

        @Override
        public void onBatchScanResults(List<ScanResult> results) {
            for (ScanResult r : results) onAdvert(r);
        }

        @Override
        public void onScanFailed(int errorCode) {
            Log.i(TAG, "probe: scan failed code=" + errorCode + " variant=" + variant);
            scanning = false;
            main.removeCallbacks(watchScan);
            main.removeCallbacks(restartScan);
            if (gentle && errorCode == SCAN_FAILED_APPLICATION_REGISTRATION_FAILED) {
                // It did not answer in time, so it is busy, not unable. Asking again and
                // again adds to its work: take away what can be taken away, and let it catch up.
                LeAccess.closeOthers(0);
                listener.onStatus("scan-busy", "Bluetooth is catching up. Wands can join in a moment.");
                main.postDelayed(WandManager.this::begin, CATCH_UP_MS);
                return;
            }
            scanFailures++;
            if (scanFailures > VARIANTS.length) {
                // Every configuration failed: this stack cannot scan at all.
                // Keep the retries slow, and lean on known wand addresses instead.
                // (Classic discovery is no way in: where LE is kept from apps,
                // startDiscovery() runs but reports only BR/EDR devices.)
                listener.onStatus("no-scan", "This device cannot scan for Bluetooth. Run a wand relay for it (see the README).");
                main.removeCallbacks(restartScan);
                main.postDelayed(WandManager.this::begin, 60_000);
                return;
            }
            listener.onStatus("scan-failed", "Bluetooth scan failed (" + errorCode + "), retrying");
            nextVariant();
        }
    };

    private void onAdvert(ScanResult result) {
        if (!running) return;
        heardAt = SystemClock.elapsedRealtime();
        BluetoothDevice device = result.getDevice();
        String id = device.getAddress();
        Wand here = wands.get(id);
        if (here != null) {
            here.heard(heardAt);
            return;
        }
        Long after = retryAfter.get(id);
        if (after != null && SystemClock.elapsedRealtime() < after) return;

        ScanRecord rec = result.getScanRecord();
        String name = rec == null ? null : rec.getDeviceName();
        if (name == null) name = device.getName();
        boolean named = name != null && name.startsWith(NAME_PREFIX);
        boolean advertisesService = rec != null && rec.getServiceUuids() != null
                && rec.getServiceUuids().contains(new ParcelUuid(SERVICE));
        if (!named && !advertisesService) return;
        if (wands.size() >= MAX_WANDS) return;

        Wand w = new Wand(device, named ? name : NAME_PREFIX + id.replace(":", "").substring(6),
                notAnswering(id) ? QUIET_RETRY_MS : RETRY_COOLDOWN_MS, false);
        wands.put(id, w);
        if (w.announced) listener.onFound(w.id, w.name);
        connectQueue.add(w);
        pumpConnections();
    }

    private void pumpConnections() {
        if (!running || connecting != null) return;
        Wand next = connectQueue.poll();
        if (next == null) return;
        connecting = next;
        next.connect();
    }

    private void dropAll() {
        for (Wand w : new ArrayList<>(wands.values())) w.release();
        connectQueue.clear();
        connecting = null;
    }

    private final BroadcastReceiver stateReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            int state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR);
            if (state == BluetoothAdapter.STATE_ON) {
                begin();
            } else if (state == BluetoothAdapter.STATE_TURNING_OFF || state == BluetoothAdapter.STATE_OFF) {
                scanning = false;
                main.removeCallbacks(restartScan);
                dropAll();
                listener.onStatus("bluetooth-off", "Bluetooth is off. Turn it on to find wands.");
            }
        }
    };

    // ---------- One wand ----------

    /** A GATT step. Returns true if a callback will report its completion. */
    private interface Op {
        boolean start();
    }

    private final class Wand extends BluetoothGattCallback {
        final BluetoothDevice device;
        final String id;
        final String name;
        BluetoothGatt gatt;
        BluetoothGattCharacteristic command;
        int writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT;
        long retryMs = RETRY_COOLDOWN_MS;
        final boolean background; // a known wand, connected whenever it turns up
        final boolean quiet; // it has not been answering: say nothing until it is ready
        boolean announced; // the page has been told about this wand
        boolean linked; // the radio link has come up at least once
        boolean blameless; // being let go for a reason that is not the wand's doing
        boolean ready;
        boolean closed;
        int battery = -1; // the last level read, kept for a page that has not met this wand yet
        private BluetoothGattCharacteristic batteryLevel;
        private long readyAt;
        private long wordAt; // when the wand last sent anything
        private int packets;
        private long wakingSince; // adverts from it while its connection was still pending
        private long wakingAt;
        private long pingedAt;
        private final Runnable noAnswer = this::noAnswer;

        private final ArrayDeque<Op> ops = new ArrayDeque<>();
        private Op current;
        private final Runnable opTimeout = () -> {
            current = null;
            next();
        };
        private final Runnable connectTimeout = this::drop;

        Wand(BluetoothDevice device, String name) {
            this(device, name, RETRY_COOLDOWN_MS, false);
        }

        Wand(BluetoothDevice device, String name, long retryMs, boolean background) {
            this.device = device;
            this.id = device.getAddress();
            this.name = name;
            this.retryMs = retryMs;
            this.background = background;
            this.quiet = notAnswering(id);
            this.announced = !background && !quiet; // a scanned wand is announced when it is heard
        }

        void connect() {
            // A background connection has no deadline: it is how a sleeping wand is waited for.
            if (!background) main.postDelayed(connectTimeout, CONNECT_TIMEOUT_MS);
            gatt = device.connectGatt(ctx, background, this, BluetoothDevice.TRANSPORT_LE);
            if (gatt == null) {
                // The stack refused outright: the system has no GATT service to give this app.
                Log.i(TAG, "connect: no GATT for " + id + " (this device will not let the app use Bluetooth LE)");
                release();
            }
        }

        /** It is advertising although it is meant to be connected, or about to be. */
        void heard(long now) {
            if (background && !linked) {
                if (now - wakingAt > GAP_MS) wakingSince = now;
                wakingAt = now;
                if (now - wakingSince < PENDING_MS) return;
                Log.i(TAG, name + " is awake but its waiting connection has not taken it; connecting directly");
                release();
                retryAfter.remove(id); // its next advert, in a moment, does that
            } else if (ready && batteryLevel != null && now - readyAt > ALIVE_MS
                    && now - wordAt > ALIVE_MS && now - pingedAt > PING_AGAIN_MS) {
                // Either it advertises all the time, or it has restarted and forgotten us, which
                // the radio would take twenty seconds to notice. Something it has to answer will tell.
                pingedAt = now;
                main.postDelayed(noAnswer, ALIVE_MS);
                enqueue(() -> gatt.readCharacteristic(batteryLevel));
            }
        }

        private void noAnswer() {
            Log.i(TAG, name + " is calling again and does not answer: it has restarted");
            retryMs = 500;
            drop();
        }

        /** Let the wand go for a reason that is not the wand's doing. */
        void release() {
            blameless = true;
            drop();
        }

        /** Close the link and forget this wand; the scanner will find it again when it advertises. */
        void drop() {
            if (closed) return;
            closed = true;
            if (!ready && !blameless) {
                // It never got as far as being usable.
                int n = failures.merge(id, 1, Integer::sum);
                if (n == NOT_ANSWERING) {
                    Log.i(TAG, name + " is nearby but not answering; still trying, quietly");
                    listener.onStatus("wake-wand", "Wand " + name.substring(NAME_PREFIX.length()) + " is not answering.");
                }
            }
            if (ready) noteVisit();
            boolean wasConnecting = connecting == this;
            main.removeCallbacks(noAnswer);
            main.removeCallbacks(connectTimeout);
            main.removeCallbacks(opTimeout);
            ops.clear();
            current = null;
            ready = false;
            if (gatt != null) {
                gatt.disconnect();
                gatt.close();
            }
            wands.remove(id);
            connectQueue.remove(this);
            retryAfter.put(id, SystemClock.elapsedRealtime() + retryMs);
            if (announced) listener.onDisconnected(id);
            if (wasConnecting) {
                connecting = null;
                pumpConnections();
            }
        }

        /** For the log, and for a wand that keeps fainting. */
        private void noteVisit() {
            long now = SystemClock.elapsedRealtime();
            Log.i(TAG, name + " was here " + (now - readyAt) / 1000 + " s, " + packets + " packets, the last "
                    + (now - wordAt) / 1000 + " s ago, battery " + (battery < 0 ? "?" : battery + "%"));
            if (blameless) return;
            if (now - readyAt > FAINT_MS) {
                faints.remove(id);
            } else if (faints.merge(id, 1, Integer::sum) % FAINTS == 0) {
                listener.onStatus("wake-wand", "Wand " + name.substring(NAME_PREFIX.length())
                        + " keeps dropping out. It may need charging.");
            }
        }

        // ----- operation queue -----

        void enqueue(Op op) {
            ops.add(op);
            next();
        }

        private void next() {
            while (current == null && !closed) {
                Op op = ops.poll();
                if (op == null) return;
                current = op;
                boolean waiting;
                try {
                    waiting = op.start();
                } catch (RuntimeException e) {
                    waiting = false;
                }
                if (waiting) {
                    main.postDelayed(opTimeout, OP_TIMEOUT_MS);
                    return;
                }
                current = null;
            }
        }

        private void opDone() {
            main.removeCallbacks(opTimeout);
            current = null;
            next();
        }

        void enqueueWrite(byte[] bytes) {
            enqueue(() -> writeCharacteristic(command, bytes, writeType));
        }

        // ----- setup, once services are known -----

        private void setUp() {
            BluetoothGattService svc = gatt.getService(SERVICE);
            BluetoothGattCharacteristic notify = svc == null ? null : svc.getCharacteristic(NOTIFY);
            command = svc == null ? null : svc.getCharacteristic(COMMAND);
            if (notify == null || command == null) {
                drop(); // an MCW- name but not a wand we understand
                return;
            }
            if ((command.getProperties() & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0) {
                writeType = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE;
            }
            enqueue(() -> gatt.requestMtu(MTU));
            enqueue(() -> enableNotifications(notify));

            BluetoothGattService bs = gatt.getService(BATTERY_SERVICE);
            BluetoothGattCharacteristic battery = bs == null ? null : bs.getCharacteristic(BATTERY_LEVEL);
            batteryLevel = battery;
            if (battery != null) {
                if ((battery.getProperties() & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0) {
                    enqueue(() -> enableNotifications(battery));
                }
                enqueue(() -> gatt.readCharacteristic(battery));
            }
            enqueue(() -> {
                gatt.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH);
                return false;
            });
            enqueue(() -> {
                ready = true;
                readyAt = wordAt = SystemClock.elapsedRealtime();
                remember(id);
                main.removeCallbacks(connectTimeout);
                announce();
                if (connecting == this) {
                    connecting = null;
                    pumpConnections();
                }
                return false;
            });
        }

        /**
         * Tell the page this wand is ready, and how charged it is. The battery
         * is read during set-up, before the page knows the wand, so the level
         * has to follow the introduction.
         */
        void announce() {
            if (failures.remove(id) != null && quiet) Log.i(TAG, name + " is answering again");
            announced = true;
            listener.onConnected(id, name);
            if (battery >= 0) listener.onBattery(id, battery);
        }

        private boolean enableNotifications(BluetoothGattCharacteristic ch) {
            if (!gatt.setCharacteristicNotification(ch, true)) return false;
            BluetoothGattDescriptor d = ch.getDescriptor(CCCD);
            if (d == null) return false;
            byte[] on = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                return gatt.writeDescriptor(d, on) == BluetoothStatusCodes.SUCCESS;
            }
            d.setValue(on);
            return gatt.writeDescriptor(d);
        }

        @SuppressWarnings("deprecation")
        private boolean writeCharacteristic(BluetoothGattCharacteristic ch, byte[] value, int type) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                return gatt.writeCharacteristic(ch, value, type) == BluetoothStatusCodes.SUCCESS;
            }
            ch.setWriteType(type);
            ch.setValue(value);
            return gatt.writeCharacteristic(ch);
        }

        private void deliver(UUID uuid, byte[] value) {
            if (closed || value == null || value.length == 0) return;
            packets++;
            wordAt = SystemClock.elapsedRealtime();
            main.removeCallbacks(noAnswer);
            if (NOTIFY.equals(uuid)) {
                listener.onNotify(id, value);
            } else if (BATTERY_LEVEL.equals(uuid)) {
                battery = value[0] & 0xFF;
                if (ready) listener.onBattery(id, battery);
            }
        }

        // ----- callbacks (binder thread -> main) -----

        @Override
        public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            Log.i(TAG, "probe: conn state " + id + " status=" + status + " new=" + newState);
            main.post(() -> {
                if (closed) return;
                if (status == BluetoothGatt.GATT_SUCCESS && newState == BluetoothProfile.STATE_CONNECTED) {
                    if (background && !linked) {
                        main.postDelayed(connectTimeout, CONNECT_TIMEOUT_MS); // for the setup that follows
                    }
                    linked = true;
                    if (!announced && !quiet) {
                        announced = true;
                        listener.onFound(id, name);
                    }
                    enqueue(() -> gatt.discoverServices());
                } else {
                    drop();
                }
            });
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt g, int status) {
            main.post(() -> {
                if (closed) return;
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    drop();
                    return;
                }
                setUp();
                opDone();
            });
        }

        @Override
        public void onMtuChanged(BluetoothGatt g, int mtu, int status) {
            main.post(this::opDone);
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) {
            main.post(this::opDone);
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic ch, int status) {
            main.post(this::opDone);
        }

        @Override
        public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic ch, byte[] value, int status) {
            byte[] copy = value.clone();
            UUID uuid = ch.getUuid();
            main.post(() -> {
                if (status == BluetoothGatt.GATT_SUCCESS) deliver(uuid, copy);
                opDone();
            });
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic ch, int status) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return; // the overload above handles it
            byte[] v = ch.getValue();
            byte[] copy = v == null ? null : v.clone();
            UUID uuid = ch.getUuid();
            main.post(() -> {
                if (status == BluetoothGatt.GATT_SUCCESS) deliver(uuid, copy);
                opDone();
            });
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic ch, byte[] value) {
            byte[] copy = value.clone();
            UUID uuid = ch.getUuid();
            main.post(() -> deliver(uuid, copy));
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic ch) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return; // the overload above handles it
            // Copy now: the stack reuses the characteristic's buffer for the next notification.
            byte[] v = ch.getValue();
            byte[] copy = v == null ? null : v.clone();
            UUID uuid = ch.getUuid();
            main.post(() -> deliver(uuid, copy));
        }
    }
}
