package io.github.rayhe.tvwand;

import android.content.Context;

import java.io.File;

/**
 * The listener of a build without the speech library (see app/build.gradle and
 * tools/get_speech.py): it hears nothing. The other build of this class does
 * the listening.
 */
final class Listener {
    interface Sink {
        void heard(String label);

        void state(String code, String text);
    }

    Listener(Context ctx, Sink sink) {
    }

    static boolean available() {
        return false;
    }

    void start() {
    }

    void stop() {
    }

    void hush(long ms) {
    }

    void unhush(long settleMs) {
    }

    void hearFile(File wav, boolean write) {
    }
}
