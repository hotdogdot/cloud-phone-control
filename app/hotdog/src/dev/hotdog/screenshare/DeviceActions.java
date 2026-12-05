package dev.hotdog.screenshare;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.hardware.display.DisplayManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.DisplayMetrics;
import android.view.Display;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

final class DeviceActions {
    private static final int MAX_FILE = 500 * 1024 * 1024;
    private final Context context;
    private final RelayClient relay;
    private final TermuxBridge termux;
    private final boolean allowControl;
    private final boolean allowTermux;
    private final boolean allowFiles;

    DeviceActions(Context context, RelayClient relay, boolean control, boolean termux, boolean files) {
        this.context = context;
        this.relay = relay;
        this.termux = new TermuxBridge(context);
        allowControl = control;
        allowTermux = termux;
        allowFiles = files;
    }

    JSONObject execute(JSONObject task, BooleanSupplier stopped) throws JSONException {
        JSONObject reply = new JSONObject().put("id", task.getString("id"));
        String kind = task.getString("kind");
        if (stopped.getAsBoolean()) return reply.put("ok", false).put("result", "cancelled");
        try {
            switch (kind) {
                case "tap":
                case "swipe":
                    if (allowControl) {
                        boolean applied = gesture(task, "swipe".equals(kind));
                        return reply.put("ok", applied).put("result", applied ? "sent" : "screen_changed");
                    }
                    break;
                case "program-status":
                case "program-start":
                case "program-stop":
                    if (allowTermux) {
                        String state = termux.execute(kind);
                        switch (state) {
                            case "running":
                            case "stopped":
                            case "starting":
                            case "stopping":
                                return reply.put("ok", true).put("result", state).put("program", state);
                            default:
                                return unavailable(reply);
                        }
                    }
                    break;
                case "save-file":
                    if (allowFiles) {
                        return reply.put("ok", true).put("result", save(task, stopped));
                    }
                    break;
                default: break;
            }
        } catch (IOException | RuntimeException failure) {
            if (kind.startsWith("program-")) return unavailable(reply);
            return reply.put("ok", false).put("result",
                "save-file".equals(kind) ? "storage_failed" : "root_unavailable");
        } catch (InterruptedException cancelled) {
            Thread.currentThread().interrupt();
            return reply.put("ok", false).put("result", "cancelled");
        }
        return reply.put("ok", false).put("result", "not_approved");
    }

    private JSONObject unavailable(JSONObject reply) throws JSONException {
        return reply.put("ok", false).put("result", "termux_unavailable").put("program", "unavailable");
    }

    private static int coordinate(JSONObject task, String name, int size) throws JSONException {
        int value = task.getInt(name);
        if (value < 0 || value > 10_000 || size <= 0) throw new JSONException("Invalid coordinate");
        return (int) ((long) value * (size - 1) / 10_000);
    }

    private boolean gesture(JSONObject task, boolean swipe) throws JSONException, IOException, InterruptedException {
        DisplayManager manager = context.getSystemService(DisplayManager.class);
        Display display = manager.getDisplay(Display.DEFAULT_DISPLAY);
        if (display == null) throw new IOException("Display unavailable");
        DisplayMetrics screen = new DisplayMetrics();
        display.getRealMetrics(screen);
        int imageWidth = task.getInt("imageWidth");
        int imageHeight = task.getInt("imageHeight");
        if (imageWidth < 1 || imageHeight < 1 || screen.heightPixels < 1
            || Math.abs(imageWidth / (double) imageHeight - screen.widthPixels / (double) screen.heightPixels) > .02) {
            return false;
        }
        int x = coordinate(task, "x", screen.widthPixels);
        int y = coordinate(task, "y", screen.heightPixels);
        String command = "/system/bin/input tap " + x + " " + y;
        if (swipe) {
            int toX = coordinate(task, "toX", screen.widthPixels);
            int toY = coordinate(task, "toY", screen.heightPixels);
            command = "/system/bin/input swipe " + x + " " + y + " " + toX + " " + toY + " 250";
        }
        File silence = new File("/dev/null");
        Process process = new ProcessBuilder("su", "-c", command)
            .redirectOutput(silence).redirectError(silence).start();
        try {
            if (!process.waitFor(5, TimeUnit.SECONDS) || process.exitValue() != 0) {
                throw new IOException("Root gesture unavailable");
            }
        } finally {
            if (process.isAlive()) process.destroy();
        }
        return true;
    }

    private String save(JSONObject task, BooleanSupplier stopped) throws JSONException, IOException, InterruptedException {
        String id = task.getString("id");
        String name = task.getString("name");
        int size = task.getInt("size");
        int chunkSize = task.optInt("chunkSize", 0);
        if (size < 1 || size > MAX_FILE || name.isEmpty() || ".".equals(name) || "..".equals(name)
            || name.matches("(?s).*[\\\\/:*?\"<>|\\p{Cntrl}].*")) {
            throw new IOException("Invalid file");
        }
        if (Build.VERSION.SDK_INT >= 29) return saveScoped(id, name, size, chunkSize, stopped);
        File folder = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "hotdog");
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("Storage unavailable");
        File temporary = File.createTempFile(".hotdog-", ".part", folder);
        try {
            try (OutputStream output = new FileOutputStream(temporary)) {
                relay.download(id, size, chunkSize, output, stopped);
            }
            if (stopped.getAsBoolean()) throw new IOException("Cancelled");
            for (int copy = 0; copy < 100; copy++) {
                File destination = new File(folder, copy == 0 ? name : copy + "-" + name);
                try {
                    Files.move(temporary.toPath(), destination.toPath());
                    return destination.getName();
                } catch (FileAlreadyExistsException duplicate) {
                    // Obtain a new name rather than overwrite an existing download.
                }
            }
            throw new IOException("Could not find a free name");
        } finally {
            Files.deleteIfExists(temporary.toPath());
        }
    }

    private String saveScoped(String id, String name, int size, int chunkSize, BooleanSupplier stopped)
            throws IOException, InterruptedException {
        ContentResolver resolver = context.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, "application/octet-stream");
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/hotdog/");
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (uri == null) throw new IOException("Storage unavailable");
        boolean saved = false;
        try {
            try (OutputStream output = resolver.openOutputStream(uri)) {
                if (output == null) throw new IOException("Storage unavailable");
                relay.download(id, size, chunkSize, output, stopped);
            }
            if (stopped.getAsBoolean()) throw new IOException("Cancelled");
            values.clear();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(uri, values, null, null) != 1) throw new IOException("Save unavailable");
            saved = true;
            try (Cursor cursor = resolver.query(uri, new String[]{MediaStore.MediaColumns.DISPLAY_NAME},
                    null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) return cursor.getString(0);
            } catch (RuntimeException ignored) {
                // The file is already committed; metadata lookup is optional.
            }
            return name;
        } finally {
            if (!saved) resolver.delete(uri, null, null);
        }
    }
}
