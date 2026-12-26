package io.github.rayhe.tvwand;

import android.Manifest;
import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.bluetooth.BluetoothAdapter;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * Hosts the 3D scene (a WebView running assets/www) and bridges it to the
 * native Bluetooth stack, since Android WebView has no Web Bluetooth.
 *
 * Native -> page: batched events delivered to window.tvwand.onNative([...]).
 * Page -> native: the TvWandNative JavaScript interface (wand writes, and
 * speech: the page's spoken hints go through the device's text-to-speech).
 *
 * Settings arrive as launch extras and are remembered, so a relaunch from the
 * home screen, after a reboot or by BootReceiver behaves the same way:
 *
 *   --es relay ws://host:port[,ws://other:port]   wands come from a relay ("none" clears it)
 *   --es query "grip=7/10&demowands=3"            extra page parameters ("none" clears them)
 *   --ez live true|false    stay up: start at boot, show over the lock screen, keep
 *                           the wands when another app comes in front
 *   --ez pin true|false     screen-pin the app, so nothing else can come in front
 *   --ei return SECONDS     come back to the front this long after leaving it (0 = never)
 *   --ez telemetry true     open the telemetry panel (not remembered)
 */
public final class MainActivity extends Activity implements WandManager.Listener {
    /**
     * Served from assets/www; nothing listens at this address. A name under
     * "localhost" is one Chromium trusts without https, and only a trusted page
     * may use the camera.
     */
    private static final String ORIGIN_HOST = "wandcircle.localhost";
    /** Where the page lived up to 0.6. It is loaded once more, to bring its settings along. */
    private static final String OLD_HOST = "appassets.androidplatform.net";
    /**
     * http, not https: Chromium blocks ws:// from an https page as mixed content
     * even with setMixedContentMode, which would break the wand relay.
     */
    private static final String START_URL = "http://" + ORIGIN_HOST + "/index.html";
    private static final int REQ_PERMISSIONS = 1;
    private static final int REQ_ENABLE_BT = 2;
    private static final int REQ_RETURN = 3;
    private static final int REQ_MICROPHONE = 4;
    private static final int REQ_CAMERA = 5;
    private static final long FLUSH_MS = 16;
    private static final String TAG = "WandCircle";
    static final String PREFS = "wandcircle";
    static final String PREF_LIVE = "live";

    private WebView web;
    private WandManager wands;
    private Voice voice;
    private Ears listener;
    private boolean listen; // listen for spell words (where this build can)
    private boolean microphoneAsked;
    private boolean microphoneOn; // the listener has been started and not stopped
    private boolean earsDown; // the listener died in this launch, or keeps dying in this version
    private JSONObject listening; // the listener's last report, for a page that loads later
    private PermissionRequest cameraWanted; // the page's request, while the viewer is being asked
    private boolean cameraAsked;
    private boolean onScreen;
    private boolean moving; // the old address's settings are being fetched
    private int pageDeaths;
    private boolean pageReady;
    private boolean permitted;
    private String relay; // ws://host:port when wands come from a relay host
    private boolean showTelemetry;
    private String extraQuery; // raw extra query parameters, e.g. demowands=10
    private boolean live; // an always-on display rather than an app somebody opens
    private boolean pin; // screen-pin the task
    private int returnSeconds; // come back to the front after this long away; 0 = never
    private boolean pinTried;

    // Events are batched to one evaluateJavascript call per frame: IMU packets
    // from several wands would otherwise flood the UI thread.
    private final List<JSONObject> pending = new ArrayList<>();
    private boolean flushScheduled;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        WebView.setWebContentsDebuggingEnabled(true); // chrome://inspect over adb
        wands = new WandManager(this, this);
        listener = new Ears(this, new Ears.Sink() {
            @Override
            public void heard(String label) {
                JSONObject ev = event("heard");
                put(ev, "text", label);
                post(ev);
            }

            @Override
            public void state(String code, String text) {
                reportListening(code, text);
            }

            @Override
            public void crashed() {
                // Twice in one version is a listener that does not work on this
                // device. Leave it off rather than have it die at every launch.
                SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
                boolean again = prefs.getInt("earsFailedIn", 0) == BuildConfig.VERSION_CODE;
                prefs.edit().putInt("earsFailedIn", BuildConfig.VERSION_CODE)
                        .putBoolean("earsBroken", again).apply();
                earsDown = true;
                microphoneOn = false;
            }
        });
        voice = new Voice(this, new Voice.Ears() {
            @Override
            public void talking(long ms) {
                listener.hush(ms);
            }

            @Override
            public void quiet() {
                listener.unhush(600);
            }
        });
        applyFlags(getIntent());
        applyWandExtras(getIntent());
        if (live) showOverLockScreen();
        buildWebView();
        moveIn();
        requestBluetoothPermissions();
    }

    /** Load the page; the first time in this version, by way of its old address (see move.html). */
    private void moveIn() {
        if (getSharedPreferences(PREFS, MODE_PRIVATE).contains("carried")) {
            web.loadUrl(startUrl());
            return;
        }
        moving = true;
        web.loadUrl("http://" + OLD_HOST + "/move.html");
        web.postDelayed(() -> {
            if (!moving) return;
            moving = false;
            web.loadUrl(startUrl());
        }, 4000);
    }

    /** Also called again if the WebView's renderer dies, to start over with a fresh one. */
    private void buildWebView() {
        pageReady = false;
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        // A relay is plain ws:// on the LAN while the page is https://, which Chromium
        // would otherwise block as mixed content.
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        web.setBackgroundColor(0xFF0B0820);
        web.setFocusable(true);
        web.setWebViewClient(new AssetClient());
        web.setWebChromeClient(new android.webkit.WebChromeClient() {
            @Override
            public boolean onConsoleMessage(android.webkit.ConsoleMessage m) {
                Log.i("WandConsole", m.message() + " @" + m.sourceId() + ":" + m.lineNumber());
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> cameraFor(request));
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (request == cameraWanted) cameraWanted = null;
            }
        });
        web.addJavascriptInterface(new Bridge(), "TvWandNative");
        setContentView(web);
        hideSystemUi();
    }

    /** An always-on display should come up by itself after a reboot, lock screen or not. */
    @SuppressWarnings("deprecation")
    private void showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED);
        }
    }

    /** A TV is somebody's TV; anything else this runs on (a Portal, a tablet on a stand) is a display. */
    static boolean liveByDefault(Context ctx) {
        return !ctx.getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK);
    }

    /** The scene, plus ?relay=... when wands arrive over the network instead. */
    private String startUrl() {
        StringBuilder url = new StringBuilder(START_URL);
        char sep = '?';
        if (relay != null && !relay.isEmpty()) {
            url.append(sep).append("relay=").append(Uri.encode(relay));
            sep = '&';
        }
        if (showTelemetry) {
            url.append(sep).append("telemetry=1");
            sep = '&';
        }
        if (pageDeaths > 1) { // whatever keeps killing it, the camera is the heaviest thing it does
            url.append(sep).append("noar=1");
            sep = '&';
        }
        if (extraQuery != null && !extraQuery.isEmpty()) url.append(sep).append(extraQuery);
        return url.toString();
    }

    private void applyFlags(Intent intent) {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (intent != null) {
            SharedPreferences.Editor edit = prefs.edit();
            String extra = intent.getStringExtra("relay");
            if (extra != null) edit.putString("relay", clearable(extra));
            String query = intent.getStringExtra("query");
            if (query != null) edit.putString("query", clearable(query));
            if (intent.hasExtra("live")) edit.putBoolean(PREF_LIVE, intent.getBooleanExtra("live", true));
            if (intent.hasExtra("pin")) edit.putBoolean("pin", intent.getBooleanExtra("pin", false));
            if (intent.hasExtra("listen")) {
                edit.putBoolean("listen", intent.getBooleanExtra("listen", true));
                edit.remove("earsBroken").remove("earsFailedIn"); // asked for by hand: try again
                earsDown = false;
            }
            if (intent.hasExtra("return")) edit.putInt("return", Math.max(0, intent.getIntExtra("return", 0)));
            edit.apply();
            if (intent.hasExtra("telemetry")) showTelemetry = intent.getBooleanExtra("telemetry", false);
        }
        String savedRelay = prefs.getString("relay", "");
        relay = savedRelay == null || savedRelay.isEmpty() ? null : savedRelay;
        extraQuery = prefs.getString("query", "");
        live = prefs.getBoolean(PREF_LIVE, liveByDefault(this));
        pin = prefs.getBoolean("pin", false);
        listen = prefs.getBoolean("listen", true);
        if (prefs.getBoolean("earsBroken", false) && prefs.getInt("earsFailedIn", 0) == BuildConfig.VERSION_CODE) {
            earsDown = true;
        }
        returnSeconds = prefs.getInt("return", 0);
    }

    // ---------- Listening for spell words ----------

    /**
     * Start listening, asking for the microphone the first time. Only while the
     * app is on screen: onStop stops it again.
     *
     * @param ask whether to put the system's question on screen if the answer is not known yet
     */
    private void startListening(boolean ask) {
        if (!Ears.available() || earsDown) return;
        if (!listen) {
            if (microphoneOn) listener.stop();
            microphoneOn = false;
            reportListening("off", "Not listening");
            return;
        }
        if (listener.permitted()) {
            listener.start();
            microphoneOn = true;
        } else if (ask && !microphoneAsked) {
            microphoneAsked = true;
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_MICROPHONE);
        } else {
            reportListening("denied", "Not allowed to use the microphone");
        }
    }

    // ---------- The camera, for AR mode ----------

    /**
     * The page wants the camera. It gets that and nothing else, only at its own
     * address, and only once the viewer has allowed it. What it sees stays in the
     * page: AssetClient lets nothing out.
     */
    private void cameraFor(PermissionRequest request) {
        String[] camera = {PermissionRequest.RESOURCE_VIDEO_CAPTURE};
        if (!ORIGIN_HOST.equals(request.getOrigin().getHost())
                || !Arrays.equals(camera, request.getResources())) {
            request.deny();
        } else if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            request.grant(camera);
        } else if (!cameraAsked) {
            cameraAsked = true; // once per launch, unless the page's badge is tapped
            cameraWanted = request;
            requestPermissions(new String[] {Manifest.permission.CAMERA}, REQ_CAMERA);
        } else {
            request.deny();
        }
    }

    /**
     * Whether the viewer lets the app use the camera: "allowed", "ask" (nobody
     * has been asked yet), "refused", or "blocked" (refused, and the device will
     * not ask again: only its own settings can change that).
     */
    private String cameraAnswer() {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) return "allowed";
        if (shouldShowRequestPermissionRationale(Manifest.permission.CAMERA)) return "refused";
        return getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean("cameraRefused", false) ? "blocked" : "ask";
    }

    private void reportCamera() {
        JSONObject ev = event("camera");
        put(ev, "code", cameraAnswer());
        post(ev);
    }

    /** Whether anybody can see the page: the camera is off when nobody can. */
    private void reportScreen() {
        JSONObject ev = event("screen");
        put(ev, "on", onScreen);
        post(ev);
    }

    private void reportListening(String code, String text) {
        listening = event("listening");
        put(listening, "code", code);
        put(listening, "text", text);
        post(listening);
    }

    /**
     * For testing without a microphone: adb shell am start ... --es hear /path/to/16k-mono.wav
     * (or a folder of them). What the keyword model makes of them goes to the log; with
     * --ez write true it writes down how each one sounds to it instead.
     */
    private void hearIfAsked(Intent intent) {
        String path = intent == null ? null : intent.getStringExtra("hear");
        if (path == null || !BuildConfig.DEBUG || !Ears.available()) return;
        intent.removeExtra("hear"); // once, not again at every page load
        listener.hearFile(path, intent.getBooleanExtra("write", false));
    }

    /** An empty string is awkward to pass through adb, so "none" clears a setting too. */
    private static String clearable(String value) {
        String v = value.trim();
        return v.equalsIgnoreCase("none") ? "" : v;
    }

    /** Wands can be handed to the app on launch: adb shell am start ... --es wand AA:BB:.. */
    private void applyWandExtras(Intent intent) {
        if (intent == null) return;
        String single = intent.getStringExtra("wand");
        if (single != null) {
            for (String mac : single.split("[,;\\s]+")) wands.addKnown(mac);
        }
        String many = intent.getStringExtra("wands");
        if (many != null) {
            for (String mac : many.split("[,;\\s]+")) wands.addKnown(mac);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String before = startUrl();
        applyFlags(intent);
        applyWandExtras(intent);
        if (live) showOverLockScreen();
        if (relay != null) wands.stop(); // the relay host has the wands now
        else requestBluetoothPermissions();
        if (!before.equals(startUrl())) web.loadUrl(startUrl());
        if (pageReady) startListening(true);
        hearIfAsked(intent);
        pinTried = false;
        pinIfAsked();
    }

    /**
     * Screen-pin the task. Without device-owner rights the system may ask the
     * viewer to confirm, or (on a Portal) do nothing at all; `adb shell am task
     * lock` pins without asking, which is what relay/portal_live.py does.
     */
    private void pinIfAsked() {
        if (!pin || pinTried) return;
        pinTried = true; // once per launch: a declined prompt should not come back on every resume
        ActivityManager am = getSystemService(ActivityManager.class);
        if (am != null && am.getLockTaskModeState() != ActivityManager.LOCK_TASK_MODE_NONE) return;
        try {
            startLockTask();
        } catch (RuntimeException e) {
            Log.i(TAG, "pin refused: " + e);
        }
    }

    // ---------- Coming back to the front ----------

    private PendingIntent returnIntent() {
        Intent i = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(this, REQ_RETURN, i,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /**
     * Off unless asked for (--ei return SECONDS): the app cannot tell a video
     * call from an idle home screen, so it should not barge back in by default.
     * A non-wakeup alarm, so a display that was put to sleep stays asleep.
     */
    private void scheduleReturn() {
        AlarmManager alarms = getSystemService(AlarmManager.class);
        if (alarms == null) return;
        if (live && returnSeconds > 0) {
            alarms.set(AlarmManager.ELAPSED_REALTIME,
                    SystemClock.elapsedRealtime() + returnSeconds * 1000L, returnIntent());
        }
    }

    private void cancelReturn() {
        AlarmManager alarms = getSystemService(AlarmManager.class);
        if (alarms != null) alarms.cancel(returnIntent());
    }

    private void hideSystemUi() {
        web.setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }

    // ---------- Permissions and Bluetooth state ----------

    private String[] neededPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return new String[] {Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT};
        }
        return new String[] {Manifest.permission.ACCESS_FINE_LOCATION};
    }

    private void requestBluetoothPermissions() {
        if (relay != null) return; // the relay host does the Bluetooth work
        if (permitted) {
            maybeStart();
            return;
        }
        List<String> missing = new ArrayList<>();
        for (String p : neededPermissions()) {
            if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
        }
        if (missing.isEmpty()) {
            permitted = true;
            maybeStart();
        } else {
            requestPermissions(missing.toArray(new String[0]), REQ_PERMISSIONS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (requestCode == REQ_MICROPHONE) {
            startListening(false);
            return;
        }
        if (requestCode == REQ_CAMERA) {
            PermissionRequest request = cameraWanted;
            cameraWanted = null;
            if (results.length > 0 && results[0] != PackageManager.PERMISSION_GRANTED) {
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean("cameraRefused", true).apply();
            }
            if (request != null) cameraFor(request); // granted, or denied: it has been asked
            reportCamera();
            return;
        }
        if (requestCode != REQ_PERMISSIONS) return;
        boolean ok = results.length > 0;
        for (int r : results) ok &= r == PackageManager.PERMISSION_GRANTED;
        permitted = ok;
        if (ok) maybeStart();
        else onStatus("permission", "Bluetooth permission was denied. Allow it in Settings > Apps > Wand Circle.");
    }

    @SuppressWarnings("MissingPermission")
    private void maybeStart() {
        if (relay != null) return; // wands come over the network, not this radio
        if (!pageReady || !permitted) return;
        if (!wands.bluetoothAvailable()) {
            onStatus("no-bluetooth", "This device has no Bluetooth LE adapter.");
            return;
        }
        if (!wands.bluetoothEnabled()) {
            onStatus("bluetooth-off", "Bluetooth is off. Turn it on to find wands.");
            try {
                startActivityForResult(new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE), REQ_ENABLE_BT);
            } catch (RuntimeException ignored) {
                // Some TVs have no handler for this; the status message stands.
            }
        }
        wands.start(); // also waits for the adapter to come on
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_ENABLE_BT) maybeStart();
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemUi();
        cancelReturn();
        if (relay == null && permitted && pageReady) wands.start();
        if (pageReady) startListening(false);
        onScreen = true;
        if (pageReady) {
            reportScreen();
            reportCamera(); // it may have been changed in the device's settings
        }
        pinIfAsked();
    }

    @Override
    protected void onStop() {
        super.onStop();
        onScreen = false;
        if (pageReady) reportScreen();
        // Let the wands go when the app is backgrounded, so a phone app can have
        // them. An always-on display keeps them: it is coming back.
        if (!live) wands.stop();
        listener.stop(); // nobody is looking at the circle: the microphone is none of its business
        microphoneOn = false;
        scheduleReturn();
    }

    @Override
    protected void onDestroy() {
        wands.stop();
        listener.stop();
        voice.shutdown();
        web.destroy();
        super.onDestroy();
    }

    // ---------- Remote control ----------

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        String key = keyName(event.getKeyCode());
        if (key != null) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                JSONObject ev = event("key");
                put(ev, "key", key);
                post(ev);
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    private static String keyName(int code) {
        switch (code) {
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
                return "center";
            case KeyEvent.KEYCODE_DPAD_UP: return "up";
            case KeyEvent.KEYCODE_DPAD_DOWN: return "down";
            case KeyEvent.KEYCODE_DPAD_LEFT: return "left";
            case KeyEvent.KEYCODE_DPAD_RIGHT: return "right";
            case KeyEvent.KEYCODE_MENU:
            case KeyEvent.KEYCODE_INFO:
                return "menu";
            default: return null;
        }
    }

    // ---------- WandManager.Listener: everything arrives on the main thread ----------

    @Override
    public void onStatus(String code, String text) {
        JSONObject ev = event("status");
        put(ev, "code", code);
        put(ev, "text", text);
        post(ev);
    }

    @Override
    public void onFound(String id, String name) {
        JSONObject ev = event("found");
        put(ev, "id", id);
        put(ev, "name", name);
        post(ev);
    }

    @Override
    public void onConnected(String id, String name) {
        JSONObject ev = event("connected");
        put(ev, "id", id);
        put(ev, "name", name);
        post(ev);
    }

    @Override
    public void onDisconnected(String id) {
        JSONObject ev = event("disconnected");
        put(ev, "id", id);
        post(ev);
    }

    @Override
    public void onNotify(String id, byte[] value) {
        JSONObject ev = event("notify");
        put(ev, "id", id);
        put(ev, "hex", Hex.encode(value));
        post(ev);
    }

    @Override
    public void onBattery(String id, int level) {
        JSONObject ev = event("battery");
        put(ev, "id", id);
        put(ev, "level", level);
        post(ev);
    }

    private static JSONObject event(String type) {
        JSONObject ev = new JSONObject();
        put(ev, "type", type);
        return ev;
    }

    private static void put(JSONObject o, String k, Object v) {
        try {
            o.put(k, v);
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
    }

    private void post(JSONObject ev) {
        // While the page (re)loads, keep connection events but drop motion.
        if (!pageReady && pending.size() > 64 && "notify".equals(ev.optString("type"))) return;
        pending.add(ev);
        if (flushScheduled || !pageReady) return;
        flushScheduled = true;
        web.postDelayed(this::flush, FLUSH_MS);
    }

    private void flush() {
        flushScheduled = false;
        if (pending.isEmpty()) return;
        JSONArray batch = new JSONArray(pending);
        pending.clear();
        web.evaluateJavascript("window.tvwand&&window.tvwand.onNative(" + batch + ")", null);
    }

    // ---------- Page -> native ----------

    private final class Bridge {
        @JavascriptInterface
        public void ready() {
            runOnUiThread(() -> {
                pageReady = true;
                wands.replay(); // wands already connected before a page reload
                if (listening != null) post(listening);
                if (!onScreen) reportScreen();
                flush();
                maybeStart();
                startListening(true);
                hearIfAsked(getIntent());
            });
        }

        /** The page's microphone badge was tapped: ask again, or say why not. */
        @JavascriptInterface
        public void listen() {
            runOnUiThread(() -> {
                microphoneAsked = false;
                startListening(true);
            });
        }

        /** The page's AR badge was tapped and the camera is not allowed yet: ask, there and then. */
        @JavascriptInterface
        public void look() {
            runOnUiThread(() -> {
                cameraAsked = true;
                if ("allowed".equals(cameraAnswer())) reportCamera();
                else requestPermissions(new String[] {Manifest.permission.CAMERA}, REQ_CAMERA);
            });
        }

        /** What cameraAnswer() says, for a page that has just loaded. */
        @JavascriptInterface
        public String camera() {
            return cameraAnswer();
        }

        /** From move.html: the settings kept at the page's old address, as JSON. */
        @JavascriptInterface
        public void carry(String settings) {
            runOnUiThread(() -> {
                if (!moving) return;
                moving = false;
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("carried", settings).apply();
                web.loadUrl(startUrl());
            });
        }

        /** Those settings again, for the page at its new address. */
        @JavascriptInterface
        public String carried() {
            return getSharedPreferences(PREFS, MODE_PRIVATE).getString("carried", "{}");
        }

        /** The page is about to make speech-like sound of its own for this long. */
        @JavascriptInterface
        public void hush(int ms) {
            listener.hush(Math.max(0, Math.min(ms, 20000)));
        }

        @JavascriptInterface
        public void write(String id, String hex) {
            byte[] bytes = Hex.decode(hex);
            runOnUiThread(() -> wands.write(id, bytes));
        }

        @JavascriptInterface
        public void disconnect(String id) {
            runOnUiThread(() -> wands.disconnect(id));
        }

        /** Say something aloud; `interrupt` cuts off what is being said. */
        @JavascriptInterface
        public void speak(String text, boolean interrupt) {
            runOnUiThread(() -> voice.say(text, interrupt));
        }

        /** Stop the device's own speech (a recorded line is about to be played instead). */
        @JavascriptInterface
        public void quiet() {
            runOnUiThread(() -> voice.stop());
        }

        @JavascriptInterface
        public String version() {
            return BuildConfig.VERSION_NAME;
        }
    }

    // ---------- assets/www served at an address of its own ----------

    private final class AssetClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            String host = url.getHost();
            if (host == null) return null; // blob: and data:, made by the page itself
            String path = url.getPath();
            if (!ORIGIN_HOST.equals(host) && !(OLD_HOST.equals(host) && "/move.html".equals(path))) {
                // Everything the page needs is in the app. Now that it can see, it reaches nothing else.
                // (A relay, where one is used, is a WebSocket and does not come through here.)
                Log.i(TAG, "blocked a request to " + host);
                return new WebResourceResponse("text/plain", "utf-8", 403, "Blocked",
                        Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
            if (path == null || path.equals("/")) path = "/index.html";
            String mime = mimeOf(path);
            try {
                InputStream in = getAssets().open("www" + path);
                WebResourceResponse r = new WebResourceResponse(mime, "utf-8", in);
                r.setResponseHeaders(Collections.singletonMap("Cache-Control", "no-cache"));
                return r;
            } catch (IOException e) {
                return new WebResourceResponse(mime, "utf-8", 404, "Not Found",
                        Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return !ORIGIN_HOST.equals(request.getUrl().getHost());
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            pageReady = false;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (!request.isForMainFrame()) return;
            Log.i(TAG, "page failed to load (" + error.getDescription() + "), retrying");
            view.postDelayed(() -> view.loadUrl(startUrl()), 2000);
        }

        /**
         * The renderer was killed (low memory) or crashed. Left alone that takes
         * the whole app down with it; a display that is meant to stay up builds a
         * fresh WebView instead. Connected wands are replayed to the new page.
         */
        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            Log.i(TAG, "renderer gone (crashed=" + detail.didCrash() + "), rebuilding the page");
            if (view == web) {
                pageDeaths++;
                moving = false;
                cameraWanted = null;
                view.destroy();
                buildWebView();
                web.loadUrl(startUrl());
            }
            return true;
        }
    }

    private static String mimeOf(String path) {
        int dot = path.lastIndexOf('.');
        String ext = dot < 0 ? "" : path.substring(dot + 1);
        switch (ext) {
            case "html": return "text/html";
            case "js":
            case "mjs": return "text/javascript";
            case "wasm": return "application/wasm";
            case "css": return "text/css";
            case "json": return "application/json";
            case "png": return "image/png";
            case "svg": return "image/svg+xml";
            case "woff2": return "font/woff2";
            case "ogg": return "audio/ogg";
            case "txt": return "text/plain";
            default: return "application/octet-stream";
        }
    }
}
