package io.github.rayhe.tvwand;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Brings the circle back after the device restarts or the app is updated, when
 * it is being used as an always-on display (see MainActivity's "live" setting).
 *
 * This works where the system still lets a receiver start an activity: Android
 * 9 and older, which is what a Portal runs. Newer TVs ignore the request, which
 * is fine, since there the app is opened from the home screen.
 */
public final class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        boolean live = ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE)
                .getBoolean(MainActivity.PREF_LIVE, MainActivity.liveByDefault(ctx));
        Log.i("WandCircle", "boot receiver: " + intent.getAction() + " live=" + live);
        if (!live) return;
        try {
            ctx.startActivity(new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (RuntimeException e) {
            Log.i("WandCircle", "could not start at boot: " + e);
        }
    }
}
