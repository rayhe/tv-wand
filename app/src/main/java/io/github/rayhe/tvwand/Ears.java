package io.github.rayhe.tvwand;

import android.Manifest;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;
import android.util.Log;

import java.util.ArrayList;
import java.util.List;

/**
 * The activity's end of {@link EarsService}: starts and stops the listening,
 * and passes on what was heard. If the listener's process dies it is left
 * dead, and {@link Sink#crashed} says so; the circle carries on without it.
 *
 * start, stop and hearFile are for the main thread; hush and unhush may come
 * from any.
 */
final class Ears implements ServiceConnection {
    interface Sink {
        /** A phrase was heard: its label from keywords.txt, in lower case with spaces. */
        void heard(String label);

        /** on | silent | off | denied | failed, and a few words for a person. */
        void state(String code, String text);

        /** The listener's process died. It is not started again by itself. */
        void crashed();
    }

    private static final String TAG = "WandCircle";

    private final Context ctx;
    private final Sink sink;
    private final Messenger inbox;
    private volatile Messenger service;
    private boolean bound;
    /** Asked for before the service was connected. */
    private final List<Message> waiting = new ArrayList<>();

    Ears(Context ctx, Sink sink) {
        this.ctx = ctx.getApplicationContext();
        this.sink = sink;
        inbox = new Messenger(new Handler(Looper.getMainLooper(), m -> {
            Bundle data = m.getData();
            if (m.what == EarsService.HEARD) sink.heard(data.getString("a", ""));
            else if (m.what == EarsService.STATE) sink.state(data.getString("a", ""), data.getString("b", ""));
            return true;
        }));
    }

    /** Whether this build can listen at all. */
    static boolean available() {
        return Listener.available();
    }

    boolean permitted() {
        return ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    void start() {
        if (!permitted()) {
            sink.state("denied", "Not allowed to use the microphone");
            return;
        }
        send(EarsService.START, 0, null, true);
    }

    void stop() {
        waiting.clear();
        if (!bound) return;
        send(EarsService.STOP, 0, null, false);
        ctx.unbindService(this);
        bound = false;
        service = null;
    }

    /** Take no notice of the microphone for this long: the app is talking. */
    void hush(long ms) {
        send(EarsService.HUSH, (int) ms, null, false);
    }

    /** The app has finished talking; leave a moment for the room to settle. */
    void unhush(long settleMs) {
        send(EarsService.UNHUSH, (int) settleMs, null, false);
    }

    /**
     * For testing: run a recording, or a folder of them, past the keyword model. Results go to the log.
     *
     * @param write write down what each one sounds like to the model, instead of spotting phrases
     */
    void hearFile(String path, boolean write) {
        Bundle data = new Bundle();
        data.putString("path", path);
        data.putBoolean("write", write);
        send(EarsService.HEAR, 0, data, true);
    }

    /**
     * @param connect start the service for this, and keep it until it is connected; otherwise it
     *     is only worth sending to a listener that is already there
     */
    private void send(int what, int arg, Bundle data, boolean connect) {
        Message m = Message.obtain(null, what, arg, 0);
        m.replyTo = inbox;
        if (data != null) m.setData(data);
        Messenger to = service;
        if (to != null) {
            try {
                to.send(m);
            } catch (RemoteException e) {
                // It died; onServiceDisconnected deals with that.
            }
        } else if (connect) {
            waiting.add(m);
            if (!bound) bound = ctx.bindService(new Intent(ctx, EarsService.class), this, Context.BIND_AUTO_CREATE);
        }
    }

    @Override
    public void onServiceConnected(ComponentName name, IBinder binder) {
        Messenger to = new Messenger(binder);
        service = to;
        try {
            for (Message m : waiting) to.send(m);
        } catch (RemoteException e) {
            // onServiceDisconnected follows.
        }
        waiting.clear();
    }

    @Override
    public void onServiceDisconnected(ComponentName name) {
        Log.w(TAG, "ears: the listener's process died; leaving it off");
        service = null;
        waiting.clear();
        if (bound) {
            ctx.unbindService(this); // or the system would start it again, to die again
            bound = false;
        }
        sink.state("failed", "Listening stopped working");
        sink.crashed();
    }
}
