package dev.hotdog.screenshare;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.net.URI;

public final class MainActivity extends Activity {
    private static final int CAPTURE_REQUEST = 40;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private EditText serverInput;
    private EditText nameInput;
    private EditText codeInput;
    private TextView status;
    private Button start;
    private String pendingServer;
    private String pendingName;
    private String pendingCode;

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            String message = ScreenShareService.status;
            if (message != null && !message.contentEquals(status.getText())) status.setText(message);
            start.setEnabled(!ScreenShareService.active);
            ui.postDelayed(this, 500);
        }
    };

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ScrollView scroll = new ScrollView(this);
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        int padding = (int) (24 * getResources().getDisplayMetrics().density);
        column.setPadding(padding, padding, padding, padding);
        column.setBackgroundColor(0xff1c2532);
        scroll.setFillViewport(true);
        scroll.addView(column);
        setContentView(scroll);

        TextView heading = new TextView(this);
        heading.setText("hotdog.");
        heading.setTextSize(28);
        heading.setTextColor(0xffe0e9f5);
        column.addView(heading);
        TextView description = new TextView(this);
        description.setText("แชร์จอ Android ให้เว็บดูได้เมื่อคุณอนุญาต");
        column.addView(description);
        serverInput = field(column, "ที่อยู่เซิร์ฟเวอร์", "https://screen.example.com",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        nameInput = field(column, "ชื่อเครื่อง", "Cloud Phone",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        nameInput.setText("Cloud Phone");
        codeInput = field(column, "รหัสจับคู่ใช้ครั้งเดียว", "",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        codeInput.setSaveEnabled(false);

        start = new Button(this);
        start.setText("อนุญาตและเริ่มแชร์จอ");
        start.setOnClickListener(view -> askForCapture());
        column.addView(start);
        Button stop = new Button(this);
        stop.setText("หยุดแชร์จอ");
        stop.setOnClickListener(view -> {
            if (!stopService(new Intent(this, ScreenShareService.class))) {
                ScreenShareService.status = null;
                status.setText("ยังไม่ได้แชร์จอ");
            }
        });
        column.addView(stop);
        status = new TextView(this);
        status.setText("ยังไม่ได้แชร์จอ");
        status.setAccessibilityLiveRegion(TextView.ACCESSIBILITY_LIVE_REGION_POLITE);
        column.addView(status);
    }

    private EditText field(LinearLayout column, String title, String hint, int inputType) {
        TextView label = new TextView(this);
        label.setText(title);
        column.addView(label);
        EditText input = new EditText(this);
        input.setId(android.view.View.generateViewId());
        label.setLabelFor(input.getId());
        input.setSingleLine(true);
        input.setInputType(inputType);
        input.setHint(hint);
        column.addView(input, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        return input;
    }

    private void askForCapture() {
        ScreenShareService.status = null;
        String server = serverInput.getText().toString().trim();
        String name = nameInput.getText().toString().trim();
        String code = codeInput.getText().toString().trim();
        try {
            server = RelayClient.serverOrigin(server);
        } catch (IllegalArgumentException error) {
            serverInput.setError("ใช้ที่อยู่ HTTPS หรือ HTTP สำหรับ 127.0.0.1 เท่านั้น");
            return;
        }
        if (name.isEmpty() || name.length() > 60) {
            nameInput.setError("ระบุชื่อเครื่อง 1–60 ตัวอักษร");
            return;
        }
        if (!code.matches("[A-Za-z0-9_-]{12}")) {
            codeInput.setError("กรอกรหัส 12 ตัวจากหน้าเว็บ");
            return;
        }
        pendingServer = server;
        pendingName = name;
        pendingCode = code;
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        startActivityForResult(manager.createScreenCaptureIntent(), CAPTURE_REQUEST);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != CAPTURE_REQUEST) return;
        String code = pendingCode;
        pendingCode = null;
        if (result != RESULT_OK || data == null || code == null) {
            status.setText("ยังไม่ได้อนุญาตแชร์จอ");
            return;
        }
        Intent service = new Intent(this, ScreenShareService.class);
        service.putExtra("server", pendingServer);
        service.putExtra("name", pendingName);
        service.putExtra("code", code);
        service.putExtra("consent", data);
        codeInput.setText("");
        ScreenShareService.status = "กำลังเชื่อมต่อเซิร์ฟเวอร์";
        startForegroundService(service);
    }

    @Override protected void onResume() {
        super.onResume();
        ui.post(refresh);
        if (Build.VERSION.SDK_INT >= 33 && !ScreenShareService.active
            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            && !getPreferences(MODE_PRIVATE).getBoolean("notification_requested", false)) {
            getPreferences(MODE_PRIVATE).edit().putBoolean("notification_requested", true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 41);
        }
    }

    @Override protected void onPause() {
        ui.removeCallbacks(refresh);
        super.onPause();
    }
}
