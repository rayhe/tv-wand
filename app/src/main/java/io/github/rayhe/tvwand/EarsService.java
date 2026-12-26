package io.github.rayhe.tvwand;

import android.app.Service;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;

import java.io.File;

/**
 * Holds the listener in a process of its own (android:process in the manifest).
 *
 * The speech library is native code. When it falls over it takes its whole
 * process with it, and that must never be the process the circle is drawn in:
 * a display that is meant to be always on would go dark because of a
 * microphone. Here the worst case is that the circle stops hearing.
 *
 * It lives exactly as long as the activity is bound to it, so nothing listens
 * once the circle is off the screen. {@link Ears} is the other end.
 */
public final class EarsService extends Service {
    // To the service.
    static final int START = 1;
    static final int STOP = 2;
    static final int HUSH = 3; // arg1: ms
    static final int UNHUSH = 4; // arg1: ms to let the room settle
    static final int HEAR = 5; // data: path, write (a test)
    // From it. data: a, b
    static final int HEARD = 10;
    static final int STATE = 11;

    private Listener listener;
    private volatile Messenger client;
    private Messenger inbox;

    @Override
    public void onCreate() {
        super.onCreate();
        listener = new Listener(this, new Listener.Sink() {
            @Override
            public void heard(String label) {
                tell(HEARD, label, null);
            }

            @Override
            public void state(String code, String text) {
                tell(STATE, code, text);
            }
        });
        inbox = new Messenger(new Handler(Looper.getMainLooper(), this::handle));
    }

    private boolean handle(Message m) {
        if (m.replyTo != null) client = m.replyTo;
        switch (m.what) {
            case START:
                listener.start();
                break;
            case STOP:
                listener.stop();
                break;
            case HUSH:
                listener.hush(m.arg1);
                break;
            case UNHUSH:
                listener.unhush(m.arg1);
                break;
            case HEAR:
                Bundle b = m.getData();
                listener.hearFile(new File(b.getString("path", "")), b.getBoolean("write"));
                break;
            default:
                return false;
        }
        return true;
    }

    private void tell(int what, String a, String b) {
        Messenger to = client;
        if (to == null) return;
        Message m = Message.obtain(null, what);
        Bundle data = new Bundle();
        data.putString("a", a);
        data.putString("b", b);
        m.setData(data);
        try {
            to.send(m);
        } catch (RemoteException e) {
            client = null; // the circle has gone
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return inbox.getBinder();
    }

    @Override
    public boolean onUnbind(Intent intent) {
        listener.stop();
        client = null;
        return false;
    }

    @Override
    public void onDestroy() {
        listener.stop();
        super.onDestroy();
    }
}
