package dev.hotdog.screenshare;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URLEncoder;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.function.BooleanSupplier;

final class RelayClient {
    private final String origin;
    private volatile String token;

    RelayClient(String origin) {
        this.origin = serverOrigin(origin);
    }

    static String serverOrigin(String address) {
        URI uri = URI.create(address);
        String host = uri.getHost();
        String path = uri.getRawPath();
        boolean loopback = "127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host);
        boolean trustedTransport = "https".equalsIgnoreCase(uri.getScheme())
            || (loopback && "http".equalsIgnoreCase(uri.getScheme()));
        if (host == null || !trustedTransport || uri.getRawUserInfo() != null
            || uri.getRawQuery() != null || uri.getRawFragment() != null
            || !(path.isEmpty() || "/".equals(path))) {
            throw new IllegalArgumentException("Invalid relay origin");
        }
        return uri.getScheme() + "://" + uri.getRawAuthority();
    }

    private HttpURLConnection open(String method, String path) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(origin + path).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setRequestMethod(method);
        connection.setConnectTimeout(3_000);
        connection.setReadTimeout(3_000);
        if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
        return connection;
    }

    private void write(HttpURLConnection connection, String contentType, byte[] data) throws IOException {
        connection.setRequestProperty("Content-Type", contentType);
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(data.length);
        try (OutputStream stream = connection.getOutputStream()) {
            stream.write(data);
        }
    }

    void pair(String name, String code, JSONObject capabilities) throws IOException, JSONException {
        HttpURLConnection connection = open("POST", "/api/device/pair");
        try {
            JSONObject request = new JSONObject().put("name", name).put("code", code)
                .put("capabilities", capabilities);
            write(connection, "application/json", request.toString().getBytes(StandardCharsets.UTF_8));
            if (connection.getResponseCode() != 200) throw new IOException("Pairing rejected");
            try (InputStream stream = connection.getInputStream()) {
                ByteArrayOutputStream response = new ByteArrayOutputStream();
                byte[] buffer = new byte[128];
                int count;
                while ((count = stream.read(buffer)) != -1) {
                    response.write(buffer, 0, count);
                    if (response.size() > 1024) throw new IOException("Invalid pairing response");
                }
                String issued = new JSONObject(response.toString("UTF-8")).getString("token");
                if (!issued.matches("[A-Za-z0-9_-]{43}")) throw new IOException("Invalid session token");
                token = issued;
            }
        } finally {
            connection.disconnect();
        }
    }

    JSONObject nextTask() throws IOException, JSONException {
        HttpURLConnection connection = open("GET", "/api/device/task");
        try {
            int response = connection.getResponseCode();
            if (response == 204) return null;
            if (response != 200) throw new IOException("Unable to read commands");
            try (InputStream stream = connection.getInputStream()) {
                ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                transfer(stream, buffer, 2048, () -> false);
                return new JSONObject(buffer.toString("UTF-8"));
            }
        } finally {
            connection.disconnect();
        }
    }

    void download(String id, int size, OutputStream output, BooleanSupplier stopped) throws IOException {
        HttpURLConnection connection = open("GET",
            "/api/device/file?id=" + URLEncoder.encode(id, "UTF-8"));
        try {
            if (connection.getResponseCode() != 200) throw new IOException("Unable to retrieve file");
            try (InputStream stream = connection.getInputStream()) {
                if (transfer(stream, output, size, stopped) != size) throw new IOException("Incomplete file");
            }
        } finally {
            connection.disconnect();
        }
    }

    private static int transfer(InputStream stream, OutputStream output, int limit,
                                BooleanSupplier stopped) throws IOException {
        byte[] buffer = new byte[8192];
        int total = 0;
        int count;
        while ((count = stream.read(buffer)) != -1) {
            if (stopped.getAsBoolean() || total + count > limit) throw new IOException("Transfer cancelled");
            output.write(buffer, 0, count);
            total += count;
        }
        return total;
    }

    void report(JSONObject result) throws IOException {
        HttpURLConnection connection = open("POST", "/api/device/result");
        try {
            write(connection, "application/json", result.toString().getBytes(StandardCharsets.UTF_8));
            int response = connection.getResponseCode();
            if (response != 204 && response != 409) throw new IOException("Result rejected");
        } finally {
            connection.disconnect();
        }
    }

    boolean sendFrame(byte[] jpeg) throws IOException {
        HttpURLConnection connection = open("POST", "/api/device/frame");
        try {
            write(connection, "image/jpeg", jpeg);
            return connection.getResponseCode() == 204;
        } finally {
            connection.disconnect();
        }
    }

    void stop() {
        if (token == null) return;
        try {
            HttpURLConnection connection = open("DELETE", "/api/device/session");
            try {
                connection.getResponseCode();
            } finally {
                connection.disconnect();
            }
        } catch (IOException ignored) {
            // The relay expires frames that have stopped arriving.
        } finally {
            token = null;
        }
    }
}
