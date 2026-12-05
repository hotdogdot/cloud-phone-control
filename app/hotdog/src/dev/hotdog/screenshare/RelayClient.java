package dev.hotdog.screenshare;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;

final class RelayClient {
    private final String origin;
    private String token;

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

    void pair(String name, String code) throws IOException, JSONException {
        HttpURLConnection connection = open("POST", "/api/device/pair");
        try {
            JSONObject request = new JSONObject().put("name", name).put("code", code);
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
