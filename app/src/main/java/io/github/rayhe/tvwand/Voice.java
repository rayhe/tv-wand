package io.github.rayhe.tvwand;

import android.content.Context;
import android.media.AudioAttributes;
import android.speech.tts.TextToSpeech;
import android.util.Log;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Says the page's instructions aloud through the device's own text-to-speech
 * engine. A WebView has no speechSynthesis voices of its own on most TVs, and
 * the children this is for cannot read the hints on the screen.
 *
 * The engine is started the first time something is said. A device without one
 * stays silent; nothing else depends on it.
 */
final class Voice implements TextToSpeech.OnInitListener {
    private static final String TAG = "WandCircle";
    private static final int MAX_WAITING = 4;

    private final Context ctx;
    private TextToSpeech tts;
    private boolean ready;
    private boolean failed;
    private int count;
    /** Lines asked for while the engine was still starting. */
    private final List<String> waiting = new ArrayList<>();

    Voice(Context ctx) {
        this.ctx = ctx.getApplicationContext();
    }

    /**
     * @param interrupt cut off whatever is being said, instead of waiting for it to finish
     */
    void say(String text, boolean interrupt) {
        if (failed || text == null || text.isEmpty()) return;
        if (tts == null) {
            Log.i(TAG, "voice: starting text-to-speech");
            tts = new TextToSpeech(ctx, this);
        }
        if (!ready) {
            if (interrupt) waiting.clear();
            if (waiting.size() < MAX_WAITING) waiting.add(text);
            return;
        }
        tts.speak(text, interrupt ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD, null, "wand-" + (count++));
    }

    @Override
    public void onInit(int status) {
        if (status != TextToSpeech.SUCCESS || tts == null) {
            failed = true;
            waiting.clear();
            Log.w(TAG, "voice: no usable text-to-speech engine (status " + status + ")");
            return;
        }
        int lang = tts.setLanguage(Locale.US);
        if (lang == TextToSpeech.LANG_MISSING_DATA || lang == TextToSpeech.LANG_NOT_SUPPORTED) {
            Log.w(TAG, "voice: engine has no US English voice (" + lang + "), using its default");
        }
        tts.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build());
        tts.setSpeechRate(0.95f);
        tts.setPitch(1.1f);
        ready = true;
        Log.i(TAG, "voice: ready, engine " + tts.getDefaultEngine());
        for (String line : waiting) tts.speak(line, TextToSpeech.QUEUE_ADD, null, "wand-" + (count++));
        waiting.clear();
    }

    void shutdown() {
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
        ready = false;
        waiting.clear();
    }
}
