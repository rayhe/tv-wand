package io.github.rayhe.tvwand;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;

import com.k2fsa.sherpa.onnx.FeatureConfig;
import com.k2fsa.sherpa.onnx.KeywordSpotter;
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig;
import com.k2fsa.sherpa.onnx.OnlineModelConfig;
import com.k2fsa.sherpa.onnx.OnlineRecognizer;
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig;
import com.k2fsa.sherpa.onnx.OnlineStream;
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * Listens for spell words.
 *
 * A small keyword model (sherpa-onnx, on this device: nothing that is heard
 * leaves it, and nothing is kept) watches the microphone for the phrases in
 * assets/kws/keywords.txt and reports the one it hears. It is not a speech
 * recogniser: it knows those phrases and nothing else.
 *
 * It stops listening while the app itself is talking, or it would hear its own
 * "Now try Lumos" and obey it.
 *
 * Runs inside {@link EarsService}, in a process of its own.
 */
final class Listener {
    interface Sink {
        /** A phrase was heard: its label from keywords.txt, in lower case with spaces. */
        void heard(String label);

        /** on | silent | off | denied | failed, and a few words for a person. */
        void state(String code, String text);
    }

    private static final String TAG = "WandCircle";
    private static final int RATE = 16000;
    private static final int CHUNK = RATE / 10; // 100 ms
    /** A switched-off microphone still "records": every sample is within a count or two of zero. */
    private static final int SILENT_PEAK = 4;
    private static final long SILENT_MS = 4000;

    private final Context ctx;
    private final Sink sink;
    /** The thread that is listening now; a thread that finds it is no longer this one stops. */
    private volatile Thread thread;
    /** The one before it, which may still be letting go of the microphone. */
    private Thread previous;
    private volatile long hushUntil;
    /** Whether the thread should have the microphone, or only recordings to listen to (a test). */
    private volatile boolean useMic;
    private volatile File testWith;
    private volatile boolean testByWriting;

    Listener(Context ctx, Sink sink) {
        this.ctx = ctx.getApplicationContext();
        this.sink = sink;
    }

    /** Whether this build can listen at all (the other build of this class says no). */
    static boolean available() {
        return true;
    }

    private boolean permitted() {
        return ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    void start() {
        if (thread != null && useMic) return;
        if (!permitted()) {
            sink.state("denied", "Not allowed to use the microphone");
            return;
        }
        halt();
        useMic = true;
        begin();
    }

    private void begin() {
        Thread waitFor = previous;
        Thread t = new Thread(() -> run(waitFor), "wand-listener");
        previous = t;
        thread = t;
        t.start();
    }

    void stop() {
        useMic = false;
        halt();
    }

    private void halt() {
        Thread t = thread;
        thread = null;
        if (t != null) t.interrupt();
    }

    private boolean wanted() {
        return thread == Thread.currentThread();
    }

    /** Take no notice of the microphone for this long: the app is talking. */
    void hush(long ms) {
        hushUntil = Math.max(hushUntil, System.currentTimeMillis() + ms);
    }

    /** Stop a hush early (the app has finished talking), leaving a moment for the room to settle. */
    void unhush(long settleMs) {
        hushUntil = System.currentTimeMillis() + settleMs;
    }

    /**
     * For testing: run a 16 kHz mono 16-bit WAV file, or every one in a folder,
     * past the keyword model. What it hears goes to the log and nowhere else.
     * A keywords.txt in the folder adds its phrases to the app's own for the test.
     *
     * @param write instead, write down each recording the way the model spells it by ear: that
     *     is how to find the spellings a new spell needs in keywords.txt
     */
    void hearFile(File wav, boolean write) {
        testByWriting = write;
        testWith = wav;
        if (thread == null) begin();
    }

    private static FeatureConfig features() {
        FeatureConfig features = new FeatureConfig();
        features.setSampleRate(RATE);
        features.setFeatureDim(80);
        return features;
    }

    private static OnlineModelConfig model() {
        OnlineTransducerModelConfig transducer = new OnlineTransducerModelConfig();
        transducer.setEncoder("kws/encoder.int8.onnx");
        transducer.setDecoder("kws/decoder.onnx");
        transducer.setJoiner("kws/joiner.int8.onnx");
        OnlineModelConfig model = new OnlineModelConfig();
        model.setTransducer(transducer);
        model.setTokens("kws/tokens.txt");
        model.setModelType("zipformer2");
        model.setNumThreads(2);
        return model;
    }

    private KeywordSpotter build() {
        KeywordSpotterConfig config = new KeywordSpotterConfig();
        config.setFeatConfig(features());
        config.setModelConfig(model());
        config.setKeywordsFile("kws/keywords.txt");
        // A phrase counts only once a little quiet follows it: "once upon a time" is not "Wands up".
        config.setNumTrailingBlanks(2);
        return new KeywordSpotter(ctx.getAssets(), config);
    }

    private void run(Thread waitFor) {
        KeywordSpotter spotter;
        try {
            if (waitFor != null) waitFor.join(3000); // it may still hold the microphone
            spotter = build();
        } catch (InterruptedException e) {
            return;
        } catch (Throwable e) {
            Log.w(TAG, "listener: could not load the keyword model", e);
            sink.state("failed", "The keyword model would not load");
            if (wanted()) thread = null;
            return;
        }
        OnlineStream stream = spotter.createStream("");
        AudioRecord mic = null;
        try {
            if (useMic) {
                mic = open();
                if (mic == null) {
                    sink.state("failed", "The microphone would not open");
                    return;
                }
            }
            Log.i(TAG, "listener: ready" + (mic == null ? " (recordings only)" : ""));
            short[] pcm = new short[CHUNK];
            float[] samples = new float[CHUNK];
            boolean hushed = false;
            String state = "";
            long quietSince = System.currentTimeMillis();
            while (wanted()) {
                File test = testWith;
                if (test != null) {
                    testWith = null;
                    test(spotter, test, testByWriting);
                    continue;
                }
                if (mic == null) {
                    try {
                        Thread.sleep(100);
                    } catch (InterruptedException e) {
                        break;
                    }
                    continue;
                }
                int n = mic.read(pcm, 0, CHUNK);
                if (n <= 0) continue;
                long now = System.currentTimeMillis();
                int peak = 0;
                for (int i = 0; i < n; i++) peak = Math.max(peak, Math.abs(pcm[i]));
                if (peak > SILENT_PEAK) quietSince = now;
                String next = now - quietSince > SILENT_MS ? "silent" : "on";
                if (!next.equals(state)) {
                    state = next;
                    sink.state(state, state.equals("on") ? "Listening for spell words" : "The microphone is switched off");
                }
                if (now < hushUntil) {
                    hushed = true;
                    continue;
                }
                if (hushed) { // start afresh: half a word of the app's own voice may be in there
                    hushed = false;
                    stream.release();
                    stream = spotter.createStream("");
                }
                for (int i = 0; i < n; i++) samples[i] = pcm[i] / 32768f;
                stream.acceptWaveform(n == CHUNK ? samples : Arrays.copyOf(samples, n), RATE);
                for (String label : found(spotter, stream)) {
                    Log.i(TAG, "listener: heard " + label);
                    sink.heard(label);
                }
            }
        } catch (Throwable e) {
            Log.w(TAG, "listener: stopped", e);
            sink.state("failed", "Listening stopped: " + e.getMessage());
        } finally {
            boolean mine = wanted();
            if (mine) thread = null;
            if (mic != null) {
                try {
                    mic.stop();
                } catch (IllegalStateException ignored) {
                    // never started
                }
                mic.release();
            }
            stream.release();
            spotter.release();
            if (mine || thread == null) sink.state("off", "Not listening");
        }
    }

    private AudioRecord open() {
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (min <= 0) return null;
        try {
            AudioRecord mic = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, CHUNK * 8));
            if (mic.getState() != AudioRecord.STATE_INITIALIZED) {
                mic.release();
                return null;
            }
            mic.startRecording();
            return mic;
        } catch (RuntimeException e) { // SecurityException included
            Log.w(TAG, "listener: no microphone", e);
            return null;
        }
    }

    /** Every phrase the spotter has found in what it has been given so far. */
    private static List<String> found(KeywordSpotter spotter, OnlineStream stream) {
        List<String> labels = new ArrayList<>(1);
        while (spotter.isReady(stream)) {
            spotter.decode(stream);
            String keyword = spotter.getResult(stream).getKeyword();
            if (keyword.isEmpty()) continue;
            spotter.reset(stream);
            labels.add(keyword.toLowerCase(Locale.ROOT).replace('_', ' '));
        }
        return labels;
    }

    // ---------- Testing with recordings ----------

    private void test(KeywordSpotter spotter, File where, boolean write) {
        File[] all = where.isDirectory() ? where.listFiles((dir, name) -> name.endsWith(".wav")) : new File[] {where};
        if (all == null) all = new File[0];
        Arrays.sort(all);
        String extra = "";
        File more = new File(where.isDirectory() ? where : where.getParentFile(), "keywords.txt");
        OnlineRecognizer writer = null;
        try {
            if (more.isFile()) {
                extra = new String(Files.readAllBytes(more.toPath()), StandardCharsets.UTF_8).trim().replaceAll("\\s*\\n\\s*", "/");
            }
            if (write) {
                OnlineRecognizerConfig config = new OnlineRecognizerConfig();
                config.setFeatConfig(features());
                config.setModelConfig(model());
                config.setDecodingMethod("greedy_search");
                config.setEnableEndpoint(false);
                writer = new OnlineRecognizer(ctx.getAssets(), config);
            }
            Log.i(TAG, "listener: TEST of " + all.length + " recordings" + (write ? ", written down"
                    : extra.isEmpty() ? "" : ", with " + (extra.split("/").length) + " more phrases"));
            for (File wav : all) {
                float[] sound = soundOf(wav);
                long began = System.currentTimeMillis();
                String result;
                if (writer != null) {
                    OnlineStream s = writer.createStream("");
                    s.acceptWaveform(sound, RATE);
                    s.acceptWaveform(new float[RATE], RATE); // a second of quiet, to finish the last word
                    while (writer.isReady(s)) writer.decode(s);
                    // The pieces as well as the words: keywords.txt is written in pieces.
                    result = '"' + writer.getResult(s).getText().trim() + "\" = " + String.join(" ", writer.getResult(s).getTokens());
                    s.release();
                } else {
                    List<String> labels = new ArrayList<>();
                    OnlineStream s = spotter.createStream(extra);
                    for (int at = 0; at < sound.length; at += CHUNK) {
                        s.acceptWaveform(Arrays.copyOfRange(sound, at, Math.min(sound.length, at + CHUNK)), RATE);
                        labels.addAll(found(spotter, s));
                    }
                    s.acceptWaveform(new float[RATE], RATE);
                    labels.addAll(found(spotter, s));
                    result = labels.toString();
                    s.release();
                }
                Log.i(TAG, "listener: FILE " + wav.getName() + " -> " + result + "  (" + (sound.length * 1000L / RATE)
                        + " ms of sound in " + (System.currentTimeMillis() - began) + " ms)");
            }
        } catch (IOException | RuntimeException e) {
            Log.w(TAG, "listener: test stopped", e);
        } finally {
            if (writer != null) writer.release();
            Log.i(TAG, "listener: TEST done (" + all.length + ")");
        }
    }

    /** The samples of a 16 kHz mono 16-bit WAV file. */
    private static float[] soundOf(File wav) throws IOException {
        byte[] bytes = Files.readAllBytes(wav.toPath());
        // Skip to the "data" chunk; everything after it is samples.
        int at = 12;
        while (at + 8 <= bytes.length && !(bytes[at] == 'd' && bytes[at + 1] == 'a' && bytes[at + 2] == 't' && bytes[at + 3] == 'a')) {
            at += 8 + ByteBuffer.wrap(bytes, at + 4, 4).order(ByteOrder.LITTLE_ENDIAN).getInt();
        }
        at += 8;
        if (at >= bytes.length) throw new IOException(wav.getName() + " is not a WAV file with samples in it");
        float[] sound = new float[(bytes.length - at) / 2];
        ByteBuffer data = ByteBuffer.wrap(bytes, at, sound.length * 2).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < sound.length; i++) sound[i] = data.getShort() / 32768f;
        return sound;
    }
}
