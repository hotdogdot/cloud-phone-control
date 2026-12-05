package dev.hotdog.screenshare;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public final class TermuxBridge {
    static final String PERMISSION = "com.termux.permission.RUN_COMMAND";
    private static final String PREFIX = "com.termux.RUN_COMMAND_";
    private static final String SCRIPT = ".local/lib/hotdog-bridge/control.sh";
    private static final ConcurrentHashMap<String, Reply> replies = new ConcurrentHashMap<>();
    private final Context context;
    private boolean installed;

    TermuxBridge(Context context) {
        this.context = context;
    }

    private static final class Reply {
        final CountDownLatch ready = new CountDownLatch(1);
        String value;
    }

    public static final class ResultReceiver extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent intent) {
            Uri address = intent.getData();
            if (address == null) return;
            Reply reply = replies.get(address.getSchemeSpecificPart());
            if (reply == null) return;
            Bundle result = intent.getBundleExtra("result");
            if (result != null && result.getInt("err", Activity.RESULT_OK) == Activity.RESULT_OK
                && result.getInt("exitCode", 1) == 0) {
                reply.value = result.getString("stdout", "").trim();
            }
            reply.ready.countDown();
        }
    }

    String execute(String kind) throws IOException, InterruptedException {
        if (context.checkSelfPermission(PERMISSION) != PackageManager.PERMISSION_GRANTED) {
            throw new IOException("Termux permission unavailable");
        }
        if (!installed) {
            if (!"ready".equals(waitFor(bootstrap(), new String[]{"-s"}))) {
                throw new IOException("Termux setup unavailable");
            }
            installed = true;
        }
        if ("program-start".equals(kind)) {
            String ticket = UUID.randomUUID().toString();
            String state = waitFor(null, new String[]{SCRIPT, "arm", ticket});
            if (!"armed".equals(state)) return state;
            context.startService(command(false, new String[]{SCRIPT, "start", ticket}));
            return "starting";
        }
        return waitFor(null, new String[]{SCRIPT, "program-stop".equals(kind) ? "stop" : "status"});
    }

    private String bootstrap() throws IOException {
        try (InputStream stream = context.getAssets().open("hotdog-bridge.sh")) {
            ByteArrayOutputStream data = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = stream.read(buffer)) != -1) data.write(buffer, 0, count);
            return "set -e\numask 077\nmkdir -p \"$HOME/.local/lib/hotdog-bridge\"\n"
                + "cd \"$HOME/.local/lib/hotdog-bridge\"\n"
                + "tmp=$(mktemp ./control.XXXXXX)\ntrap 'rm -f \"$tmp\"' EXIT\n"
                + "cat > \"$tmp\" <<'HOTDOG_BRIDGE_ASSET'\n"
                + data.toString("UTF-8").replace("\r\n", "\n") + "\nHOTDOG_BRIDGE_ASSET\n"
                + "mv \"$tmp\" control.sh\nprintf 'ready\\n'\n";
        }
    }

    private Intent command(boolean background, String[] args) {
        return new Intent("com.termux.RUN_COMMAND")
            .setClassName("com.termux", "com.termux.app.RunCommandService")
            .putExtra(PREFIX + "PATH", "$PREFIX/bin/bash")
            .putExtra(PREFIX + "ARGUMENTS", args)
            .putExtra(PREFIX + "WORKDIR", "~/")
            .putExtra(PREFIX + "BACKGROUND", background)
            .putExtra(PREFIX + "SESSION_ACTION", "0")
            .putExtra(PREFIX + "COMMAND_LABEL", "hotdog.");
    }

    private String waitFor(String script, String[] args) throws IOException, InterruptedException {
        String id = UUID.randomUUID().toString();
        Reply reply = new Reply();
        replies.put(id, reply);
        Intent receiver = new Intent(context, ResultReceiver.class).setData(Uri.parse("hotdog:" + id));
        int flags = PendingIntent.FLAG_ONE_SHOT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
        PendingIntent pending = PendingIntent.getBroadcast(context, 0, receiver, flags);
        try {
            Intent intent = command(true, args).putExtra(PREFIX + "PENDING_INTENT", pending);
            if (script != null) intent.putExtra(PREFIX + "STDIN", script);
            context.startService(intent);
            if (!reply.ready.await(6, TimeUnit.SECONDS) || reply.value == null) {
                throw new IOException("No Termux command result");
            }
            return reply.value;
        } finally {
            replies.remove(id);
            pending.cancel();
        }
    }
}
