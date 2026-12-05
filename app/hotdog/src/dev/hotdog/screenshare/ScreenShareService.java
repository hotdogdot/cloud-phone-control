package dev.hotdog.screenshare;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.view.Display;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import org.json.JSONException;
import org.json.JSONObject;

public final class ScreenShareService extends Service {
    private static final String STOP = "dev.hotdog.screenshare.STOP";
    private static final String CHANNEL = "screen-share";
    private static final int LONG_EDGE = 640;
    private static final int FRAME_INTERVAL_MS = 450;
    static volatile String status;
    static volatile boolean active;

    private volatile boolean stopping;
    private HandlerThread thread;
    private Handler worker;
    private RelayClient relay;
    private DisplayManager displayManager;
    private MediaProjection projection;
    private VirtualDisplay virtualDisplay;
    private ImageReader reader;
    private long lastFrame;
    private long lastRelayFrame;
    private byte[] latestJpeg;
    private ExecutorService commands;
    private DeviceActions actions;
    private boolean busy;

    private final MediaProjection.Callback projectionCallback = new MediaProjection.Callback() {
        @Override public void onStop() {
            end("ยุติการแชร์จาก Android แล้ว");
        }

        @Override public void onCapturedContentResize(int width, int height) {
            if (stopping || width < 1 || height < 1) return;
            try {
                resize(width, height, getResources().getDisplayMetrics().densityDpi);
            } catch (RuntimeException error) {
                end("ปรับขนาดภาพไม่ได้ กรุณาจับคู่ใหม่");
            }
        }
    };

    private final DisplayManager.DisplayListener displayListener = new DisplayManager.DisplayListener() {
        @Override public void onDisplayAdded(int id) {}
        @Override public void onDisplayRemoved(int id) {}
        @Override public void onDisplayChanged(int id) {
            if (id != Display.DEFAULT_DISPLAY || stopping) return;
            try {
                resizeToDisplay();
            } catch (RuntimeException error) {
                end("ปรับขนาดภาพไม่ได้ กรุณาจับคู่ใหม่");
            }
        }
    };

    @Override public IBinder onBind(Intent intent) {
        return null;
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) {
            end("หยุดแชร์จอแล้ว");
            return START_NOT_STICKY;
        }
        if (worker != null) return START_NOT_STICKY;
        Intent consent = intent.getParcelableExtra("consent");
        if (consent == null) {
            end("ต้องอนุญาตแชร์จอบน Android ก่อน");
            return START_NOT_STICKY;
        }
        startForeground(1, notification());
        active = true;
        thread = new HandlerThread("screen-share");
        thread.start();
        worker = new Handler(thread.getLooper());
        worker.post(() -> connect(intent.getStringExtra("server"), intent.getStringExtra("name"),
            intent.getStringExtra("code"), consent, intent.getBooleanExtra("control", false),
            intent.getBooleanExtra("termux", false), intent.getBooleanExtra("files", false)));
        return START_NOT_STICKY;
    }

    private Notification notification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(
            CHANNEL, "แชร์จอ hotdog.", NotificationManager.IMPORTANCE_LOW));
        PendingIntent stop = PendingIntent.getService(this, 0,
            new Intent(this, ScreenShareService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
            .setContentTitle("hotdog. · แชร์จอ")
            .setContentText("กำลังอนุญาตให้เว็บที่จับคู่ดูจอ")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(new Notification.Action.Builder(
                android.R.drawable.ic_menu_close_clear_cancel, "หยุดแชร์", stop).build())
            .build();
    }

    private void connect(String server, String name, String code, Intent consent,
                         boolean control, boolean termux, boolean files) {
        if (stopping) return;
        try {
            relay = new RelayClient(server);
            JSONObject capabilities = new JSONObject().put("control", control).put("termux", termux)
                .put("files", files).put("largeFiles", true);
            relay.pair(name, code, capabilities);
            lastRelayFrame = SystemClock.elapsedRealtime();
        } catch (IOException | JSONException | RuntimeException error) {
            end("จับคู่ไม่ได้ ตรวจที่อยู่เซิร์ฟเวอร์และรหัส");
            return;
        }
        if (stopping) return;
        if (control || termux || files) {
            commands = Executors.newSingleThreadExecutor();
            actions = new DeviceActions(this, relay, control, termux, files);
        }
        try {
            MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
            projection = manager.getMediaProjection(Activity.RESULT_OK, consent);
            if (projection == null) throw new IllegalStateException("No screen capture grant");
            projection.registerCallback(projectionCallback, worker);
            displayManager = getSystemService(DisplayManager.class);
            resizeToDisplay();
            if (Build.VERSION.SDK_INT < 34) displayManager.registerDisplayListener(displayListener, worker);
            worker.post(this::publish);
        } catch (RuntimeException error) {
            end("เปิดการจับภาพไม่ได้ กรุณาอนุญาตใหม่");
        }
    }

    private void resizeToDisplay() {
        Display display = displayManager.getDisplay(Display.DEFAULT_DISPLAY);
        if (display == null) throw new IllegalStateException("Display unavailable");
        DisplayMetrics metrics = new DisplayMetrics();
        display.getRealMetrics(metrics);
        resize(metrics.widthPixels, metrics.heightPixels, metrics.densityDpi);
    }

    private void resize(int width, int height, int density) {
        double scale = Math.min(1, LONG_EDGE / (double) Math.max(width, height));
        int frameWidth = Math.max(1, (int) Math.round(width * scale));
        int frameHeight = Math.max(1, (int) Math.round(height * scale));
        if (reader != null && reader.getWidth() == frameWidth && reader.getHeight() == frameHeight) return;
        ImageReader next = ImageReader.newInstance(frameWidth, frameHeight, PixelFormat.RGBA_8888, 3);
        try {
            if (virtualDisplay == null) {
                virtualDisplay = projection.createVirtualDisplay("hotdog.", frameWidth, frameHeight, density,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, next.getSurface(), null, worker);
                if (virtualDisplay == null) throw new IllegalStateException("Could not capture display");
            } else {
                virtualDisplay.resize(frameWidth, frameHeight, density);
                virtualDisplay.setSurface(next.getSurface());
            }
        } catch (RuntimeException error) {
            next.close();
            throw error;
        }
        if (reader != null) reader.close();
        reader = next;
        latestJpeg = null;
        lastFrame = 0;
        reader.setOnImageAvailableListener(this::capture, worker);
    }

    private void capture(ImageReader source) {
        if (stopping || source != reader) return;
        try (Image image = source.acquireLatestImage()) {
            long now = SystemClock.elapsedRealtime();
            if (image == null || now - lastFrame < FRAME_INTERVAL_MS) return;
            lastFrame = now;
            latestJpeg = encode(image);
        } catch (RuntimeException error) {
            end("อ่านภาพจอไม่ได้ กรุณาจับคู่ใหม่");
        }
    }

    private void publish() {
        if (stopping) return;
        try {
            // A static display may not emit new frames, but sharing is still active.
            if (latestJpeg != null) {
                if (!relay.sendFrame(latestJpeg)) {
                    end("เซิร์ฟเวอร์ยุติหรือไม่รับการแชร์ กรุณาจับคู่ใหม่");
                    return;
                }
                lastRelayFrame = SystemClock.elapsedRealtime();
                if (!stopping) status = "กำลังแชร์จอให้เว็บที่จับคู่";
                if (!stopping && !busy && commands != null) dispatchTask();
            }
            worker.postDelayed(this::publish, FRAME_INTERVAL_MS);
        } catch (IOException error) {
            if (SystemClock.elapsedRealtime() - lastRelayFrame < 20_000 && !stopping) {
                worker.postDelayed(this::publish, 1_000);
                return;
            }
            end("การเชื่อมต่อขาด กรุณาจับคู่ใหม่");
        } catch (JSONException error) {
            end("การเชื่อมต่อขาด กรุณาจับคู่ใหม่");
        }
    }

    private void dispatchTask() throws IOException, JSONException {
        JSONObject task = relay.nextTask();
        if (task == null || stopping) return;
        busy = true;
        commands.execute(() -> {
            try {
                JSONObject result = actions.execute(task, () -> stopping);
                if (!stopping) relay.report(result);
            } catch (IOException | JSONException error) {
                worker.post(() -> end("ส่งผลคำสั่งไม่ได้ กรุณาจับคู่ใหม่"));
            } finally {
                worker.post(() -> busy = false);
            }
        });
    }

    private static byte[] encode(Image image) {
        int width = image.getWidth();
        int height = image.getHeight();
        Image.Plane plane = image.getPlanes()[0];
        int rowBytes = width * 4;
        if (plane.getPixelStride() != 4) throw new IllegalStateException("Unexpected pixel format");
        ByteBuffer source = plane.getBuffer();
        ByteBuffer pixels = source;
        if (plane.getRowStride() != rowBytes) {
            pixels = ByteBuffer.allocate(rowBytes * height);
            ByteBuffer row = source.duplicate();
            for (int y = 0; y < height; y++) {
                int offset = y * plane.getRowStride();
                row.limit(offset + rowBytes);
                row.position(offset);
                pixels.put(row);
            }
            pixels.flip();
        }
        Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        try {
            bitmap.copyPixelsFromBuffer(pixels);
            ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 65, jpeg)) {
                throw new IllegalStateException("Could not encode screen frame");
            }
            return jpeg.toByteArray();
        } finally {
            bitmap.recycle();
        }
    }

    private void end(String message) {
        if (stopping) return;
        status = message;
        stopping = true;
        stopSelf();
    }

    @Override public void onDestroy() {
        if (!stopping) status = "หยุดแชร์จอแล้ว";
        stopping = true;
        if (worker != null) worker.postAtFrontOfQueue(this::release);
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private void release() {
        try {
            if (displayManager != null && Build.VERSION.SDK_INT < 34) {
                displayManager.unregisterDisplayListener(displayListener);
            }
            if (virtualDisplay != null) virtualDisplay.release();
            if (reader != null) reader.close();
            if (projection != null) {
                projection.unregisterCallback(projectionCallback);
                projection.stop();
            }
            if (relay != null) relay.stop();
        } finally {
            if (commands != null) commands.shutdownNow();
            active = false;
            thread.quitSafely();
        }
    }
}
